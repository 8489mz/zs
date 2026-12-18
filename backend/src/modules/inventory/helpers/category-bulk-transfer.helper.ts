/**
 * P1-22: pure planning rules for the category bulk transfer shared by
 * both routes (transfer-category / internal-transfer-category), kept
 * out of the already-oversized transfer service. The service locks
 * products and re-reads balances; this helper only decides, from
 * those locked rows, what may move and what stays behind.
 */

/** Generic stock locations a bulk category move may touch at either
 * end. van_stock / damaged / quarantine / in_transit balances belong
 * to their custody workflows and are refused by name in the service. */
export const CATEGORY_BULK_LOCATION_TYPES = new Set(['branch_stock', 'internal_warehouse', 'external_warehouse']);

export type CategoryBulkStockRow = {
  product_id: number;
  qty: number | string;
  reserved_qty?: number | string | null;
  name?: string | null;
};

export type CategoryBulkSkippedReserved = {
  productId: number;
  productName: string;
  stockQty: number;
  reservedQty: number;
  skippedQty: number;
  movedQty: number;
};

const round3 = (v: number) => Number((v + Number.EPSILON).toFixed(3));

/**
 * Only the sellable quantity moves (qty - reserved_qty). The reserved
 * remainder stays at the source and is reported per product, so a
 * bulk move never silently strands or steals a reservation.
 */
export function planCategoryBulkTransfer(rows: CategoryBulkStockRow[]): {
  movable: Array<{ productId: number; productName: string; qty: number; stockQty: number; reservedQty: number }>;
  skippedReservedItems: CategoryBulkSkippedReserved[];
  skippedReservedQty: number;
} {
  const skippedReservedItems: CategoryBulkSkippedReserved[] = [];
  const movable: Array<{ productId: number; productName: string; qty: number; stockQty: number; reservedQty: number }> =
    [];
  for (const row of rows) {
    const stockQty = round3(Number(row.qty || 0));
    const reservedQty = round3(Math.max(0, Number(row.reserved_qty || 0)));
    const sellableQty = round3(Math.max(0, stockQty - reservedQty));
    if (reservedQty > 0.0001) {
      skippedReservedItems.push({
        productId: Number(row.product_id),
        productName: row.name || '',
        stockQty,
        reservedQty,
        skippedQty: round3(Math.min(reservedQty, Math.max(0, stockQty))),
        movedQty: sellableQty,
      });
    }
    if (sellableQty > 0.0001) {
      movable.push({
        productId: Number(row.product_id),
        productName: row.name || '',
        qty: sellableQty,
        stockQty,
        reservedQty,
      });
    }
  }
  return {
    movable,
    skippedReservedItems,
    skippedReservedQty: round3(skippedReservedItems.reduce((sum, item) => sum + item.skippedQty, 0)),
  };
}

/**
 * FEFO dispatch predicate, mirroring isDispatchableBatch in
 * stock-transfer-trace.helper: a batch may move only while 'active'
 * and unexpired (a YYYY-MM expiry must not precede the current month,
 * a full date must not precede today). Pharmacy lots need an expiry;
 * generic lots may carry none (allowNullExpiry).
 */
export function isCategoryBulkBatchDispatchable(
  batch: { expiry_date?: unknown; status?: unknown },
  todayIso: string,
  allowNullExpiry: boolean,
): boolean {
  if (batch.status !== 'active') return false;
  const expiry = String(batch.expiry_date || '')
    .trim()
    .slice(0, 10);
  if (!expiry) return allowNullExpiry;
  if (expiry.length === 7) return expiry >= todayIso.slice(0, 7);
  return expiry >= todayIso;
}
