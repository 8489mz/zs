import { AppError } from '../../../common/errors/app-error';

/**
 * INV-PRODUCT-COST-PRESERVED: an update touches cost_price only when the
 * actor may see costs AND actually sent one. Absent or ignored is not a
 * change, so the locked row's cost stays and nothing is revalued.
 */
export function resolveSuppliedCost(canViewCost: boolean, costPrice: unknown): number | undefined {
  if (!canViewCost || costPrice === undefined || costPrice === null) return undefined;
  return Number(costPrice || 0);
}

export function isCostChange(supplied: number | undefined, current: unknown): boolean {
  return supplied !== undefined && supplied !== Number(current || 0);
}

/** Decided against the FOR UPDATE row: refuses a stale edit or an unpermitted change. */
export function assertLockedCostChange(
  supplied: number | undefined,
  lockedCost: number,
  expected: unknown,
  canEditPrice: boolean,
): void {
  if (supplied === undefined || Math.abs(supplied - lockedCost) <= 0.0001) return;
  if (expected !== undefined && expected !== null && Math.abs(Number(expected) - lockedCost) > 0.0001) {
    throw new AppError('تغيرت تكلفة الصنف منذ فتحه. أعد تحميل الصنف ثم احفظ من جديد.', 'PRODUCT_COST_STALE', 409);
  }
  if (!canEditPrice) {
    throw new AppError('Price changes require canEditPrice permission', 'PRICE_CHANGE_FORBIDDEN', 403);
  }
}
