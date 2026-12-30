import { AppError } from '../../../common/errors/app-error';
import { roundMoney, type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import type { ShiftCustomerCollectionsByChannel } from './shift-customer-collections.helper';
import { formatDailyDocumentNumber } from '../../../common/utils/document-number.util';
import { todayTenantDate } from '../../../common/utils/tenant-timezone.util';
import { OFFLINE_CREATED_AT_MAX_AGE_MS, validateOfflineCreatedAt } from '../../../common/utils/client-date-bounds.util';

type CashDrawerQuery = Record<string, unknown>;
type CashDrawerMappedRow = Record<string, unknown>;

type CashDrawerShiftSource = {
  id?: number | string;
  doc_no?: string | null;
  branch_id?: number | string | null;
  location_id?: number | string | null;
  opened_by?: number | string | null;
  cash_sales_total?: number | string | null;
  card_sales_total?: number | string | null;
  wallet_sales_total?: number | string | null;
  instapay_sales_total?: number | string | null;
  credit_sales_total?: number | string | null;
  delivery_sales_total?: number | string | null;
  delivery_fee_total?: number | string | null;
  freelance_delivery_fee_total?: number | string | null;
  store_delivery_fee_total?: number | string | null;
  net_store_sales_total?: number | string | null;
  shift_sales_total?: number | string | null;
  tip_sales_total?: number | string | null;
  sale_count?: number | string | null;
  mixed_sale_count?: number | string | null;
  card_operation_count?: number | string | null;
  wallet_operation_count?: number | string | null;
  instapay_operation_count?: number | string | null;
  cash_drawer_movement_total?: number | string | null;
  cash_drawer_cash_in_total?: number | string | null;
  cash_drawer_delivery_cash_in_total?: number | string | null;
  cash_drawer_manual_cash_in_total?: number | string | null;
  cash_drawer_cash_out_total?: number | string | null;
  sale_cash_total?: number | string | null;
  supplier_payments_total?: number | string | null;
  expenses_total?: number | string | null;
  service_cash_total?: number | string | null;
  service_card_total?: number | string | null;
  service_total?: number | string | null;
  sale_return_cash_refund_total?: number | string | null;
  sale_return_card_refund_total?: number | string | null;
  sale_return_total?: number | string | null;
  customerCollectionsTotal?: number | string | null;
  customerCollectionsByChannel?: ShiftCustomerCollectionsByChannel | null;
  cancelledSaleCashTotal?: number | string | null;
  // INV-SHIFT-CLOSE-DISCOUNT-SUMMARY: hydrated by hydrateShiftRow.
  shiftDiscountTotal?: number | string | null;
  shiftDiscountGrossTotal?: number | string | null;
  shiftDiscountPercent?: number | string | null;
  terminal_code?: string | null;
  opening_cash?: number | string | null;
  opening_note?: string | null;
  status?: string | null;
  expected_cash?: number | string | null;
  counted_cash?: number | string | null;
  variance?: number | string | null;
  close_safe_sweep_amount?: number | string | null;
  close_safe_sweep_account_id?: number | string | null;
  close_safe_sweep_journal_entry_id?: number | string | null;
  close_note?: string | null;
  closed_by?: number | string | null;
  closed_by_name?: string | null;
  closed_at?: Date | string | null;
  created_at?: Date | string | null;
  branch_name?: string | null;
  location_name?: string | null;
  opened_by_name?: string | null;
  movement_items?: Array<{
    id: string;
    kind: 'cash_in' | 'cash_out' | 'delivery' | 'expense' | 'supplier_payment' | 'return';
    kindLabel: string;
    amount: number;
    note: string;
    createdAt: string;
  }>;
};

const BLIND_CLOSE_PREFIX = 'BLIND_CLOSE::';

type BlindCloseOperationDetail = {
  amount: number;
  reference?: string;
};

type BlindClosePayload = {
  blindClose: true;
  declared?: {
    cash?: number;
    cardTotal?: number;
    cardCount?: number;
    walletTotal?: number;
    walletCount?: number;
    instapayTotal?: number;
    instapayCount?: number;
  };
  detailTotals?: {
    card?: number;
    wallet?: number;
    instapay?: number;
  };
  details?: {
    card?: BlindCloseOperationDetail[];
    wallet?: BlindCloseOperationDetail[];
    instapay?: BlindCloseOperationDetail[];
  };
  managerReview?: {
    note?: string;
    reviewedById?: number;
    reviewedByName?: string;
    reviewedAt?: string;
  };
  /**
   * INV-BLIND-CLOSE-DECLARED-RECONCILIATION: the authoritative
   * declared-vs-computed reconciliation, written by manager review
   * at book digits. The review dialog's client-side diff is
   * transient and 2dp; this record is durable and survives the
   * review. Absent on shifts closed before the package, and on
   * non-blind closes.
   */
  reconciliation?: BlindCloseReconciliation;
  note?: string;
};

export type BlindCloseChannelReconciliation = {
  declared: number;
  computed: number;
  delta: number;
  declaredCount: number;
  computedCount: number;
  countDelta: number;
  /**
   * INV-REST-SHIFT-CLOSE-CONTROL (I22): the sum of the itemised
   * operation details the cashier entered for this channel, and its
   * difference from the declared total. A declaration whose details
   * do not add up to the declared total is a mismatch even when the
   * declared total happens to equal the computed total — the old
   * reconciliation never read detailTotals at all.
   */
  detailTotal: number;
  detailDelta: number;
};

export type BlindCloseReconciliation = {
  card: BlindCloseChannelReconciliation;
  wallet: BlindCloseChannelReconciliation;
  instapay: BlindCloseChannelReconciliation;
};

type ParsedCloseNote = {
  raw: string;
  hasBlindPrefix: boolean;
  isBlindMetadataValid: boolean;
  note: string;
  blindClose: BlindClosePayload | null;
};

export function paginateCashDrawerRows<T>(
  rows: T[],
  query: CashDrawerQuery,
): { rows: T[]; pagination: Record<string, number> } {
  const rawPage = Number(query.page || 1);
  const rawPageSize = Number(query.pageSize || 20);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  const pageSize = Number.isFinite(rawPageSize) ? Math.min(100, Math.max(1, Math.floor(rawPageSize))) : 20;
  const totalItems = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  const sliced = rows.slice(start, start + pageSize);
  return {
    rows: sliced,
    pagination: {
      page: safePage,
      pageSize,
      totalItems,
      totalPages,
      rangeStart: totalItems ? start + 1 : 0,
      rangeEnd: totalItems ? start + sliced.length : 0,
    },
  };
}

function cashDrawerDateKey(value: unknown, timeZone?: string): string {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return '';
    return timeZone ? todayTenantDate(timeZone, value) : value.toISOString().slice(0, 10);
  }
  return String(value || '').slice(0, 10);
}

export function filterCashDrawerRows(
  rows: CashDrawerMappedRow[],
  query: CashDrawerQuery,
  todayKey?: string,
  timeZone?: string,
): CashDrawerMappedRow[] {
  const search = String(query.search || '')
    .trim()
    .toLowerCase();
  const filter = String(query.filter || query.status || 'all')
    .trim()
    .toLowerCase();
  const today = todayKey ?? (timeZone ? todayTenantDate(timeZone) : new Date().toISOString().slice(0, 10));
  return rows.filter((row) => {
    const status = String(row.status || '');
    const variance = Number(row.variance || 0);
    // F5: the differences filter keys off hasVariance as well as the
    // amount. For a cashier viewer the amounts are blinded to 0, so
    // the amount alone could never match — the trial's filter
    // returned zero shifts for the closer although the shift was
    // 100.00 short. hasVariance is set from the STORED variance
    // before blinding, so the flag survives without revealing the
    // expected cash or the amount to the cashier.
    if (filter === 'open' && status !== 'open') return false;
    if (filter === 'closed' && status !== 'closed') return false;
    if (filter === 'pending_review' && status !== 'pending_review') return false;
    if (filter === 'variance' && !(Math.abs(variance) > 0 || row.hasVariance === true)) return false;
    if (filter === 'today' && cashDrawerDateKey(row.openedAt || row.createdAt, timeZone) !== today) return false;
    if (!search) return true;
    return [
      row.docNo,
      row.status,
      row.branchName,
      row.locationName,
      row.openedByName,
      row.openingNote,
      row.closeNote,
    ].some((value) =>
      String(value || '')
        .toLowerCase()
        .includes(search),
    );
  });
}

function parseBlindCloseNote(rawNote: unknown): ParsedCloseNote {
  const text = String(rawNote || '');
  if (!text.startsWith(BLIND_CLOSE_PREFIX)) {
    return { raw: text, hasBlindPrefix: false, isBlindMetadataValid: false, note: text, blindClose: null };
  }

  const rawJson = text.slice(BLIND_CLOSE_PREFIX.length).trim();
  if (!rawJson) {
    return { raw: text, hasBlindPrefix: true, isBlindMetadataValid: false, note: '', blindClose: null };
  }

  try {
    const parsed = JSON.parse(rawJson) as BlindClosePayload;
    if (!parsed || typeof parsed !== 'object') {
      return { raw: text, hasBlindPrefix: true, isBlindMetadataValid: false, note: '', blindClose: null };
    }
    return {
      raw: text,
      hasBlindPrefix: true,
      isBlindMetadataValid: true,
      note: String(parsed.note || ''),
      blindClose: parsed,
    };
  } catch {
    return { raw: text, hasBlindPrefix: true, isBlindMetadataValid: false, note: '', blindClose: null };
  }
}

function normalizeBlindOperationList(value: unknown): BlindCloseOperationDetail[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const amount = Number((entry as { amount?: unknown })?.amount || 0);
    const reference = String((entry as { reference?: unknown })?.reference || '').trim();
    return {
      // INV-BLIND-CLOSE-DECLARED-RECONCILIATION: the stored amount is
      // kept whole. The old toFixed(2) re-truncated 3-decimal declared
      // detail amounts on every read; values stored at 2dp before the
      // package parse back identically.
      amount: Number.isFinite(amount) ? amount : 0,
      ...(reference ? { reference } : {}),
    };
  });
}

export function summarizeCashDrawerRows(
  rows: CashDrawerMappedRow[],
  moneyDigits: MoneyDigits = 2,
): Record<string, unknown> {
  const openRows = rows.filter((row) => String(row.status || '') === 'open');
  const pendingReviewRows = rows.filter((row) => String(row.status || '') === 'pending_review');
  return {
    totalItems: rows.length,
    openShiftCount: openRows.length,
    pendingReviewCount: pendingReviewRows.length,
    openShiftDocNo: openRows[0] ? String(openRows[0].docNo || openRows[0].id || '') : '',
    totalVariance: roundMoney(
      rows.reduce((sum, row) => sum + Number(row.variance || 0), 0),
      moneyDigits,
    ),
    // F5: how many shifts differ, by flag rather than by amount — for
    // a cashier viewer the amounts are blinded to 0 (totalVariance
    // reads 0), but the count still says a shift differs.
    differingShiftCount: rows.filter((row) => Number(row.variance || 0) !== 0 || row.hasVariance === true).length,
  };
}

export function mapCashDrawerShiftRow(row: CashDrawerShiftSource): CashDrawerMappedRow {
  const parsedClose = parseBlindCloseNote(row.close_note);
  const blindDeclared = parsedClose.blindClose?.declared || {};
  const blindDetailTotals = parsedClose.blindClose?.detailTotals || {};
  const blindDetails = parsedClose.blindClose?.details || {};
  const managerReview = parsedClose.blindClose?.managerReview || {};
  const blindCloseMetadataStatus = parsedClose.isBlindMetadataValid
    ? 'valid'
    : parsedClose.hasBlindPrefix
      ? 'invalid'
      : 'missing';

  return {
    id: String(row.id || ''),
    docNo: row.doc_no || (row.id ? `SHIFT-${row.id}` : ''),
    branchId: row.branch_id ? String(row.branch_id) : '',
    branchName: row.branch_name || '',
    locationId: row.location_id ? String(row.location_id) : '',
    locationName: row.location_name || '',
    openedById: row.opened_by ? String(row.opened_by) : '',
    openedByName: row.opened_by_name || '',
    cashSalesTotal: Number(row.cash_sales_total || 0),
    cardSalesTotal: Number(row.card_sales_total || 0),
    walletSalesTotal: Number(row.wallet_sales_total || 0),
    instapaySalesTotal: Number(row.instapay_sales_total || 0),
    creditSalesTotal: Number(row.credit_sales_total || 0),
    deliverySalesTotal: Number(row.delivery_sales_total || 0),
    deliveryFeeTotal: Number(row.delivery_fee_total || 0),
    freelanceDeliveryFeeTotal: Number(row.freelance_delivery_fee_total || 0),
    storeDeliveryFeeTotal: Number(row.store_delivery_fee_total || 0),
    netStoreSalesTotal: Number(row.net_store_sales_total || 0),
    shiftSalesTotal: Number(row.shift_sales_total || 0),
    tipSalesTotal: Number(row.tip_sales_total || 0),
    // INV-SHIFT-CLOSE-DISCOUNT-SUMMARY: hydrated by hydrateShiftRow;
    // 0 on rows the summary query cannot reach.
    shiftDiscountTotal: Number(row.shiftDiscountTotal || 0),
    shiftDiscountGrossTotal: Number(row.shiftDiscountGrossTotal || 0),
    shiftDiscountPercent: Number(row.shiftDiscountPercent || 0),
    saleCount: Number(row.sale_count || 0),
    mixedSalesCount: Number(row.mixed_sale_count || 0),
    cardOperationCount: Number(row.card_operation_count || 0),
    walletOperationCount: Number(row.wallet_operation_count || 0),
    instapayOperationCount: Number(row.instapay_operation_count || 0),
    cashDrawerMovementTotal: Number(row.cash_drawer_movement_total || 0),
    cashDrawerCashInTotal: Number(row.cash_drawer_cash_in_total || 0),
    cashDrawerDeliveryCashInTotal: Number(row.cash_drawer_delivery_cash_in_total || 0),
    cashDrawerManualCashInTotal: Number(row.cash_drawer_manual_cash_in_total || 0),
    cashDrawerCashOutTotal: Number(row.cash_drawer_cash_out_total || 0),
    saleCashTotal: Number(row.sale_cash_total || 0),
    supplierPaymentsTotal: Number(row.supplier_payments_total || 0),
    expensesTotal: Number(row.expenses_total || 0),
    serviceCashTotal: Number(row.service_cash_total || 0),
    serviceCardTotal: Number(row.service_card_total || 0),
    serviceTotal: Number(row.service_total || 0),
    saleReturnCashRefundTotal: Number(row.sale_return_cash_refund_total || 0),
    saleReturnCardRefundTotal: Number(row.sale_return_card_refund_total || 0),
    saleReturnTotal: Number(row.sale_return_total || 0),
    // INV-REST-SHIFT-CLOSE-CONTROL (I25): the two expected-cash
    // components the close card and the Z-report used to omit.
    // Hydrated by hydrateShiftRow; 0 on rows closed before the
    // package (the columns are computed live, never stored).
    customerCollectionsTotal: Number(row.customerCollectionsTotal || 0),
    // INV-SHIFT-EXPECTED-PER-METHOD-COLLECTIONS: per-channel customer
    // collections feeding the electronic expected totals (POS sales
    // only before). Hydrated by hydrateShiftRow; null on rows closed
    // before the package (computed live, never stored).
    customerCollectionsByChannel: row.customerCollectionsByChannel || null,
    cancelledSaleCashTotal: Number(row.cancelledSaleCashTotal || 0),
    terminalCode: row.terminal_code ? String(row.terminal_code) : null,
    openingCash: Number(row.opening_cash || 0),
    openingNote: row.opening_note || '',
    status: row.status || 'open',
    expectedCash: Number(row.expected_cash || 0),
    countedCash: row.counted_cash == null ? null : Number(row.counted_cash || 0),
    variance: row.variance == null ? 0 : Number(row.variance || 0),
    closeSafeSweepAmount: Number(row.close_safe_sweep_amount || 0),
    closeSafeSweepAccountId: row.close_safe_sweep_account_id ? String(row.close_safe_sweep_account_id) : null,
    closeSafeSweepJournalEntryId:
      row.close_safe_sweep_journal_entry_id == null ? null : Number(row.close_safe_sweep_journal_entry_id || 0),
    retainedDrawerCash:
      row.counted_cash == null
        ? null
        : Math.max(0, Number(row.counted_cash || 0) - Number(row.close_safe_sweep_amount || 0)),
    // F5: difference flag, set from the STORED variance here — before
    // the cashier-view blinding in rawList zeroes the amount. The
    // flag (not the amount) is what the differences filter and the
    // summary count on for a cashier viewer.
    hasVariance: row.variance == null ? false : Number(row.variance || 0) !== 0,
    closeNote: parsedClose.note,
    closeNoteRaw: parsedClose.raw,
    blindCloseMode: Boolean(parsedClose.blindClose?.blindClose),
    blindCloseMetadataStatus,
    declaredCash: blindDeclared.cash == null ? null : Number(blindDeclared.cash || 0),
    declaredCardTotal: blindDeclared.cardTotal == null ? null : Number(blindDeclared.cardTotal || 0),
    declaredCardCount: blindDeclared.cardCount == null ? null : Number(blindDeclared.cardCount || 0),
    declaredWalletTotal: blindDeclared.walletTotal == null ? null : Number(blindDeclared.walletTotal || 0),
    declaredWalletCount: blindDeclared.walletCount == null ? null : Number(blindDeclared.walletCount || 0),
    declaredInstapayTotal: blindDeclared.instapayTotal == null ? null : Number(blindDeclared.instapayTotal || 0),
    declaredInstapayCount: blindDeclared.instapayCount == null ? null : Number(blindDeclared.instapayCount || 0),
    cardDetailsTotal: blindDetailTotals.card == null ? 0 : Number(blindDetailTotals.card || 0),
    walletDetailsTotal: blindDetailTotals.wallet == null ? 0 : Number(blindDetailTotals.wallet || 0),
    instapayDetailsTotal: blindDetailTotals.instapay == null ? 0 : Number(blindDetailTotals.instapay || 0),
    cardDetails: normalizeBlindOperationList(blindDetails.card),
    walletDetails: normalizeBlindOperationList(blindDetails.wallet),
    instapayDetails: normalizeBlindOperationList(blindDetails.instapay),
    managerReviewNote: String(managerReview.note || ''),
    managerReviewedById: managerReview.reviewedById == null ? null : Number(managerReview.reviewedById || 0),
    managerReviewedByName: String(managerReview.reviewedByName || ''),
    managerReviewedAt: String(managerReview.reviewedAt || ''),
    reconciliation: parsedClose.blindClose?.reconciliation || null,
    closedBy: row.closed_by_name || '',
    closedByName: row.closed_by_name || '',
    closedById: row.closed_by ? String(row.closed_by) : '',
    closedAt: row.closed_at || '',
    openedAt: row.created_at || '',
    createdAt: row.created_at || '',
    transactionCount: 0,
    movementItems: row.movement_items || [],
  };
}

export function buildCashDrawerShiftDocNo(shiftId: number, date: Date = new Date(), timeZone?: string): string {
  return formatDailyDocumentNumber('SHIFT', shiftId, date, 4, timeZone);
}

export function normalizeShiftOpenPayload(payload: {
  openingCash?: number;
  note?: string;
  branchId?: number | string | null;
  locationId?: number | string | null;
  password?: string;
  managerPin?: string;
  terminalCode?: string;
  offlineOpenedAt?: string;
}): {
  openingCash: number;
  note: string;
  branchId: number | null;
  locationId: number | null;
  password?: string;
  terminalCode: string | null;
  offlineOpenedAt: Date | null;
} {
  const rawPassword = payload.password || payload.managerPin;
  const terminalCode = String(payload.terminalCode || '')
    .trim()
    .toUpperCase();
  if (terminalCode.length > 32) throw new AppError('رمز المحطة غير صالح', 'SHIFT_TERMINAL_CODE_INVALID', 400);
  const offlineOpenedAt = validateOfflineCreatedAt(payload.offlineOpenedAt);
  return {
    openingCash: Number(payload.openingCash || 0),
    note: String(payload.note || '').trim(),
    branchId: payload.branchId ? Number(payload.branchId) : null,
    locationId: payload.locationId ? Number(payload.locationId) : null,
    password: rawPassword ? String(rawPassword).trim() : undefined,
    terminalCode: terminalCode || null,
    offlineOpenedAt,
  };
}

export function assertCashDrawerAmount(amount: number): void {
  if (!(amount > 0)) throw new AppError('المبلغ يجب أن يكون أكبر من صفر', 'AMOUNT_INVALID', 400);
}
export function assertCashDrawerCountedCash(countedCash: number): void {
  if (!(countedCash >= 0)) throw new AppError('المبلغ المعدود لا يمكن أن يكون سالبًا', 'COUNTED_CASH_INVALID', 400);
}
/**
 * INV-SHIFT-CLOSE-NO-NEGATIVE-EXPECTED: closing a shift whose expected drawer
 * cash is negative would post a phantom cash overage (GL 7110) equal to
 * `counted - expected` and silently inflate net profit. Refuse the close so
 * the operator cancels/reclassifies the misattributed drawer payout or tops
 * up the drawer from the safe (`safe_replenishment`) first.
 */
export function assertShiftExpectedCashNonNegative(params: {
  expectedCash: number;
  digits: MoneyDigits;
  blindBalance?: boolean;
}): void {
  const expected = roundMoney(Number(params.expectedCash || 0), params.digits);
  if (expected < 0) {
    const message = params.blindBalance
      ? 'لا يمكن إغلاق الوردية لأن رصيد النقدية المتوقع سالب. تواصل مع المدير لمراجعة المصروفات أو المسحوبات المسجّلة على الوردية وتصحيحها قبل الإغلاق.'
      : `لا يمكن إغلاق الوردية برصيد نقدية متوقع سالب (${expected.toFixed(params.digits)})؛ لأن الإغلاق سيسجّل زيادة نقدية وهمية في الأرباح. قم أولاً بإلغاء المصروف أو الصرف المسجّل خطأ على الدرج وإعادة تسجيله من الخزينة الرئيسية، أو قم بتغذية الدرج من الخزينة.`;
    throw new AppError(message, 'SHIFT_CLOSE_NEGATIVE_EXPECTED_CASH', 400);
  }
}
/**
 * INV-SHIFT-CLOSE-SAFE-SWEEP: resolves and validates an optional end-of-shift
 * cash sweep from the POS drawer (1110) into the Safe / Main Treasury (1111).
 * The sweep never exceeds counted cash and never alters expected_cash/variance.
 */
export function resolveShiftCloseSafeSweep(params: {
  safeSweepAmount?: number | null;
  countedCash: number;
  digits: MoneyDigits;
}): { sweepAmount: number; retainedDrawerCash: number } {
  const counted = roundMoney(Math.max(0, Number(params.countedCash || 0)), params.digits);
  if (params.safeSweepAmount == null || params.safeSweepAmount === 0) {
    return { sweepAmount: 0, retainedDrawerCash: counted };
  }
  const raw = Number(params.safeSweepAmount);
  if (!Number.isFinite(raw) || raw < 0) {
    throw new AppError('مبلغ التوريد للخزينة يجب أن يكون رقماً غير سالب', 'SHIFT_SWEEP_AMOUNT_INVALID', 400);
  }
  const sweepAmount = roundMoney(raw, params.digits);
  if (sweepAmount > counted) {
    throw new AppError(
      'لا يمكن توريد مبلغ للخزينة أكبر من النقدية المعدودة فعلياً في الدرج',
      'SHIFT_SWEEP_EXCEEDS_COUNTED',
      400,
    );
  }
  return {
    sweepAmount,
    retainedDrawerCash: roundMoney(counted - sweepAmount, params.digits),
  };
}
export function assertCashDrawerNote(note: string, code = 'NOTE_REQUIRED', minLength = 1): void {
  if (String(note || '').trim().length < minLength) {
    throw new AppError('اكتب سبب العملية', code, 400);
  }
}
export type CashDrawerMovementType = 'cash_in' | 'cash_out' | 'safe_drop' | 'safe_replenishment' | 'drawer_transfer';
export function normalizeCashDrawerMovementType(type?: string): CashDrawerMovementType {
  const raw = String(type || '').trim();
  // INV-DRAWER-CASH-IN-NAMED-MANAGER-APPROVAL: no implicit default —
  // a missing/empty type used to become cash_in (the revenue-posting
  // type); the caller must name the movement explicitly.
  if (raw === '') {
    throw new AppError(
      'حدد نوع حركة الدرج صراحة (تغذية من الخزنة، تحويل للخزنة، داخل، خارج، أو تحويل بين الأدراج)',
      'DRAWER_MOVEMENT_TYPE_REQUIRED',
      400,
    );
  }
  if (
    raw === 'cash_in' ||
    raw === 'cash_out' ||
    raw === 'safe_drop' ||
    raw === 'safe_replenishment' ||
    raw === 'drawer_transfer'
  ) {
    return raw;
  }
  throw new AppError('نوع حركة الدرج غير معروف', 'DRAWER_MOVEMENT_TYPE_UNKNOWN', 400);
}
export function isCashDrawerTransferType(type: CashDrawerMovementType): boolean {
  return type === 'safe_drop' || type === 'safe_replenishment';
}
export function isDrawerToDrawerTransferType(type: CashDrawerMovementType): boolean {
  return type === 'drawer_transfer';
}
export function toSignedCashDrawerAmount(type: CashDrawerMovementType, amount: number): number {
  return type === 'cash_out' || type === 'safe_drop' || type === 'drawer_transfer'
    ? -Math.abs(amount)
    : Math.abs(amount);
}
// INV-DRAWER-MONEY-IN-NO-PASSWORD: only money-OUT movements need a
// password — cash leaves the drawer, so the approval secret (the
// cashier's own password, manager PIN fallback; or strict manager
// approval for drawer_transfer) proves who moved it out.
// safe_replenishment (تغذية الدرج من الخزنة) enters the drawer from
// the safe, so there is no loss to guard and no secret is required
// (owner decision reaffirmed 2026-12-30). cash_in is NOT in that
// class any more: it posts revenue (7100), so it requires a named
// manager's password approval in the write service.
export function isCashDrawerOutboundType(type: CashDrawerMovementType): boolean {
  return type === 'cash_out' || type === 'safe_drop' || type === 'drawer_transfer';
}
/**
 * Shift variance at the tenant's minor unit. digits is required: the old
 * toFixed(2) turned a KWD 0.005 variance into 0.01 (overstating the GL
 * charge) or 0.00 (dropping it entirely), and the stored variance then
 * disagreed with both the GL gate and the note gate.
 */
export function computeCashDrawerVariance(countedCash: number, expectedCash: number, digits: MoneyDigits): number {
  return roundMoney(countedCash - expectedCash, digits);
}

/** Cash drawer movement amount is the posted cash tender leg, never the gross return. */
export function buildShiftCashReturnItem(
  row: {
    id: number;
    doc_no?: string | null;
    cash_refund?: number | string | null;
    note?: string | null;
    created_at?: string | Date | null;
  },
  moneyDigits: MoneyDigits = 2,
): { id: string; kind: 'return'; kindLabel: string; amount: number; note: string; createdAt: string } | null {
  const amount = Number(row.cash_refund || 0);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return {
    id: `ret-${row.id}`,
    kind: 'return',
    kindLabel: 'مرتجع مبيعات (رد نقدي فعلي)',
    amount: roundMoney(amount, moneyDigits),
    note: ['مرتجع نقدي', row.doc_no ? `#${row.doc_no}` : '', row.note].filter(Boolean).join(' - '),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : '',
  };
}

/** Mirror shift cash total's coalesced tender rule for itemized supplier payouts. */
export function isDrawerCashTender(channel: string | null | undefined): boolean {
  return channel == null || channel === '' || channel === 'cash';
}

/**
 * INV-REST-SHIFT-CLOSE-CONTROL (I21): a variance needs a second
 * approver only when its magnitude is strictly over the cap. A
 * variance exactly at the cap is within tolerance; zero never
 * needs approval. The cap is the cashierShortageTolerance setting
 * (one minor unit when unset), read by the service — this function
 * is only the comparison, so the spec pins the boundary, not the
 * settings read.
 */
export function requiresSecondApproval(variance: number, cap: number): boolean {
  return Math.abs(variance) > cap;
}

export type ExpectedCashBreakdownRow = { key: string; label: string; amount: number };
export type ExpectedCashBreakdownInput = {
  openingCash: number;
  netDrawerMovement: number;
  cashSalesTotal: number;
  cancelledSaleCashTotal: number;
  serviceCashTotal: number;
  customerCollectionsTotal: number;
  saleReturnCashRefundTotal: number;
  supplierPaymentsTotal: number;
  expensesTotal: number;
};

/**
 * INV-REST-SHIFT-CLOSE-CONTROL (I25): the ONE expected-cash
 * breakdown. Every component of computeShiftExpectedCashFromShift
 * is a signed row here, so rows-sum-to-total is checkable and the
 * close card / Z-report render the same components the server
 * sums. Deductions carry negative amounts; the total is the sum
 * of the rounded rows, never a second rounding of unrounded parts.
 */
export function buildExpectedCashBreakdown(
  input: ExpectedCashBreakdownInput,
  digits: MoneyDigits = 2,
): { rows: ExpectedCashBreakdownRow[]; total: number } {
  const row = (key: string, label: string, amount: number): ExpectedCashBreakdownRow => ({
    key,
    label,
    amount: roundMoney(amount, digits),
  });
  const rows: ExpectedCashBreakdownRow[] = [
    row('openingCash', 'رصيد الفتح', Number(input.openingCash || 0)),
    row('netDrawerMovement', 'صافي حركات الدرج', Number(input.netDrawerMovement || 0)),
    row('cashSales', 'مبيعات نقدي', Number(input.cashSalesTotal || 0)),
    row('cancelledSaleCash', 'نقدية فواتير ملغاة', Number(input.cancelledSaleCashTotal || 0)),
    row('serviceCash', 'خدمات نقدي', Number(input.serviceCashTotal || 0)),
    row('customerCollections', 'تحصيلات عملاء نقدي', Number(input.customerCollectionsTotal || 0)),
    row('saleReturnsCash', 'مرتجعات نقدي', -Number(input.saleReturnCashRefundTotal || 0)),
    row('supplierPayments', 'دفعات موردين', -Number(input.supplierPaymentsTotal || 0)),
    row('expenses', 'مصروفات مسجلة', -Number(input.expensesTotal || 0)),
  ];
  return {
    rows,
    total: roundMoney(
      rows.reduce((sum, entry) => sum + entry.amount, 0),
      digits,
    ),
  };
}

export function sumExpectedCashRows(rows: ExpectedCashBreakdownRow[]): number {
  return rows.reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
}

/**
 * INV-REST-SHIFT-CLOSE-CONTROL (I26) + single-server-clock rule (P2):
 * validate an offline sale's client timestamp. Returns the parsed Date,
 * or null when the client sent nothing (an online sale). A supplied value
 * that is unparseable, before 2000-01-01 (garbage/epoch), more than five
 * minutes in the future (clock skew allowance), or older than
 * OFFLINE_CREATED_AT_MAX_AGE_MS — 7 days, the past bound: offline POS
 * covers short outages, and anything older is a tampered device clock or
 * a stale queue — rejects with OFFLINE_TIMESTAMP_INVALID. The value is
 * still stored exactly as sent, never clamped: a wrong device clock must
 * surface, not move the sale into another shift's window unnoticed. The
 * closed-period journal re-check remains the backstop for the rest.
 */
export { OFFLINE_CREATED_AT_MAX_AGE_MS, validateOfflineCreatedAt };

/**
 * INV-REST-SHIFT-CLOSE-CONTROL (I26) + single-server-clock rule (P2):
 * the two stamps a sale carries — the authoritative business instant
 * (created_at) and the server's receipt instant (received_at, stamped
 * from the server clock at insert time, never from the client). The
 * caller supplies the business instant: the server sync instant for
 * a POS offline sale (INV-OFFLINE-SYNC-SERVER-TIMESTAMP), the
 * validated client-claimed time for a van field sale/collection/
 * return (those paths still stamp created_at from the validated
 * client clock — a known remainder, their own package). An online
 * sale (no timestamp) carries neither stamp and falls back to the
 * column defaults.
 */
export function offlineSaleTimestamps(
  businessTimestamp: Date | null,
  receivedAt: Date = new Date(),
): { created_at?: string; received_at?: string } {
  if (!businessTimestamp) return {};
  return {
    created_at: businessTimestamp.toISOString(),
    received_at: receivedAt.toISOString(),
  };
}

export interface ShiftHandoverCandidate {
  id: number;
  doc_no?: string | null;
  branch_id?: number | null;
  terminal_code?: string | null;
  counted_cash?: number | string | null;
  close_safe_sweep_amount?: number | string | null;
}

export interface ShiftOpeningHandoverEvaluation {
  matchedPreviousShiftId: number | null;
  matchedPreviousDocNo: string | null;
  previousCountedCash: number | null;
  previousSafeSweepAmount: number | null;
  previousRetainedCash: number | null;
  openingCash: number;
  delta: number;
  hasDiscrepancy: boolean;
  stampText: string | null;
}

/**
 * Pure inter-shift drawer custody handover evaluator.
 * Matches the most recent closed/pending_review shift on the same terminal (or branch when
 * terminal_code is unset) and detects any unrecorded cash drop/removal between shifts.
 * Subtracts any close_safe_sweep_amount posted at shift close so sweeping counted cash
 * to the Safe (1111) and opening the next shift with the retained float (e.g. 0) never
 * raises a false handover discrepancy.
 */
export function evaluateShiftOpeningHandover(params: {
  openingCash: number;
  branchId: number | null;
  terminalCode: string | null;
  recentClosedShifts: ShiftHandoverCandidate[];
  digits: MoneyDigits;
}): ShiftOpeningHandoverEvaluation {
  const { openingCash, branchId, terminalCode, recentClosedShifts, digits } = params;
  const roundedOpening = roundMoney(Number(openingCash || 0), digits);
  const cleanTerminal = terminalCode ? String(terminalCode).trim() : '';

  const matched = recentClosedShifts.find((candidate) => {
    if (candidate.counted_cash == null) return false;
    const candBranch = candidate.branch_id != null ? Number(candidate.branch_id) : null;
    if (candBranch !== branchId) return false;
    if (cleanTerminal) {
      return String(candidate.terminal_code || '').trim() === cleanTerminal;
    }
    return !String(candidate.terminal_code || '').trim();
  });

  if (!matched || matched.counted_cash == null) {
    return {
      matchedPreviousShiftId: null,
      matchedPreviousDocNo: null,
      previousCountedCash: null,
      previousSafeSweepAmount: null,
      previousRetainedCash: null,
      openingCash: roundedOpening,
      delta: 0,
      hasDiscrepancy: false,
      stampText: null,
    };
  }

  const prevCounted = roundMoney(Number(matched.counted_cash || 0), digits);
  const prevSwept = roundMoney(Math.max(0, Number(matched.close_safe_sweep_amount || 0)), digits);
  const prevRetained = roundMoney(Math.max(0, prevCounted - prevSwept), digits);
  const delta = roundMoney(roundedOpening - prevRetained, digits);
  const hasDiscrepancy = delta !== 0;
  const prevDocNo = String(matched.doc_no || `SHIFT-${matched.id}`);
  const stampText = hasDiscrepancy
    ? prevSwept > 0
      ? `[تنبيه تسليم عهدة: الوردية السابقة (${prevDocNo}) أُغلقت بمعدود ${prevCounted} ورُحّل منها للخزينة ${prevSwept} (المتبقي بالدرج ${prevRetained}) بينما فُتحت هذه الوردية بـ ${roundedOpening} — الفارق ${delta > 0 ? `+${delta}` : delta}]`
      : `[تنبيه تسليم عهدة: الوردية السابقة (${prevDocNo}) أُغلقت بمعدود ${prevCounted} بينما فُتحت هذه الوردية بـ ${roundedOpening} — الفارق ${delta > 0 ? `+${delta}` : delta}]`
    : null;

  return {
    matchedPreviousShiftId: Number(matched.id),
    matchedPreviousDocNo: prevDocNo,
    previousCountedCash: prevCounted,
    previousSafeSweepAmount: prevSwept,
    previousRetainedCash: prevRetained,
    openingCash: roundedOpening,
    delta,
    hasDiscrepancy,
    stampText,
  };
}
