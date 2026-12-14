// Single source of truth for available-to-sell (ATS) stock and stock status — used by
// inventory.js, inventoryLedger.js, dashboard.js, and notifications.js.

export const DEFAULT_LOW_STOCK_THRESHOLD = 10;

export function effectiveThreshold(variant) {
  return variant?.low_stock_threshold ?? DEFAULT_LOW_STOCK_THRESHOLD;
}

export function computeAvailableStock(variant) {
  const onHand = Number(variant?.stock_quantity ?? 0);
  const reserved = Number(variant?.reserved_quantity ?? 0);
  const damaged = Number(variant?.damaged_quantity ?? 0);
  const quarantined = Number(variant?.quarantined_quantity ?? 0);
  return Math.max(0, onHand - reserved - damaged - quarantined);
}

export function computeStockStatus(variant) {
  const available = computeAvailableStock(variant);
  if (available <= 0) return 'out_of_stock';
  if (available <= effectiveThreshold(variant)) return 'low_stock';
  return 'in_stock';
}
