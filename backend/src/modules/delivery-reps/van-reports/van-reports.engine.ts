import { AppError } from '../../../common/errors/app-error';
import { dateKey, resolveTenantDayRange, roundMoney, type MoneyDigits } from './van-reports-money.helper';

/**
 * Van distribution reports V1 — pure calculation engine.
 *
 * Locked contract (2026-12-21): every money figure is derived from
 * posted documents, never from `sales.paid_amount` (0 for van cash and
 * split sales) and never by netting shortage against overage. A split
 * sale's credit leg comes only from its customer_ledger `sale_credit`
 * row; a split without a verifiable leg (missing, negative, or above
 * the invoice total) contributes to gross/net/invoice-count only and
 * its whole value is reported as unverified — zero cash, zero credit,
 * zero receipts, zero net-credit movement.
 */

export type VanReportPreset =
  'today' | 'yesterday' | 'current_week' | 'last_7_days' | 'current_month' | 'last_30_days' | 'custom';

export type WeekStartDay = 'saturday' | 'sunday' | 'monday';

export const WEEK_START_DAYS: readonly WeekStartDay[] = ['saturday', 'sunday', 'monday'];

export function normalizeWeekStartDay(value: unknown): WeekStartDay {
  const candidate = String(value ?? '')
    .trim()
    .toLowerCase();
  return (WEEK_START_DAYS as readonly string[]).includes(candidate) ? (candidate as WeekStartDay) : 'saturday';
}

export interface ResolvedVanRange {
  preset: VanReportPreset;
  fromDate: string;
  toDate: string;
  timezone: string;
  weekStartDay: WeekStartDay;
  from: Date;
  to: Date;
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

const WEEK_START_UTC_DAY: Record<WeekStartDay, number> = { sunday: 0, monday: 1, saturday: 6 };

/**
 * Resolve a preset to tenant-calendar dates, then to instants through
 * resolveTenantDayRange (tenant midnight .. tenant 23:59:59.999).
 * last_7_days is exactly 7 calendar days including today; last_30_days
 * exactly 30. current_week runs from the configured week-start day
 * through today; current_month from the 1st through today.
 */
export function resolveVanReportRange(input: {
  preset?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
  timezone: string;
  weekStartDay: WeekStartDay;
  now?: Date;
}): ResolvedVanRange {
  const preset = (String(input.preset || 'today').trim() || 'today') as VanReportPreset;
  const today = dateKey(input.now ?? new Date(), input.timezone);
  let fromDate: string;
  let toDate: string;
  switch (preset) {
    case 'today':
      fromDate = toDate = today;
      break;
    case 'yesterday':
      fromDate = toDate = addDays(today, -1);
      break;
    case 'last_7_days':
      fromDate = addDays(today, -6);
      toDate = today;
      break;
    case 'last_30_days':
      fromDate = addDays(today, -29);
      toDate = today;
      break;
    case 'current_month':
      fromDate = `${today.slice(0, 8)}01`;
      toDate = today;
      break;
    case 'current_week': {
      const [y, m, d] = today.split('-').map(Number);
      const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      const back = (weekday - WEEK_START_UTC_DAY[input.weekStartDay] + 7) % 7;
      fromDate = addDays(today, -back);
      toDate = today;
      break;
    }
    case 'custom': {
      fromDate = String(input.fromDate || '').trim();
      toDate = String(input.toDate || '').trim();
      const validDay = (d: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
        const [y, m, day] = d.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, day));
        return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === day;
      };
      if (!validDay(fromDate) || !validDay(toDate)) {
        throw new AppError('تاريخ الفترة غير صالح (يوم غير موجود في التقويم)', 'INVALID_DATE_RANGE', 400);
      }
      if (fromDate > toDate) {
        throw new AppError('تاريخ بداية الفترة بعد تاريخ نهايتها', 'INVALID_DATE_RANGE', 400);
      }
      break;
    }
    default:
      throw new AppError('فترة التقرير غير معروفة', 'INVALID_PRESET', 400);
  }
  const bounds = resolveTenantDayRange(fromDate, toDate, input.timezone);
  return {
    preset,
    fromDate,
    toDate,
    timezone: input.timezone,
    weekStartDay: input.weekStartDay,
    from: bounds.from as Date,
    to: bounds.to as Date,
  };
}

export interface PaymentLegs {
  cashLeg: number;
  creditLeg: number;
  electronicLeg: number;
  unverifiedSplitAmount: number;
  unverifiedSplit: boolean;
}

const ELECTRONIC_PAYMENT_TYPES = new Set(['card', 'instapay', 'vodafone_cash']);

/** Split one van invoice into cash / credit / electronic legs. */
export function splitPaymentLegs(
  paymentType: string,
  total: number,
  splitCreditLeg: number | null,
  digits: MoneyDigits = 2,
): PaymentLegs {
  const amount = roundMoney(Number(total || 0), digits);
  const zero: PaymentLegs = {
    cashLeg: 0,
    creditLeg: 0,
    electronicLeg: 0,
    unverifiedSplitAmount: 0,
    unverifiedSplit: false,
  };
  if (paymentType === 'cash') return { ...zero, cashLeg: amount };
  if (paymentType === 'credit') return { ...zero, creditLeg: amount };
  if (ELECTRONIC_PAYMENT_TYPES.has(paymentType)) return { ...zero, electronicLeg: amount };
  if (paymentType === 'split') {
    const credit = splitCreditLeg == null ? null : roundMoney(Number(splitCreditLeg), digits);
    if (credit == null || !Number.isFinite(credit) || credit < 0 || credit > amount) {
      return { ...zero, unverifiedSplitAmount: amount, unverifiedSplit: true };
    }
    return { ...zero, creditLeg: credit, cashLeg: roundMoney(amount - credit, digits) };
  }
  // Unknown tender on a van invoice: never guess a leg for it.
  return { ...zero, unverifiedSplitAmount: amount, unverifiedSplit: true };
}

/**
 * Expected cash to hand over for ONE trip. `cashCollected` is the trip
 * counter, already net of approved cash returns, so cash_refunds is
 * never subtracted a second time. Expenses above the cash in hand
 * become a reimbursement due to the rep, not a negative hand-over.
 */
export function expectedTripCash(
  cashCollected: number,
  expenses: number,
  digits: MoneyDigits = 2,
): { expectedCashToHandOver: number; expenseReimbursementDue: number } {
  const raw = roundMoney(Number(cashCollected || 0) - Number(expenses || 0), digits);
  return {
    expectedCashToHandOver: Math.max(0, raw),
    expenseReimbursementDue: Math.max(0, roundMoney(-raw, digits)),
  };
}

export type VisitResult = 'sale' | 'collection_only' | 'negative';

export interface VisitEvidence {
  repId: number;
  customerId: number;
  day: string;
  kind: 'sale' | 'collection' | 'negative';
  reason?: string | null;
  saleId?: number | null;
  paymentId?: number | null;
}

export interface ClassifiedVisit {
  repId: number;
  customerId: number;
  day: string;
  result: VisitResult;
  reason: string | null;
  saleId: number | null;
  paymentId: number | null;
}

/**
 * One visit per (rep, customer, tenant day) across every source
 * (van sales, collections, field visits, store visits). Priority:
 * sale > collection_only > negative — a collection on a day that also
 * carries a negative visit is a collection visit, never negative.
 */
export function classifyVisits(evidence: VisitEvidence[]): ClassifiedVisit[] {
  const byKey = new Map<string, ClassifiedVisit & { hasSale: boolean; hasCollection: boolean }>();
  for (const item of evidence) {
    if (!item.repId || !item.customerId || !item.day) continue;
    const key = `${item.repId}:${item.customerId}:${item.day}`;
    let visit = byKey.get(key);
    if (!visit) {
      visit = {
        repId: item.repId,
        customerId: item.customerId,
        day: item.day,
        result: 'negative',
        reason: null,
        saleId: null,
        paymentId: null,
        hasSale: false,
        hasCollection: false,
      };
      byKey.set(key, visit);
    }
    if (item.kind === 'sale') {
      visit.hasSale = true;
      if (visit.saleId == null && item.saleId != null) visit.saleId = item.saleId;
    } else if (item.kind === 'collection') {
      visit.hasCollection = true;
      if (visit.paymentId == null && item.paymentId != null) visit.paymentId = item.paymentId;
    } else if (!visit.reason && item.reason) {
      visit.reason = item.reason;
    }
  }
  return [...byKey.values()]
    .map((visit) => ({
      repId: visit.repId,
      customerId: visit.customerId,
      day: visit.day,
      result: (visit.hasSale ? 'sale' : visit.hasCollection ? 'collection_only' : 'negative') as VisitResult,
      reason: visit.hasSale || visit.hasCollection ? null : visit.reason,
      saleId: visit.saleId,
      paymentId: visit.paymentId,
    }))
    .sort((a, b) => (a.day === b.day ? a.repId - b.repId || a.customerId - b.customerId : a.day < b.day ? 1 : -1));
}

export interface VisitCounts {
  sale: number;
  collectionOnly: number;
  negative: number;
  total: number;
  saleRate: number;
  productiveRate: number;
}

export function countVisits(visits: ClassifiedVisit[]): VisitCounts {
  const sale = visits.filter((v) => v.result === 'sale').length;
  const collectionOnly = visits.filter((v) => v.result === 'collection_only').length;
  const negative = visits.filter((v) => v.result === 'negative').length;
  const total = sale + collectionOnly + negative;
  const pct = (part: number) => (total ? roundMoney((part / total) * 100, 2) : 0);
  return { sale, collectionOnly, negative, total, saleRate: pct(sale), productiveRate: pct(sale + collectionOnly) };
}
