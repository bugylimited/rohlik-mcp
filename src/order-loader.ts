import { RohlikAPI, RohlikAPIError } from './rohlik-api.js';

export interface LoadedOrders {
  details: any[];
  total: number;
  rateLimited: boolean;
}

export function isRateLimited(error: unknown): boolean {
  return error instanceof RohlikAPIError && error.status === 429;
}

/**
 * Load the details of each order.
 *
 * Orders that fail are left out and counted. After HTTP 429 no more requests
 * are sent, because they would only extend the block. Throws if nothing loads.
 */
export async function loadOrderDetails(api: RohlikAPI, orders: any[]): Promise<LoadedOrders> {
  const details: any[] = [];
  let lastError: unknown;
  let rateLimited = false;

  for (const order of orders) {
    const orderId = order.id || order.orderNumber;
    if (!orderId) continue;

    try {
      const detail = await api.getOrderDetail(String(orderId));
      if (detail) details.push(detail);
    } catch (error) {
      console.error(`Failed to load order ${orderId}:`, error);
      lastError = error;
      if (isRateLimited(error)) {
        rateLimited = true;
        break;
      }
    }
  }

  if (details.length === 0 && lastError) throw lastError;
  return { details, total: orders.length, rateLimited };
}

/** Warning for the tool output, or an empty string if all orders were loaded */
export function describeMissingOrders({ details, total, rateLimited }: LoadedOrders): string {
  if (details.length >= total) return '';
  const reason = rateLimited ? ' because the service is limiting requests. Try again in a few minutes' : '';
  return `\n⚠️ Incomplete: only ${details.length} of ${total} orders could be loaded${reason}.`;
}
