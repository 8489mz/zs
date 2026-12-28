import { parseDecimalInput } from '@/shared/ui/decimal-input';
import type { VanVehicleStockRecord } from '../../../api/van-sales.api';

export type VehicleStockMode = 'browse' | 'count' | 'return';
export type VehicleStockFilter = 'all' | 'diff' | 'return';
export type VehicleStockActionChoice = 'keep' | 'return_part' | 'return_all';

export interface VehicleStockRowView {
  productId: number;
  productName: string;
  barcode?: string;
  unitName: string;
  bookQty: number;
  retailPrice: number;
  bookValue: number;
  countedDraft: string;
  countedNum: number | null;
  countedValid: boolean;
  diff: number | null;
  effectiveQty: number;
  returnDraft: string;
  returnNum: number;
  returnValid: boolean;
  isOverReturn: boolean;
  remainingQty: number;
  returnValue: number;
  remainingValue: number;
  hasDiff: boolean;
  hasReturn: boolean;
}

export interface VehicleStockSummary {
  totalItems: number;
  countedItems: number;
  uncountedItems: number;
  totalCountedQty: number;
  diffItems: number;
  deficitItems: number;
  surplusItems: number;
  totalBookQty: number;
  totalReturnItems: number;
  totalReturnQty: number;
  totalReturnValue: number;
  totalRemainingQty: number;
  totalRemainingValue: number;
  hasInvalidCount: boolean;
  hasInvalidReturn: boolean;
  hasOverReturn: boolean;
}

export function buildVehicleStockRows(
  selected: VanVehicleStockRecord,
  counted: Record<number, string>,
  returnQty: Record<number, string>,
): VehicleStockRowView[] {
  const deferred = selected.pendingDeferredCount;
  const retailByProduct = new Map(
    selected.items.map((item) => [item.productId, item]),
  );

  const sourceList = deferred
    ? (() => {
        const merged = new Map<
          number,
          {
            productId: number;
            productName: string;
            barcode?: string;
            unitName: string;
            bookQty: number;
            retailPrice: number;
          }
        >();
        for (const d of deferred.items) {
          const live = retailByProduct.get(d.productId);
          merged.set(d.productId, {
            productId: d.productId,
            productName: live?.productName || d.productName,
            barcode: (live as { barcode?: string } | undefined)?.barcode,
            unitName: (live as { unitName?: string } | undefined)?.unitName || 'قطعة',
            bookQty: live ? Number(live.qty || 0) : Number(d.expectedQty || 0),
            retailPrice: Number(live?.retailPrice || 0),
          });
        }
        // Defense-in-depth parity with cumulative resolveDeferredStockCount:
        // include every live item on the vehicle even if a snapshot predates new loads.
        for (const item of selected.items) {
          if (merged.has(item.productId)) continue;
          merged.set(item.productId, {
            productId: item.productId,
            productName: item.productName,
            barcode: (item as { barcode?: string }).barcode,
            unitName: (item as { unitName?: string }).unitName || 'قطعة',
            bookQty: Number(item.qty || 0),
            retailPrice: Number(item.retailPrice || 0),
          });
        }
        return [...merged.values()];
      })()
    : selected.items.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        barcode: (item as { barcode?: string }).barcode,
        unitName: (item as { unitName?: string }).unitName || 'قطعة',
        bookQty: Number(item.qty || 0),
        retailPrice: Number(item.retailPrice || 0),
      }));

  return sourceList.map((src) => {
    const countedDraft = counted[src.productId] ?? '';
    const parsedCount = parseDecimalInput(countedDraft);
    const countedValid = parsedCount.ok;
    const countedNum =
      countedDraft.trim() !== '' && parsedCount.ok && parsedCount.value !== null
        ? parsedCount.value
        : null;
    const diff = countedNum !== null ? countedNum - src.bookQty : null;

    // Effective available stock on the van: when a count is entered (or deferred
    // count is active), returnable max is the counted qty; otherwise book qty.
    const effectiveQty =
      countedNum !== null ? countedNum : deferred ? 0 : src.bookQty;

    const returnDraft = returnQty[src.productId] ?? '';
    const parsedReturn = parseDecimalInput(returnDraft);
    const returnValid = parsedReturn.ok;
    const returnNum =
      returnDraft.trim() !== '' && parsedReturn.ok && parsedReturn.value !== null
        ? parsedReturn.value
        : 0;
    const maxForReturn = countedNum !== null ? countedNum : src.bookQty;
    const isOverReturn = returnValid && returnNum > maxForReturn;
    const remainingQty = Math.max(0, maxForReturn - (returnValid ? returnNum : 0));

    return {
      productId: src.productId,
      productName: src.productName,
      barcode: src.barcode,
      unitName: src.unitName,
      bookQty: src.bookQty,
      retailPrice: src.retailPrice,
      bookValue: src.bookQty * src.retailPrice,
      countedDraft,
      countedNum,
      countedValid,
      diff,
      effectiveQty,
      returnDraft,
      returnNum,
      returnValid,
      isOverReturn,
      remainingQty,
      returnValue: (returnValid ? returnNum : 0) * src.retailPrice,
      remainingValue: remainingQty * src.retailPrice,
      hasDiff: diff !== null && Math.abs(diff) > 1e-9,
      hasReturn: returnValid && returnNum > 0,
    };
  });
}

export function summarizeVehicleStock(rows: VehicleStockRowView[]): VehicleStockSummary {
  let countedItems = 0;
  let totalCountedQty = 0;
  let diffItems = 0;
  let deficitItems = 0;
  let surplusItems = 0;
  let totalBookQty = 0;
  let totalReturnItems = 0;
  let totalReturnQty = 0;
  let totalReturnValue = 0;
  let totalRemainingQty = 0;
  let totalRemainingValue = 0;
  let hasInvalidCount = false;
  let hasInvalidReturn = false;
  let hasOverReturn = false;

  for (const r of rows) {
    totalBookQty += r.bookQty;
    if (!r.countedValid) hasInvalidCount = true;
    if (r.countedNum !== null) {
      countedItems += 1;
      totalCountedQty += r.countedNum;
    }
    if (r.hasDiff) {
      diffItems += 1;
      if ((r.diff ?? 0) < 0) deficitItems += 1;
      else surplusItems += 1;
    }
    if (!r.returnValid) hasInvalidReturn = true;
    if (r.isOverReturn) hasOverReturn = true;
    if (r.hasReturn) {
      totalReturnItems += 1;
      totalReturnQty += r.returnNum;
      totalReturnValue += r.returnValue;
    }
    totalRemainingQty += r.remainingQty;
    totalRemainingValue += r.remainingValue;
  }

  return {
    totalItems: rows.length,
    countedItems,
    uncountedItems: rows.length - countedItems,
    totalCountedQty,
    diffItems,
    deficitItems,
    surplusItems,
    totalBookQty,
    totalReturnItems,
    totalReturnQty,
    totalReturnValue,
    totalRemainingQty,
    totalRemainingValue,
    hasInvalidCount,
    hasInvalidReturn,
    hasOverReturn,
  };
}

export function formatQty(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Number.isInteger(val) ? String(val) : Number(val.toFixed(3)).toString();
}
