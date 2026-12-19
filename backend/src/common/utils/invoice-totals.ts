import { type MoneyDigits, roundMoney } from '../../modules/accounting/engines/money-minor-units.engine';
import { exclusiveTax, stripInclusiveTax } from './tax-engine';

/**
 * INV-CORE5-INVOICE-TOTALS-DIGITS (2026-12-19): totals round at the
 * tenant's book digits, never a fixed 3dp. The old fixed 3dp rounding
 * produced sub-cent tax/total for 2dp tenants that every caller then
 * had to re-round (and any caller that forgot posted finer than book
 * precision), while a 3dp tenant needs the mill digit preserved.
 * digits defaults to 3 only for legacy callers that have not threaded
 * tenant digits yet; money paths pass it explicitly.
 */
export function computeInvoiceTotals(
  subtotal: number,
  discount: number,
  taxRate: number,
  pricesIncludeTax: boolean,
  deliveryFee: number = 0,
  serviceCharge: number = 0,
  tipAmount: number = 0,
  digits: MoneyDigits = 3,
): { taxAmount: number; total: number } {
  const safeSubtotal = roundMoney(Number(subtotal || 0), digits);
  const safeDiscount = roundMoney(Math.max(0, discount), digits);
  const safeDeliveryFee = roundMoney(Math.max(0, deliveryFee), digits);
  const safeServiceCharge = roundMoney(Math.max(0, serviceCharge), digits);
  const safeTipAmount = roundMoney(Math.max(0, tipAmount), digits);
  const netFood = Math.max(0, roundMoney(safeSubtotal - safeDiscount, digits));
  const taxableBase = roundMoney(netFood + safeServiceCharge, digits);
  const rate = Math.max(0, Number(taxRate || 0));

  if (pricesIncludeTax) {
    const total = roundMoney(taxableBase + safeDeliveryFee + safeTipAmount, digits);
    const { tax } = stripInclusiveTax(taxableBase, rate, digits);
    return { taxAmount: tax, total };
  }

  const taxAmount = exclusiveTax(taxableBase, rate, digits);
  return { taxAmount, total: roundMoney(taxableBase + taxAmount + safeDeliveryFee + safeTipAmount, digits) };
}
