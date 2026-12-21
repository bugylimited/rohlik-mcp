/**
 * Read fields from order API responses.
 *
 * /api/v3/orders uses `amount`, `priceComposition` and `orderTime`. The other
 * names are kept as fallbacks for older response formats.
 */

export function getItemQuantity(item: any): number {
  return item.amount ?? item.quantity ?? 1;
}

export function getItemUnitPrice(item: any): number | undefined {
  return item.priceComposition?.unit?.amount ?? item.price;
}

export function getOrderDate(order: any): string | undefined {
  return order.orderTime ?? order.deliveredAt ?? order.createdAt;
}

export function getOrderTotal(order: any): number | undefined {
  return order.priceComposition?.total?.amount ?? order.totalPrice ?? order.price;
}
