import { currencyMoneyDigits, roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import { getGlobalSystemCurrency } from '@/lib/currencies';

/**
 * FE4 canonical money rounding for the van / field-reps UI.
 *
 * INV-FE4-VAN-MONEY-ROUNDING (proposed): every computed money value in the
 * delivery-reps / maintenance / trade-in UI that used to be rounded inline
 * with `Number((...).toFixed(2))` routes through this one function instead.
 * The function is deliberately a pure re-spelling of the inline sites it
 * replaces: `Number(value.toFixed(2))` with NO input coercion, so routing a
 * site through it changes NO value (NaN stays NaN, exactly as before).
 *
 * Deliberately NOT the backend `roundMoney` semantics: the backend rounds
 * with `Math.round(amount * 10 ** digits)` (half-up on the scaled float),
 * while `toFixed(2)` rounds on the decimal representation — the two differ
 * on float-boundary values (e.g. 1.005 -> 1.00 here, 1.01 there).
 * Aligning the frontend rounding with the backend is a cross-FE policy
 * decision for a later package (the POS-local `roundMoney` in
 * `features/pos/lib/pos.domain.ts` has these same toFixed(2) semantics);
 * this package only removes the duplication, it does not change any value.
 *
 * Currency: all call sites are EGP-denominated van amounts (2dp). A caller
 * on a 3dp tenant currency must NOT use this helper — that is a follow-up,
 * not a silent 2dp cut.
 */
export function roundMoney(value: number): number {
  return Number(value.toFixed(2));
}

/** Tax on a final net amount, mirroring the server total the customer
 * pays or owes: exclusive adds tax on top, inclusive keeps the total
 * and reports the tax inside it (INV-VAN-TAX-CASH-PAID-TOTAL). */
export function applyVanTax(
  net: number,
  taxRate?: number,
  taxMode?: 'inclusive' | 'exclusive' | string,
): { taxAmount: number; total: number } {
  const rate = Number(taxRate || 0);
  const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 0;
  const safeNet = Math.max(0, roundMoney(Number(net || 0)));
  if (safeRate === 0) return { taxAmount: 0, total: safeNet };
  if (String(taxMode || 'exclusive') === 'inclusive') {
    return { taxAmount: roundMoney(safeNet - safeNet / (1 + safeRate / 100)), total: safeNet };
  }
  const taxAmount = roundMoney(safeNet * (safeRate / 100));
  return { taxAmount, total: roundMoney(safeNet + taxAmount) };
}

export type VanOfflinePaymentMethod = 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash';

export interface VanSaleTotalsItemInput {
  qty: number;
  unitPrice?: number;
  originalPrice?: number;
  lineDiscount?: number;
  isBonus?: boolean;
}

export interface VanSaleTotalsInput {
  items: VanSaleTotalsItemInput[];
  paymentMethod: VanOfflinePaymentMethod;
  paidAmount?: number;
  cashDiscountAmount?: number;
  systemCashDiscountPercent?: number;
  taxRate?: number;
  taxMode?: 'inclusive' | 'exclusive' | string;
  bookDigits?: MoneyDigits;
}

export interface VanSaleTotalsResult {
  subtotal: number;
  lineDiscountTotal: number;
  invoiceDiscount: number;
  systemCashDiscountAmount: number;
  discount: number;
  netBeforeTax: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  paidAmount: number;
  cashPaid: number;
  creditAmount: number;
}

/**
 * Canonical Van field-sale totals computation (offline & online parity).
 *
 * Mirrors `execute-field-sale-internal.ts` at the tenant's book digits
 * (`currencyMoneyDigits`):
 * - Bonus items (`isBonus` or `unitPrice === 0`) are charged 0.
 * - Per-line `lineDiscount` is a TOTAL amount on the line, clamped to line gross.
 * - Invoice-level `cashDiscountAmount` applies across all payment methods when `< linesNetTotal`.
 * - System `systemCashDiscountPercent` applies on immediate full `cash` sales only.
 * - Tenant tax mirrors the server: exclusive `taxRate` applies on top of
 *   `netBeforeTax`; inclusive strips the tax from the shelf price and the
 *   total is unchanged (INV-VAN-TAX-CASH-PAID-TOTAL).
 * - Cash/card/wallet settle `total` (`cashPaid = total` for cash only; 0 for bank/wallet);
 *   credit settles 0 (`creditAmount = total`); split clamps `paidAmount` to `[0, total]`.
 */
export function computeVanSaleTotals(input: VanSaleTotalsInput): VanSaleTotalsResult {
  const digits = input.bookDigits ?? currencyMoneyDigits(getGlobalSystemCurrency());
  const toBook = (v: number): number => roundMoneyValue(v, digits);

  let subtotal = 0;
  let lineDiscountTotal = 0;
  let linesNetTotal = 0;

  for (const item of input.items || []) {
    const qty = Number(item.qty || 0);
    if (!(qty > 0)) continue;
    const isBonus =
      Boolean(item.isBonus) ||
      (item.unitPrice !== undefined && item.unitPrice !== null && Number(item.unitPrice) === 0);
    if (isBonus) continue;

    const unitPrice = toBook(Math.max(0, Number(item.unitPrice || 0)));
    const origPrice =
      item.originalPrice != null && Number(item.originalPrice) > unitPrice
        ? toBook(Number(item.originalPrice))
        : unitPrice;
    const lineGross = toBook(origPrice * qty);
    const lineChargedGross = toBook(unitPrice * qty);
    const rawLineDisc = Math.max(0, toBook(Number(item.lineDiscount || 0)));
    const lineDisc = Math.min(rawLineDisc, lineChargedGross);
    const lineNet = Math.max(0, toBook(lineChargedGross - lineDisc));

    subtotal = toBook(subtotal + lineGross);
    lineDiscountTotal = toBook(lineDiscountTotal + lineDisc);
    linesNetTotal = toBook(linesNetTotal + lineNet);
  }

  if (subtotal < linesNetTotal) subtotal = linesNetTotal;

  const rawInvoiceDisc = Math.max(0, toBook(Number(input.cashDiscountAmount || 0)));
  const invoiceDiscount = rawInvoiceDisc > 0 && rawInvoiceDisc < linesNetTotal ? rawInvoiceDisc : 0;
  const afterInvoiceDiscount = toBook(linesNetTotal - invoiceDiscount);

  const rawCashPct = Number(input.systemCashDiscountPercent || 0);
  let systemCashDiscountAmount = 0;
  if (
    input.paymentMethod === 'cash' &&
    Number.isFinite(rawCashPct) &&
    rawCashPct > 0 &&
    rawCashPct < 100 &&
    afterInvoiceDiscount > 0
  ) {
    const computed = toBook(afterInvoiceDiscount * (rawCashPct / 100));
    if (computed > 0 && computed < afterInvoiceDiscount) {
      systemCashDiscountAmount = computed;
    }
  }
  const netBeforeTax = toBook(afterInvoiceDiscount - systemCashDiscountAmount);
  const discount = toBook(Math.max(0, subtotal - netBeforeTax));

  const rawTaxRate = Number(input.taxRate || 0);
  const taxRate = Number.isFinite(rawTaxRate) && rawTaxRate > 0 ? rawTaxRate : 0;
  const pricesIncludeTax = String(input.taxMode || 'exclusive') === 'inclusive';
  const taxAmount =
    taxRate > 0
      ? pricesIncludeTax
        ? toBook(netBeforeTax - netBeforeTax / (1 + taxRate / 100))
        : toBook(netBeforeTax * (taxRate / 100))
      : 0;
  const total = pricesIncludeTax ? netBeforeTax : toBook(netBeforeTax + taxAmount);

  let paidAmount = 0;
  let cashPaid = 0;
  let creditAmount = 0;

  if (input.paymentMethod === 'cash') {
    paidAmount = total;
    cashPaid = total;
    creditAmount = 0;
  } else if (input.paymentMethod === 'credit') {
    paidAmount = 0;
    cashPaid = 0;
    creditAmount = total;
  } else if (
    input.paymentMethod === 'card' ||
    input.paymentMethod === 'instapay' ||
    input.paymentMethod === 'vodafone_cash'
  ) {
    paidAmount = total;
    cashPaid = 0;
    creditAmount = 0;
  } else if (input.paymentMethod === 'split') {
    const rawPaid = Math.max(0, Number(input.paidAmount || 0));
    paidAmount = Math.min(total, toBook(rawPaid));
    cashPaid = paidAmount;
    creditAmount = Math.max(0, toBook(total - paidAmount));
  }

  return {
    subtotal,
    lineDiscountTotal,
    invoiceDiscount,
    systemCashDiscountAmount,
    discount,
    netBeforeTax,
    taxRate,
    taxAmount,
    total,
    paidAmount,
    cashPaid,
    creditAmount,
  };
}

/**
 * Builds a strict `ExecuteSaleDto`-whitelisted sync payload for
 * `POST /api/driver-portal/van-sales/sales` (`forbidNonWhitelisted: true`).
 *
 * Maps legacy offline keys (`gpsLat`/`gpsLng` -> `deliveryGpsLat`/`deliveryGpsLng`,
 * `cartonsCount` -> `packagingBreakdown`) and strips display-only keys
 * (`docNo`, `total`, `items[].productName`) so replayed offline sales match
 * online `executeSale` payloads and never fail DTO validation (400).
 */
export function buildVanExecuteSaleSyncPayload(raw: Record<string, unknown>): Record<string, unknown> {
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems.map((entry) => {
    const it = (entry || {}) as Record<string, unknown>;
    const cleanItem: Record<string, unknown> = {
      productId: Number(it.productId),
      qty: Number(it.qty),
    };
    if (it.unitId != null && Number(it.unitId) >= 1) cleanItem.unitId = Number(it.unitId);
    if (it.unitPrice != null) cleanItem.unitPrice = Number(it.unitPrice);
    if (typeof it.unitName === 'string' && it.unitName) cleanItem.unitName = it.unitName;
    if (it.unitMultiplier != null) cleanItem.unitMultiplier = Number(it.unitMultiplier);
    if (typeof it.isBonus === 'boolean') cleanItem.isBonus = it.isBonus;
    if (typeof it.bonusReason === 'string' && it.bonusReason) cleanItem.bonusReason = it.bonusReason;
    if (it.originalPrice != null) cleanItem.originalPrice = Number(it.originalPrice);
    if (it.lineDiscount != null && Number(it.lineDiscount) > 0) cleanItem.lineDiscount = Number(it.lineDiscount);
    return cleanItem;
  });

  const payload: Record<string, unknown> = {
    tripId: Number(raw.tripId),
    items,
  };
  if (raw.paymentMethod != null) payload.paymentMethod = raw.paymentMethod;
  if (raw.customerId != null && Number(raw.customerId) >= 1) payload.customerId = Number(raw.customerId);
  if (typeof raw.customerName === 'string' && raw.customerName) payload.customerName = raw.customerName;
  if (typeof raw.customerPhone === 'string' && raw.customerPhone) payload.customerPhone = raw.customerPhone;
  if (raw.paidAmount != null && Number.isFinite(Number(raw.paidAmount))) payload.paidAmount = Number(raw.paidAmount);
  if (typeof raw.notes === 'string' && raw.notes !== '') payload.notes = raw.notes;

  const lat = raw.deliveryGpsLat ?? raw.gpsLat;
  const lng = raw.deliveryGpsLng ?? raw.gpsLng;
  if (lat != null && Number.isFinite(Number(lat))) payload.deliveryGpsLat = Number(lat);
  if (lng != null && Number.isFinite(Number(lng))) payload.deliveryGpsLng = Number(lng);
  if (
    raw.gpsMissingReason === 'timeout' ||
    raw.gpsMissingReason === 'denied' ||
    raw.gpsMissingReason === 'unavailable'
  ) {
    payload.gpsMissingReason = raw.gpsMissingReason;
  }
  if (typeof raw.deliveryProofPhoto === 'string' && raw.deliveryProofPhoto) {
    payload.deliveryProofPhoto = raw.deliveryProofPhoto;
  }

  if (raw.packagingBreakdown && typeof raw.packagingBreakdown === 'object') {
    const pb = raw.packagingBreakdown as Record<string, unknown>;
    const cleanPb: Record<string, number> = {};
    if (pb.cartonsCount != null && Number.isFinite(Number(pb.cartonsCount))) {
      cleanPb.cartonsCount = Number(pb.cartonsCount);
    }
    if (pb.piecesCount != null && Number.isFinite(Number(pb.piecesCount))) {
      cleanPb.piecesCount = Number(pb.piecesCount);
    }
    if (pb.itemsCount != null && Number.isFinite(Number(pb.itemsCount))) {
      cleanPb.itemsCount = Number(pb.itemsCount);
    }
    if (Object.keys(cleanPb).length > 0) payload.packagingBreakdown = cleanPb;
  } else if (raw.cartonsCount != null && Number(raw.cartonsCount) > 0) {
    payload.packagingBreakdown = { cartonsCount: Number(raw.cartonsCount) };
  }

  if (typeof raw.clientTxId === 'string' && raw.clientTxId) payload.clientTxId = raw.clientTxId;
  if (raw.cashDiscountAmount != null && Number(raw.cashDiscountAmount) > 0) {
    payload.cashDiscountAmount = Number(raw.cashDiscountAmount);
  }
  if (raw.subtotal != null && Number.isFinite(Number(raw.subtotal))) payload.subtotal = Number(raw.subtotal);
  if (raw.discount != null && Number.isFinite(Number(raw.discount))) payload.discount = Number(raw.discount);
  if (typeof raw.transferReference === 'string' && raw.transferReference) {
    payload.transferReference = raw.transferReference;
  }
  if (typeof raw.transferReceiptUrl === 'string' && raw.transferReceiptUrl) {
    payload.transferReceiptUrl = raw.transferReceiptUrl;
  }
  if (typeof raw.recipientName === 'string' && raw.recipientName) payload.recipientName = raw.recipientName;
  if (typeof raw.recipientPhone === 'string' && raw.recipientPhone) payload.recipientPhone = raw.recipientPhone;
  if (typeof raw.recipientRole === 'string' && raw.recipientRole) payload.recipientRole = raw.recipientRole;
  if (typeof raw.recipientSignature === 'string' && raw.recipientSignature) {
    payload.recipientSignature = raw.recipientSignature;
  }
  if (typeof raw.priceProof === 'string' && raw.priceProof) payload.priceProof = raw.priceProof;
  if (typeof raw.offlineCreatedAt === 'string' && raw.offlineCreatedAt) {
    payload.offlineCreatedAt = raw.offlineCreatedAt;
  }
  if (typeof raw.visitStartedAt === 'string' && raw.visitStartedAt) {
    payload.visitStartedAt = raw.visitStartedAt;
  }

  return payload;
}

/**
 * Customer-card debt badge (owner 2026-12-24): no «المديونية» label — the
 * sign and colour say it. Owing is red with a minus (-350), settled is
 * green with no minus (0), in-credit stays blue with a plus (+50) so it
 * never reads as settled. Callers render it nowrap so the currency never
 * wraps to a second line. INV-VAN-CUSTOMER-DEBT-BADGE-SIGN
 */
export type VanDebtBadgeTone = 'owing' | 'settled' | 'credit';
export function vanDebtBadge(balance: number, digits = 0): { text: string; tone: VanDebtBadgeTone } {
  const raw = Number(balance);
  const safeDigits = Number.isInteger(digits) && digits >= 0 && digits <= 4 ? digits : 0;
  if (!Number.isFinite(raw)) return { text: (0).toFixed(safeDigits), tone: 'settled' };
  // Tone follows the ROUNDED display value: 0.4 at 0 digits reads
  // "0", so it is settled green — never a red "-0" / blue "+0".
  const rounded = Number(raw.toFixed(safeDigits));
  if (rounded > 0) return { text: `-${rounded.toFixed(safeDigits)}`, tone: 'owing' };
  if (rounded < 0) return { text: `+${Math.abs(rounded).toFixed(safeDigits)}`, tone: 'credit' };
  return { text: (0).toFixed(safeDigits), tone: 'settled' };
}
export const VAN_DEBT_BADGE_COLORS: Record<VanDebtBadgeTone, string> = {
  owing: '#b91c1c',
  settled: '#15803d',
  credit: '#0284c7',
};
