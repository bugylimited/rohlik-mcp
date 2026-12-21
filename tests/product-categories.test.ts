import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('node-fetch', () => ({ default: fetchMock }));

const path = (...names: string[]) => names.map((name, level) => ({ id: level + 1, name, level, slug: 'x' }));

// Category paths as returned by knuspr.de
const PRODUCTS: Record<string, { name: string; categories: any[] }> = {
  5277: { name: 'Alpenmilch', categories: path('Kühlregal', 'Milch, Molkerei & Butter', 'Frischmilch') },
  994: { name: 'Gurke', categories: path('Obst & Gemüse', 'Gemüse', 'Gurke, Zucchini & Aubergine') },
  14604: { name: 'Apfel', categories: path('Obst & Gemüse', 'Obst', 'Äpfel & Birnen') },
  12109: { name: 'Barista', categories: path('Plant Based', 'Pflanzenbasiertes Kühlregal', 'Pflanzendrinks', 'Barista') },
  6603: { name: 'Dinkelmehl', categories: path('Kochen & Backen', 'Backen & Dessert', 'Mehl') },
  100422: { name: 'Radiatori', categories: path('Kochen & Backen', 'Reis, Pasta & Getreide', 'Pasta') },
  120408: { name: 'Primitivo', categories: path('Getränke', 'Wein', 'Rotwein') }
};

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, statusText: '', headers: { raw: () => ({}) }, json: async () => body };
}

let cacheDir: string;
let limitAfterOrders: number;
let orderRequests: number;

beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'rohlik-cache-'));
  limitAfterOrders = Infinity;
  orderRequests = 0;
  vi.resetModules();
  vi.stubEnv('ROHLIK_BASE_URL', 'https://www.knuspr.de');
  vi.stubEnv('ROHLIK_CACHE_DIR', cacheDir);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchMock.mockReset().mockImplementation(async (address: string) => {
    const url = new URL(address);
    if (url.pathname.endsWith('/login')) return reply({ data: { user: { id: 1 }, address: { id: 2 } } });
    if (url.pathname.endsWith('/logout')) return reply({});
    if (url.pathname === '/api/v1/products/categories') {
      return reply(url.searchParams.getAll('products')
        .filter((id) => PRODUCTS[id])
        .map((id) => ({ productId: Number(id), categories: PRODUCTS[id].categories })));
    }
    if (url.pathname === '/api/v3/orders/delivered') return reply([{ id: 1 }, { id: 2 }, { id: 3 }]);
    if (++orderRequests > limitAfterOrders) return reply({}, 429);
    return reply({
      id: 1,
      state: 'DELIVERED',
      items: Object.entries(PRODUCTS).map(([id, { name }]) => ({ id: Number(id), name, amount: 1 }))
    });
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(cacheDir, { recursive: true, force: true });
});

async function createAPI() {
  const { RohlikAPI } = await import('../src/rohlik-api.js');
  return new RohlikAPI({ username: 'user@example.com', password: 'secret' });
}

async function suggest(meal_type: any): Promise<string> {
  const { createMealSuggestionsTool } = await import('../src/tools/meal-suggestions.js');
  const api = await createAPI();
  return (await createMealSuggestionsTool(() => api).handler({ meal_type, items_count: 30 })).content[0].text;
}

const categoryRequests = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/products/categories'));

function productsIn(text: string): string[] {
  return Object.values(PRODUCTS).map(({ name }) => name).filter((name) => text.includes(`. ${name}`));
}

describe('meal suggestions for knuspr.de', () => {
  it.each([
    ['breakfast', ['Alpenmilch', 'Apfel', 'Barista']],
    ['lunch', ['Gurke', 'Radiatori']],
    ['dinner', ['Gurke', 'Radiatori']],
    ['snack', ['Apfel']],
    ['baking', ['Alpenmilch', 'Dinkelmehl']],
    ['drinks', ['Barista', 'Primitivo']],
    ['healthy', ['Gurke', 'Apfel', 'Barista']]
  ])('suggests matching products for %s', async (mealType, expected) => {
    expect(productsIn(await suggest(mealType)).sort()).toEqual([...expected].sort());
  });

  it('says so when a region has no category mapping', async () => {
    vi.stubEnv('ROHLIK_BASE_URL', 'https://www.kifli.hu');
    vi.resetModules();
    expect(await suggest('breakfast')).toContain('not available for this region');
  });
});

describe('product categories', () => {
  it('requests categories in batches and keeps them on disk', async () => {
    const ids = [...Array.from({ length: 60 }, (_, i) => 900000 + i), 5277];
    const first = await (await createAPI()).getProductCategories(ids);
    expect(first.get('5277')?.[1].name).toBe('Milch, Molkerei & Butter');
    expect(first.get('900000')).toEqual([]);
    expect(categoryRequests()).toHaveLength(2);

    expect(await (await createAPI()).getProductCategories(ids)).toEqual(first);
    expect(categoryRequests()).toHaveLength(2);
  });

  it('still lists frequent items when categories cannot be loaded', async () => {
    const { createFrequentItemsTool } = await import('../src/tools/frequent-items.js');
    const api = await createAPI();
    vi.spyOn(api, 'getProductCategories').mockRejectedValue(new Error('offline'));
    const result = await createFrequentItemsTool(() => api).handler({});
    expect(result.content[0].text).toContain('Alpenmilch • Uncategorized');
  });
});

describe('rate limiting', () => {
  it('stops after HTTP 429 and marks the result as incomplete', async () => {
    limitAfterOrders = 1;
    const text = await suggest('breakfast');
    expect(orderRequests).toBe(2);
    expect(text).toContain('Alpenmilch');
    expect(text).toContain('only 1 of 3 orders could be loaded because the service is limiting requests');
  });

  it('reports the limit when no order could be loaded', async () => {
    limitAfterOrders = 0;
    const { createFrequentItemsTool } = await import('../src/tools/frequent-items.js');
    const api = await createAPI();
    const result = await createFrequentItemsTool(() => api).handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Wait a few minutes');
    expect(orderRequests).toBe(1);
  });
});
