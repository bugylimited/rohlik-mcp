import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('node-fetch', () => ({ default: fetchMock }));

import { RohlikAPI } from '../src/rohlik-api.js';

const LOGIN = '/services/frontend-service/login';
const LOGOUT = '/services/frontend-service/logout';
const CART = '/services/frontend-service/v2/cart';
const CREDENTIALS = { username: 'user@example.com', password: 'secret' };

let cacheDir: string;
let validToken: string | undefined;
let logins: number;
let orderState: string;
let rejectWith401: boolean;
let realCart: number[];

function reply(body: unknown, setCookies: string[] = [], status = 200) {
  return {
    ok: status < 400,
    status,
    statusText: String(status),
    headers: { raw: () => ({ 'set-cookie': setCookies }) },
    json: async () => body
  };
}

/** Fake server: an invalid token yields anonymous data and a deleted auth cookie */
async function fakeServer(url: string, options: any) {
  const path = new URL(url).pathname;

  if (path === LOGIN) {
    logins++;
    validToken = `token${logins}`;
    return reply(
      { status: 200, data: { user: { id: 1 }, address: { id: 2 } } },
      [`rhl_auth=${validToken}; Path=/; HttpOnly`]
    );
  }

  const authenticated = validToken !== undefined
    && String(options.headers.Cookie).includes(`rhl_auth=${validToken}`);
  if (!authenticated && rejectWith401) return reply({}, [], 401);
  const setCookies = authenticated ? [] : ['rhl_auth=; Path=/; Max-Age=0'];

  if (path === LOGOUT) {
    validToken = undefined;
    return reply({ status: 200 });
  }
  if (path === CART && options.method === 'POST') {
    if (authenticated) realCart.push(JSON.parse(options.body).productId);
    return reply({ status: 200 }, setCookies);
  }
  if (path === CART) {
    return reply({ data: { totalPrice: authenticated ? 1.79 : 0, items: {} } }, setCookies);
  }
  if (path === '/api/v3/orders/delivered') {
    return reply(authenticated ? [{ id: 7 }] : [], setCookies);
  }
  if (path.startsWith('/api/v3/orders/')) {
    return reply(authenticated ? { id: 7, state: orderState, items: [{ id: 1 }] } : {}, setCookies);
  }
  throw new Error(`Unexpected request: ${path}`);
}

function requestsTo(path: string): number {
  return fetchMock.mock.calls.filter(([url]) => new URL(url).pathname === path).length;
}

beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'rohlik-cache-'));
  vi.stubEnv('ROHLIK_CACHE_DIR', cacheDir);
  validToken = undefined;
  logins = 0;
  orderState = 'DELIVERED';
  rejectWith401 = false;
  realCart = [];
  fetchMock.mockReset().mockImplementation(fakeServer);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(cacheDir, { recursive: true, force: true });
});

describe('session handling', () => {
  it('logs in and out per operation without ROHLIK_CACHE_DIR', async () => {
    vi.stubEnv('ROHLIK_CACHE_DIR', '');
    const api = new RohlikAPI(CREDENTIALS);
    await api.getOrderHistory();
    await api.getOrderDetail('7');
    await api.getOrderDetail('7');
    expect(logins).toBe(3);
    expect(requestsTo(LOGOUT)).toBe(3);
    expect(await readdir(cacheDir)).toEqual([]);
  });

  it('reuses the stored session in a new instance', async () => {
    await new RohlikAPI(CREDENTIALS).getOrderHistory();
    expect(await new RohlikAPI(CREDENTIALS).getOrderHistory()).toEqual([{ id: 7 }]);
    expect(logins).toBe(1);
    expect(requestsTo(LOGOUT)).toBe(0);
  });

  it('logs in again instead of returning anonymous data', async () => {
    await new RohlikAPI(CREDENTIALS).getCartContent();
    validToken = 'expired-on-server';
    const cart = await new RohlikAPI(CREDENTIALS).getCartContent();
    expect(cart.total_price).toBe(1.79);
    expect(logins).toBe(2);
  });

  it('logs in again on HTTP 401', async () => {
    await new RohlikAPI(CREDENTIALS).getCartContent();
    validToken = 'expired-on-server';
    rejectWith401 = true;
    expect((await new RohlikAPI(CREDENTIALS).getCartContent()).total_price).toBe(1.79);
    expect(logins).toBe(2);
  });

  it('adds each product exactly once when the session has expired', async () => {
    await new RohlikAPI(CREDENTIALS).getCartContent();
    validToken = 'expired-on-server';
    await new RohlikAPI(CREDENTIALS).addToCart([
      { product_id: 10, quantity: 1 },
      { product_id: 11, quantity: 1 }
    ]);
    expect(realCart).toEqual([10, 11]);
  });

  it('logs in again when the stored session is too old', async () => {
    await new RohlikAPI(CREDENTIALS).getOrderHistory();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 7 * 60 * 60 * 1000 });
    await new RohlikAPI(CREDENTIALS).getOrderHistory();
    expect(logins).toBe(2);
  });

  it('does not share the session between accounts', async () => {
    await new RohlikAPI(CREDENTIALS).getOrderHistory();
    await new RohlikAPI({ ...CREDENTIALS, username: 'other@example.com' }).getOrderHistory();
    expect(logins).toBe(2);
  });

  it('keeps the session file private and survives a corrupt one', async () => {
    await new RohlikAPI(CREDENTIALS).getOrderHistory();
    const [account] = await readdir(cacheDir);
    const path = join(cacheDir, account, 'session.json');
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(path, '{broken');
    expect(await new RohlikAPI(CREDENTIALS).getOrderHistory()).toEqual([{ id: 7 }]);
  });

  it('still works when the cache directory is not usable', async () => {
    const file = join(cacheDir, 'file');
    await writeFile(file, '');
    vi.stubEnv('ROHLIK_CACHE_DIR', file);
    expect(await new RohlikAPI(CREDENTIALS).getOrderHistory()).toEqual([{ id: 7 }]);
  });
});

describe('order cache', () => {
  it('loads a delivered order only once', async () => {
    const first = await new RohlikAPI(CREDENTIALS).getOrderDetail('7');
    expect(await new RohlikAPI(CREDENTIALS).getOrderDetail('7')).toEqual(first);
    expect(requestsTo('/api/v3/orders/7')).toBe(1);
  });

  it('does not cache orders that are not delivered', async () => {
    orderState = 'IN_PROGRESS';
    await new RohlikAPI(CREDENTIALS).getOrderDetail('7');
    await new RohlikAPI(CREDENTIALS).getOrderDetail('7');
    expect(requestsTo('/api/v3/orders/7')).toBe(2);
  });
});
