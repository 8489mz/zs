/* R5-A (INV-REST-TOTALS-TRUTH-2) + INV-POS-LINE-DISCOUNT: the ONE pure
 * POS cart totals computation. It used to live inline in
 * usePosWorkspaceDerived, untestable without rendering the hook; the
 * hook now calls this helper and the spec pins the money math here.
 *
 * ORDER OF OPERATIONS (the backend's, sales-write.service.ts):
 * gross cart total -> minus the per-line discounts -> net subtotal ->
 * minus the header discount (manual + loyalty) -> service charge ->
 * tax -> total. The returned subTotal stays the GROSS cart total (the
 * figure the cashier reads as "المجموع الفرعي" and the checkout
 * percent input divides by); the line discounts appear as their own
 * lineDiscountTotal row, so the visible rows still sum to the total.
 * The loyalty cap and the discount-threshold base use the NET
 * subtotal — the backend caps loyalty at subtotal x maxPct where its
 * subtotal is already net of line discounts, and the discount gate
 * divides by the same net subtotal. With no line discounts the net
 * and gross subtotals are identical, so every existing total is
 * unchanged. */

import { currencyMoneyDigits, roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { calcCartLineDiscount, calcCartLineTotal, clampDiscountPercent } from '@/features/pos/lib/pos-modifier-totals';
import type { PosItem } from '@/features/pos/types/pos.types';

export interface PosCartTotalsSettings {
  loyaltyPointRedeemValue?: number | string;
  loyaltyMaxDiscountPercentage?: number | string;
  restaurantServiceChargeEnabled?: boolean;
  restaurantServiceChargePercent?: number | string;
  taxRate?: number | string;
  taxMode?: string;
  cashDiscountPercent?: number | string;
  cash_discount_percent?: number | string;
}

export interface PosCartTotalsInput {
  cart: PosItem[];
  discount: number;
  loyaltyPointsRedeemed?: number;
  deliveryFee: number;
  tipAmount?: number;
  settings?: PosCartTotalsSettings | null;
  orderType: string;
  paymentType?: string;
  paymentChannel?: string;
  cardAmount?: number;
  transferAmount?: number;
  /** Book digits; defaults to the global system currency's digits. */
  bookDigits?: MoneyDigits;
}

export interface PosCartTotals {
  /** Gross cart total (qty x (price + modifiers)), before any discount. */
  subTotal: number;
  /** Sum of the per-line discounts, at book digits. */
  lineDiscountTotal: number;
  /** Gross minus line discounts — the backend's stored subtotal. */
  netSubTotal: number;
  discountValue: number;
  manualDiscount: number;
  loyaltyDiscount: number;
  systemCashDiscountAmount?: number;
  systemCashDiscountPercent?: number;
  serviceCharge: number;
  serviceChargePercent: number;
  deliveryFee: number;
  tipAmount: number;
  taxRate: number;
  pricesIncludeTax: boolean;
  taxAmount: number;
  total: number;
}

export function computePosCartTotals(input: PosCartTotalsInput): PosCartTotals {  const digits = input.bookDigits ?? currencyMoneyDigits(getGlobalSystemCurrency());
  const grossSubTotal = input.cart.reduce((sum, item) => sum + calcCartLineTotal(item), 0);
  const lineDiscountTotal = roundMoneyValue(
    input.cart.reduce((sum, item) => sum + calcCartLineDiscount(item), 0),
    digits,
  );
  const netSubTotal = Math.max(0, roundMoneyValue(grossSubTotal - lineDiscountTotal, digits));
  const manualDiscount = Math.max(0, Number(input.discount || 0));
  const pointRedeemValue = Number(input.settings?.loyaltyPointRedeemValue ?? 0.1);
  /* R5-A (INV-REST-TOTALS-TRUTH-2, R-I53/R-I10): the loyalty discount
   * used to be uncapped here while the backend caps it at
   * subtotal * maxDiscountPercentage/100 (default 100) and the
   * redeem-all button capped at 50 by default — three different
   * totals for one sale. The backend default (100) is the authority:
   * it is the only one that already posts. The cap divides the NET
   * subtotal, matching the backend exactly. */
  const maxDiscountPercentage = Number(input.settings?.loyaltyMaxDiscountPercentage ?? 100);
  const loyaltyDiscountCap = roundMoneyValue((netSubTotal * maxDiscountPercentage) / 100, digits);
  const loyaltyDiscount = Math.min(
    Math.max(0, roundMoneyValue(Number(input.loyaltyPointsRedeemed || 0) * pointRedeemValue, digits)),
    loyaltyDiscountCap,
  );
  const discountValue = manualDiscount + loyaltyDiscount;
  const deliveryFee = Math.max(0, Number(input.deliveryFee || 0));
  const tipAmount = Math.max(0, Number(input.tipAmount || 0));

  // Restaurant Dine-in Service Charge
  const isServiceChargeActive = Boolean(
    input.settings?.restaurantServiceChargeEnabled && input.orderType === 'dine_in',
  );
  const serviceChargePercent = isServiceChargeActive
    ? Math.max(0, Number(input.settings?.restaurantServiceChargePercent ?? 0))
    : 0;
  const discounted = Math.max(0, netSubTotal - discountValue);
  const serviceCharge = serviceChargePercent > 0
    ? roundMoneyValue((discounted * serviceChargePercent) / 100, digits)
    : 0;

  // Automatic tenant cash discount (immediate cash only, non-delivery, no non-cash legs)
  const rawCashPct = Number(input.settings?.cashDiscountPercent ?? input.settings?.cash_discount_percent ?? 0);
  const systemCashDiscountPercent = Number.isFinite(rawCashPct) && rawCashPct > 0 && rawCashPct < 100 ? rawCashPct : 0;
  const isImmediateCash =
    input.paymentType === 'cash' &&
    String(input.orderType || '').trim() !== 'delivery' &&
    Number(input.cardAmount || 0) <= 0.0001 &&
    Number(input.transferAmount || 0) <= 0.0001 &&
    (!input.paymentChannel || input.paymentChannel === 'cash');
  let systemCashDiscountAmount = 0;
  if (isImmediateCash && systemCashDiscountPercent > 0 && discounted > 0) {
    const computedCashDisc = roundMoneyValue(discounted * (systemCashDiscountPercent / 100), digits);
    if (computedCashDisc > 0 && computedCashDisc < discounted) {
      systemCashDiscountAmount = computedCashDisc;
    }
  }
  const discountedAfterCash = Math.max(0, roundMoneyValue(discounted - systemCashDiscountAmount, digits));

  const baseBeforeTax = roundMoneyValue(discountedAfterCash + serviceCharge, digits);
  const taxRate = Number(input.settings?.taxRate || 0);
  const pricesIncludeTax = String(input.settings?.taxMode || 'exclusive') === 'inclusive';
  let taxAmount = 0;
  let total = 0;
  if (taxRate > 0) {
    if (pricesIncludeTax) {
      total = roundMoneyValue(baseBeforeTax + deliveryFee + tipAmount, digits);
      taxAmount = roundMoneyValue(baseBeforeTax - (baseBeforeTax / (1 + taxRate / 100)), digits);
    } else {
      taxAmount = roundMoneyValue(baseBeforeTax * (taxRate / 100), digits);
      total = roundMoneyValue(baseBeforeTax + taxAmount + deliveryFee + tipAmount, digits);
    }
  } else {
    total = roundMoneyValue(baseBeforeTax + deliveryFee + tipAmount, digits);
  }
  return {
    subTotal: roundMoneyValue(grossSubTotal, digits),
    lineDiscountTotal,
    netSubTotal,
    discountValue: roundMoneyValue(discountValue, digits),
    manualDiscount: roundMoneyValue(manualDiscount, digits),
    loyaltyDiscount: roundMoneyValue(loyaltyDiscount, digits),
    systemCashDiscountAmount,
    systemCashDiscountPercent: systemCashDiscountAmount > 0 ? systemCashDiscountPercent : 0,
    serviceCharge,
    serviceChargePercent,
    deliveryFee: roundMoneyValue(deliveryFee, digits),
    tipAmount,
    taxRate,
    pricesIncludeTax,
    taxAmount,
    total,
  };
}

/* F1b (van trial problem 20): the invoice "%" input is a percent of
 * the NET subtotal (gross minus line discounts), never of the gross.
 * Trial pin: gross 100.00 with a 4.00 line discount nets to 96.00, so
 * 4% is 3.84 — the old gross base gave 4.00. The backend takes a flat
 * amount (allocateInvoiceDiscount distributes an amount); this helper
 * produces that amount, rounded at book digits. */
export function calcInvoiceDiscountAmountFromPercent(percent: unknown, netSubTotal: number, digits: MoneyDigits): number {
  const base = Math.max(0, Number(netSubTotal || 0));
  return roundMoneyValue((clampDiscountPercent(percent) / 100) * base, digits);
}

/** The stored invoice discount expressed as a percent of the net
 * subtotal (0 when there is no discount or no net base) — the value
 * the "%" input displays. Unrounded; callers format it. */
export function calcInvoiceDiscountPercent(discount: number, netSubTotal: number): number {
  const base = Number(netSubTotal || 0);
  const amount = Number(discount || 0);
  if (base <= 0 || amount <= 0) return 0;
  return (amount / base) * 100;
}

/* F14 (van trial, F1b loyalty item): the checkout "redeem all"
 * button capped the points from the GROSS subtotal while the backend
 * caps the loyalty discount at the NET subtotal (gross minus line
 * discounts) — compute-totals-and-gates caps at subtotal x maxPct
 * where its subtotal is already net of line discounts, and the
 * totals engine above caps the money the same way. The money clamp
 * in the totals bounded the discount, but the backend deducts the
 * FULL redeemed points count, so the gross base silently burned
 * points the customer never got value for (250 points for 25.00 of
 * value on a 220.00 net base capped at 22.00). The money cap is
 * rounded at book digits first, exactly like the backend and the
 * totals engine, then divided by the point value and floored — a
 * point is only redeemed when its full value fits under the cap.
 * The division carries a +1e-9 hair guard: in binary float
 * 4.80 / 0.10 reads 47.99999999999999, and a bare floor would burn
 * a point the cap actually allows (47 instead of 48). Genuine
 * quotients sit at most 5 decimal places out (book digits plus a
 * 2dp point value), so a quotient that is truly below an integer is
 * at least 1e-5 away from it and the hair guard cannot lift it. */
export function calcMaxLoyaltyPointsToRedeem(
  loyaltyPoints: number,
  pointValue: number,
  netSubTotal: number,
  maxDiscountPercentage: number,
  digits: MoneyDigits = 2,
): number {
  const balance = Math.max(0, Math.floor(Number(loyaltyPoints || 0)));
  const value = Number(pointValue || 0);
  if (balance <= 0 || value <= 0) return 0;
  const base = Math.max(0, Number(netSubTotal || 0));
  if (base <= 0) return 0;
  const maxAllowedDiscount = roundMoneyValue((base * Number(maxDiscountPercentage || 0)) / 100, digits);
  return Math.min(balance, Math.floor(maxAllowedDiscount / value + 1e-9));
}

export interface RoundDownFractionResult {
  fraction: number;
  extraDiscount: number;
  nextDiscount: number;
  targetTotal: number;
}

/**
 * Computes the invoice manual-discount increment needed to drop the fractional
 * part of `totals.total` down to `Math.floor(totals.total)` while keeping
 * double-entry discount accounting intact (handles zero-tax, tax-inclusive,
 * and tax-exclusive / service-charge bills).
 */
export function calcRoundDownFractionDiscount(
  totals: Pick<
    PosCartTotals,
    'total' | 'netSubTotal' | 'manualDiscount' | 'loyaltyDiscount' | 'serviceChargePercent' | 'taxRate' | 'pricesIncludeTax' | 'deliveryFee' | 'tipAmount'
  >,
  digits: MoneyDigits = 2,
): RoundDownFractionResult | null {
  const currentTotal = roundMoneyValue(Number(totals.total || 0), digits);
  const targetTotal = Math.floor(currentTotal + 1e-9);
  const fraction = roundMoneyValue(currentTotal - targetTotal, digits);
  if (currentTotal < 1 || fraction <= 0) return null;

  const netSubTotal = Math.max(0, Number(totals.netSubTotal ?? totals.total ?? 0));
  const currentManual = Math.max(0, Number(totals.manualDiscount || 0));
  const loyaltyDiscount = Math.max(0, Number(totals.loyaltyDiscount || 0));
  const maxManualDiscount = Math.max(0, roundMoneyValue(netSubTotal - loyaltyDiscount, digits));
  const remainingRoom = roundMoneyValue(maxManualDiscount - currentManual, digits);
  if (remainingRoom <= 0) return null;

  const servicePct = Math.max(0, Number(totals.serviceChargePercent || 0));
  const taxRate = Math.max(0, Number(totals.taxRate || 0));
  const isExclusiveTax = taxRate > 0 && !totals.pricesIncludeTax;
  const deliveryFee = Math.max(0, Number(totals.deliveryFee || 0));
  const tipAmount = Math.max(0, Number(totals.tipAmount || 0));

  const simulateTotal = (manualDiscountCandidate: number) => {
    const discounted = Math.max(0, netSubTotal - (manualDiscountCandidate + loyaltyDiscount));
    const serviceCharge = servicePct > 0 ? roundMoneyValue((discounted * servicePct) / 100, digits) : 0;
    const baseBeforeTax = roundMoneyValue(discounted + serviceCharge, digits);
    const taxAmount = isExclusiveTax ? roundMoneyValue(baseBeforeTax * (taxRate / 100), digits) : 0;
    return roundMoneyValue(baseBeforeTax + taxAmount + deliveryFee + tipAmount, digits);
  };

  const multiplier = (1 + servicePct / 100) * (isExclusiveTax ? (1 + taxRate / 100) : 1);
  const step = Math.pow(10, -digits);
  const estExtra = Math.min(remainingRoom, Math.max(step, roundMoneyValue(fraction / multiplier, digits)));

  const candidates = [
    estExtra,
    roundMoneyValue(Math.max(step, estExtra - step), digits),
    roundMoneyValue(Math.min(remainingRoom, estExtra + step), digits),
  ];

  let bestExtra = 0;
  let bestDelta = Infinity;
  let bestSimulated = currentTotal;
  for (const extra of candidates) {
    if (extra <= 0 || extra > remainingRoom) continue;
    const nextManual = roundMoneyValue(currentManual + extra, digits);
    const sim = simulateTotal(nextManual);
    const delta = Math.abs(sim - targetTotal);
    if (delta < bestDelta - 1e-9) {
      bestDelta = delta;
      bestExtra = extra;
      bestSimulated = sim;
    }
  }

  if (bestExtra <= 0 || bestSimulated >= currentTotal) return null;
  const nextDiscount = roundMoneyValue(currentManual + bestExtra, digits);
  return {
    fraction: roundMoneyValue(currentTotal - bestSimulated, digits),
    extraDiscount: bestExtra,
    nextDiscount,
    targetTotal: bestSimulated,
  };
}
