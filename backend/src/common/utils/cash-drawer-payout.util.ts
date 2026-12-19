import { AppError } from '../errors/app-error';

export type SupplierCashSource = 'cash_drawer' | 'main_treasury';

export interface ResolvedSupplierCashSource {
  cashSource: SupplierCashSource | null;
  requiresDrawerCheck: boolean;
}

function roundToDigits(value: number, digits: 2 | 3): number {
  const factor = 10 ** digits;
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor;
}

/**
 * Pure financial rule (INV-DRAWER-NO-NEGATIVE-OUTFLOW):
 * Resolves whether a cash payout comes out of the caller's open POS cash
 * drawer or from the main treasury, and whether a drawer cash sufficiency
 * check must run before committing.
 */
export function resolveSupplierCashSource(params: {
  paymentChannel?: string | null;
  requestedCashSource?: SupplierCashSource | null;
  hasOpenShift: boolean;
}): ResolvedSupplierCashSource {
  const channel = String(params.paymentChannel || 'cash')
    .trim()
    .toLowerCase();
  if (channel !== 'cash') {
    return { cashSource: null, requiresDrawerCheck: false };
  }

  if (params.requestedCashSource === 'main_treasury') {
    return { cashSource: 'main_treasury', requiresDrawerCheck: false };
  }

  if (params.requestedCashSource === 'cash_drawer') {
    if (!params.hasOpenShift) {
      throw new AppError(
        'لا توجد وردية كاشير مفتوحة للصرف من درج الكاشير؛ افتح وردية أو اختر الصرف من الخزينة الرئيسية.',
        'NO_OPEN_CASHIER_SHIFT',
        400,
      );
    }
    return { cashSource: 'cash_drawer', requiresDrawerCheck: true };
  }

  // Omitted cashSource (legacy/default): attribute to the open shift drawer
  // when one is open (guarded against negative balance). When no shift is open,
  // keep cashSource null so legacy callers/tests without an explicit safe
  // selection preserve their existing 1110 cash account posting.
  if (params.hasOpenShift) {
    return { cashSource: 'cash_drawer', requiresDrawerCheck: true };
  }
  return { cashSource: null, requiresDrawerCheck: false };
}

/**
 * Enforces that a cash-drawer outflow never drives the physical cashier shift
 * drawer into a negative expected cash balance.
 */
export function assertCashDrawerSufficientForPayout(params: {
  amount: number;
  expectedCash: number;
  digits: 2 | 3;
  blindBalance?: boolean;
}): void {
  const amount = roundToDigits(Number(params.amount || 0), params.digits);
  const available = Math.max(0, roundToDigits(Number(params.expectedCash || 0), params.digits));
  const epsilon = 10 ** -params.digits / 2;
  if (amount > available + epsilon) {
    const message = params.blindBalance
      ? `رصيد درج الكاشير المتاح لا يكفي لصرف (${amount.toFixed(params.digits)}). قم بتغذية الدرج أولاً بإيداع نقدي، أو اختر الصرف من الخزينة الرئيسية أو التحويل البنكي.`
      : `رصيد درج الكاشير المتاح (${available.toFixed(params.digits)}) لا يكفي لصرف (${amount.toFixed(params.digits)}). قم بتغذية الدرج أولاً بإيداع نقدي، أو اختر الصرف من الخزينة الرئيسية أو التحويل البنكي.`;
    throw new AppError(message, 'CASH_DRAWER_INSUFFICIENT_BALANCE', 400);
  }
}

/**
 * Same rule under the shift row lock (Core Pack 4 Axis 2): locks the
 * open shift FOR UPDATE first, then asserts against the caller's live
 * expected-cash computation when supplied, else the stored
 * expected_cash read under that lock. Every drawer payout path must
 * run this (or the pure assert under an already-held shift lock) —
 * no client flag may bypass it.
 */
export async function assertCashDrawerSufficientUnderLock(
  trx: any,
  params: {
    tenantId: string;
    shiftId: number;
    amount: number;
    digits: 2 | 3;
    blindBalance?: boolean;
    computeExpectedCash?: () => Promise<number>;
  },
): Promise<{ expectedCash: number }> {
  const shift = await trx
    .selectFrom('cashier_shifts')
    .select(['id', 'status', 'expected_cash'])
    .where('tenant_id', '=', params.tenantId)
    .where('id', '=', params.shiftId)
    .forUpdate()
    .executeTakeFirst();
  if (!shift || String(shift.status || 'open') !== 'open') {
    throw new AppError('لا توجد وردية كاشير مفتوحة للصرف من الدرج.', 'NO_OPEN_CASHIER_SHIFT', 400);
  }
  const expectedCash = params.computeExpectedCash
    ? await params.computeExpectedCash()
    : Number(shift.expected_cash || 0);
  assertCashDrawerSufficientForPayout({
    amount: params.amount,
    expectedCash,
    digits: params.digits,
    blindBalance: params.blindBalance,
  });
  return { expectedCash };
}
