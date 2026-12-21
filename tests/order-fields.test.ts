import { describe, expect, it, vi } from 'vitest';
import { createFrequentItemsTool } from '../src/tools/frequent-items.js';
import { createOrderHistoryTool } from '../src/tools/order-history.js';

// Field names as returned by /api/v3/orders
const order = {
  id: 7,
  orderTime: '2026-12-21T14:13:09.000+0100',
  state: 'DELIVERED',
  priceComposition: { total: { amount: 91.77 } },
  items: [{
    id: 5277,
    name: 'Milk',
    amount: 2,
    priceComposition: { total: { amount: 3.58 }, unit: { amount: 1.79 } }
  }]
};
const api = {
  getOrderHistory: vi.fn().mockResolvedValue([order]),
  getOrderDetail: vi.fn().mockResolvedValue(order)
};

describe('current order API format', () => {
  it('shows quantity, unit price and date of frequent items', async () => {
    const result = await createFrequentItemsTool(() => api as any).handler({});
    const text = result.content[0].text;
    expect(text).toContain('1× orders • 2 units');
    expect(text).toContain('Avg: 1.79');
    expect(text).not.toContain('Last: N/A');
  });

  it('shows date and total in the order history', async () => {
    const result = await createOrderHistoryTool(() => api as any).handler({});
    const text = result.content[0].text;
    expect(text).toContain('Date: 2026-12-21');
    expect(text).toContain('Total: 91.77');
  });
});
