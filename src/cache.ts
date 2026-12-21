import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProductCategory } from './product-categories.js';

export interface StoredSession {
  cookies: string;
  userId: number;
  addressId: number;
  createdAt: number;
}

// Products can move to another category, so look them up again after this time
const MAX_CATEGORY_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const SAFE_ORDER_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Small file cache for the login session, delivered orders and product categories.
 *
 * It lives on disk because stdio-to-HTTP wrappers may start a new process per
 * request. Entries are kept per account and region. The cache is best effort:
 * read and write problems are logged and never fail a tool call.
 */
export class FileCache {
  private readonly dir: string;

  constructor(baseDir: string, username: string, baseUrl: string) {
    const account = createHash('sha256').update(`${baseUrl}\n${username}`).digest('hex').slice(0, 16);
    this.dir = join(baseDir, account);
  }

  async readSession(): Promise<StoredSession | undefined> {
    const session = await this.read(this.sessionPath());
    const valid = typeof session?.cookies === 'string'
      && session.userId && session.addressId && typeof session.createdAt === 'number';
    return valid ? session : undefined;
  }

  async writeSession(session: StoredSession): Promise<void> {
    await this.write(this.sessionPath(), session);
  }

  async clearSession(): Promise<void> {
    try {
      await rm(this.sessionPath(), { force: true });
    } catch (error) {
      console.error('Failed to clear cached session:', error);
    }
  }

  async readOrder(orderId: string): Promise<any | undefined> {
    return SAFE_ORDER_ID.test(orderId) ? this.read(this.orderPath(orderId)) : undefined;
  }

  async writeOrder(orderId: string, order: unknown): Promise<void> {
    if (SAFE_ORDER_ID.test(orderId)) await this.write(this.orderPath(orderId), order);
  }

  async readCategories(): Promise<Record<string, ProductCategory[]>> {
    const stored = await this.read(this.categoriesPath());
    const fresh = Date.now() - stored?.createdAt < MAX_CATEGORY_AGE_MS;
    return fresh && stored.products ? stored.products : {};
  }

  async addCategories(products: Record<string, ProductCategory[]>): Promise<void> {
    const stored = await this.read(this.categoriesPath());
    const known = await this.readCategories();
    const createdAt = Object.keys(known).length > 0 ? stored.createdAt : Date.now();
    await this.write(this.categoriesPath(), { createdAt, products: { ...known, ...products } });
  }

  private categoriesPath(): string {
    return join(this.dir, 'categories.json');
  }

  private sessionPath(): string {
    return join(this.dir, 'session.json');
  }

  private orderPath(orderId: string): string {
    return join(this.dir, `order-${orderId}.json`);
  }

  private async read(path: string): Promise<any | undefined> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) ?? undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`Ignoring unreadable cache file ${path}:`, error);
      }
      return undefined;
    }
  }

  private async write(path: string, value: unknown): Promise<void> {
    // Write to a temporary file first so parallel processes never see half a file
    const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await chmod(this.dir, 0o700);
      await writeFile(temporaryPath, JSON.stringify(value), { mode: 0o600 });
      await rename(temporaryPath, path);
    } catch (error) {
      console.error(`Failed to write cache file ${path}:`, error);
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
  }
}
