import { type MoneyDigits, roundMoney as roundBookMoney } from '../../accounting/engines/money-minor-units.engine';
import { isValidCoordinatePair } from './rep-geo.slice';
import type { CustomerRepBalanceBreakdown } from './rep-ids.slice';

export { aggregateCustomerBalancesByRep } from '../../../common/utils/customer-rep-balances.util';

/**
 * H9 (D4): a visit carries usable GPS only when both coordinates are
 * finite, in range, and not the (0, 0) "no fix" pair — the same
 * validity rule as isValidCoordinatePair. Null, undefined, NaN, or
 * (0, 0) all count as missing GPS.
 */
export function hasGpsCoordinates(lat: unknown, lng: unknown): boolean {
  return isValidCoordinatePair(Number(lat), Number(lng));
}

/**
 * Resolves the isolated balance visible to a specific rep (`repId`) for a customer.
 * - Strictly returns only `repId`'s own ledger balance (`byRepId[repId].balance`).
 * - Fallback: If no rep has any ledger balance on this customer (`totalRepBalance === 0`)
 *   AND the customer has a legacy opening balance (`unassignedBalance > 0`)
 *   AND the customer is exclusively assigned to this single rep (`assignedRepIds.length === 1 && assignedRepIds[0] === repId`),
 *   returns `unassignedBalance`.
 * - Otherwise returns `0` if `repId` has no ledger transactions with the customer (never leaks another rep's balance).
 */
export function resolveIsolatedRepCustomerBalance(params: {
  repId: number;
  breakdown?: CustomerRepBalanceBreakdown | null;
  assignedRepIds?: number[];
  fallbackTotalBalance?: number;
  moneyDigits: MoneyDigits;
}): {
  repBalance: number;
  otherRepsBalance: number;
  totalCustomerBalance: number;
} {
  const repId = Number(params.repId);
  const breakdown = params.breakdown;
  const assignedIds = params.assignedRepIds || [];

  if (!breakdown) {
    const total = roundBookMoney(Number(params.fallbackTotalBalance || 0), params.moneyDigits);
    const isExclusivelyAssignedToRep = assignedIds.length === 1 && Number(assignedIds[0]) === repId;
    const repBal = isExclusivelyAssignedToRep ? total : 0;
    return {
      repBalance: repBal,
      otherRepsBalance: roundBookMoney(Math.max(0, total - repBal), params.moneyDigits),
      totalCustomerBalance: total,
    };
  }

  const ownEntry = breakdown.byRepId[repId];
  const ownLedgerBalance = ownEntry ? roundBookMoney(ownEntry.balance, params.moneyDigits) : 0;
  const otherRepsLedgerBalance = roundBookMoney(
    breakdown.repBalances.filter((r) => r.repId !== repId && r.balance > 0).reduce((sum, r) => sum + r.balance, 0),
    params.moneyDigits,
  );

  const isExclusivelyAssignedToRep =
    assignedIds.length === 1 && Number(assignedIds[0]) === repId && otherRepsLedgerBalance === 0;

  const effectiveRepBalance =
    isExclusivelyAssignedToRep && breakdown.unassignedBalance > 0
      ? roundBookMoney(ownLedgerBalance + breakdown.unassignedBalance, params.moneyDigits)
      : ownLedgerBalance;

  return {
    repBalance: effectiveRepBalance,
    otherRepsBalance: otherRepsLedgerBalance,
    totalCustomerBalance: breakdown.totalCustomerBalance,
  };
}

/**
 * What a rep may see of a shared customer's credit position: his
 * OWN share plus the available credit the server derives from the
 * TOTAL balance — never the total itself and never another rep's
 * share (owner order 2026-12-25, supersedes the total-debt-visible
 * reading; the ceiling preview survives without naming the debt).
 * Null when credit is unlimited (no cap to preview).
 */
export function repVisibleAvailableCredit(params: {
  creditLimit: number;
  creditUnlimited: boolean;
  totalCustomerBalance: number;
  moneyDigits: MoneyDigits;
}): number | null {
  if (params.creditUnlimited) return null;
  return roundBookMoney(
    Math.max(0, Number(params.creditLimit || 0) - Number(params.totalCustomerBalance || 0)),
    params.moneyDigits,
  );
}

/**
 * Validates that a field representative's collection from a shared customer
 * does not encroach upon or deduct from another representative's isolated debt balance.
 */
export function validateIsolatedRepCollection(params: {
  repId: number;
  collectionAmount: number;
  repBalance: number;
  otherRepsBalance: number;
  totalCustomerBalance: number;
  moneyDigits: MoneyDigits;
}): {
  allowed: boolean;
  errorCode?: string;
  errorMessage?: string;
  repPreviousBalance: number;
  repNewBalance: number;
  companyPreviousBalance: number;
  companyNewBalance: number;
} {
  const amount = roundBookMoney(Number(params.collectionAmount || 0), params.moneyDigits);
  const repPreviousBalance = roundBookMoney(Number(params.repBalance || 0), params.moneyDigits);
  const otherRepsBalance = roundBookMoney(Number(params.otherRepsBalance || 0), params.moneyDigits);
  const companyPreviousBalance = roundBookMoney(Number(params.totalCustomerBalance || 0), params.moneyDigits);

  if (amount <= 0) {
    return {
      allowed: false,
      errorCode: 'INVALID_COLLECTION_AMOUNT',
      errorMessage: 'يجب أن تكون قيمة التحصيل أكبر من الصفر',
      repPreviousBalance,
      repNewBalance: repPreviousBalance,
      companyPreviousBalance,
      companyNewBalance: companyPreviousBalance,
    };
  }

  // If the amount exceeds this rep's own balance AND another rep has balance on this customer,
  // block immediately to prevent mixing rep accounts!
  if (amount > repPreviousBalance && otherRepsBalance > 0) {
    return {
      allowed: false,
      errorCode: 'REP_ISOLATED_BALANCE_EXCEEDED',
      errorMessage:
        repPreviousBalance <= 0
          ? `لا توجد مديونية مستحقة لك على هذا العميل (رصيدك معه: 0 ج.م) — التحصيل منه يخص مندوباً آخر وعهده مستقلة.`
          : `لا يمكن تحصيل مبلغ (${amount} ج.م) أكبر من مديونية العميل الخاصة بعهدتك (${repPreviousBalance} ج.م) — باقي مديونية العميل تخص مندوباً آخر وعهده مستقلة.`,
      repPreviousBalance,
      repNewBalance: repPreviousBalance,
      companyPreviousBalance,
      companyNewBalance: companyPreviousBalance,
    };
  }

  // Cross-rep double-collect guard: a company credit (another rep
  // collected an advance, or an unassigned credit) already offsets
  // this rep's isolated owed share. Cash above the company's NET
  // owed would collect the same money twice — the customer paid the
  // advance to the company, so the net is all that is still due in
  // cash. Pure advance (own balance <= 0) stays allowed below.
  const offsetCredit = roundBookMoney(
    Math.max(0, repPreviousBalance + otherRepsBalance - companyPreviousBalance),
    params.moneyDigits,
  );
  if (repPreviousBalance > 0 && offsetCredit > 0 && amount > Math.max(0, companyPreviousBalance)) {
    return {
      allowed: false,
      errorCode: 'REP_ISOLATED_BALANCE_EXCEEDED',
      errorMessage:
        companyPreviousBalance <= 0
          ? `العميل له رصيد دائن عند الشركة بيغطي مديونيتك معه (${repPreviousBalance} ج.م) — ما تحصلش كاش تاني، الرصيد الدائن هيتخصم من فواتيره الجاية.`
          : `العميل له رصيد دائن عند الشركة بيقلل اللي تقدر تحصله كاش دلوقتي — التحصيل ما يزيدش عن المستحق فعلاً عشان ما يتحصلش مرتين.`,
      repPreviousBalance,
      repNewBalance: repPreviousBalance,
      companyPreviousBalance,
      companyNewBalance: companyPreviousBalance,
    };
  }
  // INV-VAN-COLLECTION-ADVANCE-CREDIT (owner order 2026-12-25,
  // supersedes INV-REP-COLLECTION-TOTAL-BALANCE-CAP): an advance /
  // overpayment is allowed — collecting above the total debt (or
  // from a zero-debt customer) records a credit balance (له) the
  // next invoices draw down. The cross-rep guard above still runs
  // first: another rep's share stays refused under its own code.
  return {
    allowed: true,
    repPreviousBalance,
    repNewBalance: roundBookMoney(repPreviousBalance - amount, params.moneyDigits),
    companyPreviousBalance,
    companyNewBalance: roundBookMoney(companyPreviousBalance - amount, params.moneyDigits),
  };
}
