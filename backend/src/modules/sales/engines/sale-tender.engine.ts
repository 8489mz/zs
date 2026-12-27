import { AppError } from '../../../common/errors/app-error';
import { type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';

export type SaleTenderChannel = 'cash' | 'card' | 'wallet' | 'instapay';
export type SaleTenderInput = { paymentChannel: SaleTenderChannel; amount: number };
export type AppliedSaleTender = SaleTenderInput & {
  tenderedAmount: number;
  changeAmount: number;
  /** Portion of `amount` (retained money) applied to this invoice. */
  appliedAmount: number;
  /** Portion retained on the customer account (prior debt / store credit). */
  accountExcessAmount: number;
};

/*
 * INV-REST-COD-TENDER-TRUTH (R7-D): whether the tender fallback must
 * NOT invent a full payment leg for a delivery sale. The pure engine
 * cannot see collection status, so the call sites compute this from
 * the payload before allocating and pass it as `suppressFallback`.
 *
 * A delivery whose collection is COD — or whose collection status was
 * never stated, so createSale defaults it to 'cod' downstream — has
 * no money in hand yet: the courier collects it. Inventing a full
 * cash leg posts Dr 1110 for money in the courier's pocket, while
 * treasury skips COD and settlement then refuses the order outright
 * (paid_amount > 0.009). R7-D kept the fallback for explicit prepaid
 * statuses (the money is already in, gateway / rep) and for
 * non-delivery sales; WC2c below removes it for every cash sale.
 * Credit sales are untouched by the fallback either way.
 *
 * WC2c (INV-POS-CASH-NO-LEGS-REJECTED, 2026-12-03) REMOVES the
 * counter-cash fallback for cash sales: a cash sale
 * (paymentType 'cash') with no declared legs now applies NOTHING,
 * on any channel — a POS cash sale with no payment legs is no
 * longer posted as fully paid for money nobody handed over, and
 * the caller rejects the underpaid cash sale with 400 instead. A
 * prepaid delivery must now DECLARE its leg to post as paid; a
 * no-legs prepaid shape is rejected by the caller's underpaid
 * gate, never silently paid. Credit sales and zero totals still
 * apply nothing, and a declared partial leg still posts exactly
 * as typed. The suppressFallback flag stays for the COD path
 * (it now only restates what the cash rule already does).
 */
export function shouldSuppressTenderFallback(input: {
  orderType: string | null | undefined;
  collectionStatus: string | null | undefined;
  paymentType: 'cash' | 'credit';
}): boolean {
  if (String(input.orderType || '').trim() !== 'delivery') return false;
  if (input.paymentType === 'credit') return false;
  const status = String(input.collectionStatus || '').trim();
  return status !== 'prepaid_by_rep' && status !== 'prepaid_online';
}

function cents(value: number, label: string, digits: MoneyDigits = 2): number {
  const amount = Number(value);
  const scale = 10 ** digits;
  const rounded = Math.round(amount * scale);
  if (
    !Number.isFinite(amount) ||
    !Number.isSafeInteger(rounded) ||
    rounded < 0 ||
    Math.abs(amount * scale - rounded) > 0.001
  ) {
    throw new AppError(`${label} must be a non-negative amount to the cent`, 'INVALID_PAID_AMOUNT', 400);
  }
  return rounded;
}

export function allocateSaleTenders(input: {
  paymentType: 'cash' | 'credit';
  payments: SaleTenderInput[];
  collectibleTotal: number;
  fallbackChannel: SaleTenderChannel;
  tenderedCash?: number;
  digits?: MoneyDigits;
  suppressFallback?: boolean;
  /**
   * INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: the cashier explicitly
   * sent the excess to the selected customer's account, so tender
   * above the collectible total is RETAINED (amount) instead of
   * refused (electronic) or handed back as change (cash). The
   * invoice-applied share stays in appliedAmount; the rest is
   * accountExcessAmount. Caller gates customer/counter eligibility.
   */
  retainExcessToAccount?: boolean;
}): {
  payments: AppliedSaleTender[];
  appliedAmount: number;
  retainedAmount: number;
  accountExcessAmount: number;
  tenderedAmount: number;
  changeAmount: number;
} {
  const digits = input.digits ?? 2;
  const scale = 10 ** digits;
  const totalCents = cents(input.collectibleTotal, 'Invoice total', digits);
  const declared = input.payments.length
    ? input.payments
    : input.paymentType === 'credit' || input.paymentType === 'cash' || totalCents === 0 || input.suppressFallback
      ? []
      : [{ paymentChannel: input.fallbackChannel, amount: totalCents / scale }];
  const cashOverride = cents(input.tenderedCash || 0, 'Cash tender', digits);
  const nonCash = declared.filter((row) => row.paymentChannel !== 'cash');
  const cash = declared.filter((row) => row.paymentChannel === 'cash');
  const applied: AppliedSaleTender[] = [];
  let remaining = totalCents;
  for (const row of nonCash) {
    const amount = cents(row.amount, 'Non-cash payment', digits);
    if (amount <= 0 || (amount > remaining && !input.retainExcessToAccount))
      throw new AppError('Non-cash payment exceeds invoice balance', 'NON_CASH_OVERPAYMENT', 400);
    const used = Math.min(amount, remaining);
    applied.push({
      paymentChannel: row.paymentChannel,
      amount: amount / scale,
      tenderedAmount: amount / scale,
      changeAmount: 0,
      appliedAmount: used / scale,
      accountExcessAmount: (amount - used) / scale,
    });
    remaining -= used;
  }
  const cashDeclared = cash.map((row) => cents(row.amount, 'Cash payment', digits));
  if (cashDeclared.some((amount) => amount <= 0))
    throw new AppError('Cash payment must be positive', 'INVALID_PAID_AMOUNT', 400);
  const declaredCashTotal = cashDeclared.reduce((sum, amount) => sum + amount, 0);
  if (cashOverride > 0 && cash.length === 0)
    throw new AppError('Cash tender requires a cash payment line', 'CASH_TENDER_WITHOUT_CASH', 400);
  if (cash.length > 1 && cashOverride > declaredCashTotal)
    throw new AppError('Use a single cash payment line for excess tender', 'AMBIGUOUS_CASH_TENDER', 400);
  const tenderedCash = Math.max(declaredCashTotal, cashOverride);
  if (tenderedCash > 0 && remaining === 0 && !input.retainExcessToAccount)
    throw new AppError('Cash tender exceeds invoice balance', 'INVALID_PAID_AMOUNT', 400);
  for (let index = 0; index < cash.length; index += 1) {
    const tender = index === 0 && cash.length === 1 ? tenderedCash : cashDeclared[index];
    const used = Math.min(tender, remaining);
    if (used <= 0 && !input.retainExcessToAccount)
      throw new AppError('Cash tender exceeds invoice balance', 'INVALID_PAID_AMOUNT', 400);
    const retained = input.retainExcessToAccount ? tender : used;
    applied.push({
      paymentChannel: 'cash',
      amount: retained / scale,
      tenderedAmount: tender / scale,
      changeAmount: (tender - retained) / scale,
      appliedAmount: used / scale,
      accountExcessAmount: (retained - used) / scale,
    });
    remaining -= used;
  }
  const appliedCents = totalCents - remaining;
  const retainedCents = applied.reduce((sum, row) => sum + cents(row.amount, 'Retained tender', digits), 0);
  return {
    payments: applied,
    appliedAmount: appliedCents / scale,
    retainedAmount: retainedCents / scale,
    accountExcessAmount: (retainedCents - appliedCents) / scale,
    tenderedAmount: tenderedCash / scale,
    changeAmount:
      (tenderedCash -
        applied
          .filter((row) => row.paymentChannel === 'cash')
          .reduce((sum, row) => sum + cents(row.amount, 'Cash applied', digits), 0)) /
      scale,
  };
}
