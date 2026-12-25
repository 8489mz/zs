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

/** Per existing size, before any write: lock each draft's cost to the FOR UPDATE row. */
export function lockFashionDraftCosts(
  drafts: Array<{
    id: number;
    input: { costPrice?: unknown; expectedCostPrice?: unknown };
    value: { costPrice: number };
  }>,
  byId: Map<number, { cost_price?: unknown }>,
  canViewCost: boolean,
  canEditPrice: boolean,
): Map<number, number | undefined> {
  const suppliedCosts = new Map<number, number | undefined>();
  for (const draft of drafts) {
    if (!draft.id) continue;
    const lockedCost = Number(byId.get(draft.id)!.cost_price || 0);
    const supplied = resolveSuppliedCost(canViewCost, draft.input.costPrice);
    assertLockedCostChange(supplied, lockedCost, draft.input.expectedCostPrice, canEditPrice);
    suppliedCosts.set(draft.id, supplied);
    draft.value.costPrice = supplied ?? lockedCost;
  }
  return suppliedCosts;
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
