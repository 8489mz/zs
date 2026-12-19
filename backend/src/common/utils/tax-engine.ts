import { type MoneyDigits, roundMoney } from '../../modules/accounting/engines/money-minor-units.engine';

/**
 * INV-CORE5-TAX-STRIP-SINGLE-AUTHORITY (2026-12-19): one VAT strip for
 * every inclusive-price path. tax = gross - base, always: the base is
 * rounded once at book digits and the tax is the exact remainder, so
 * base + tax == gross to the minor unit on POS, van, table QR, GRN,
 * purchase lines and ETA/ZATCA documents. The old per-site formulas
 * rounded base and tax independently and could drift one minor unit
 * from the gross the customer actually paid.
 */
export function stripInclusiveTax(
  gross: number,
  taxRatePercent: number,
  digits: MoneyDigits,
): { base: number; tax: number } {
  const rate = Math.max(0, Number(taxRatePercent || 0));
  const roundedGross = roundMoney(Number(gross || 0), digits);
  if (rate === 0) return { base: roundedGross, tax: 0 };
  const base = roundMoney(roundedGross / (1 + rate / 100), digits);
  return { base, tax: roundMoney(roundedGross - base, digits) };
}

/** Exclusive-price tax: rounded once at book digits. */
export function exclusiveTax(base: number, taxRatePercent: number, digits: MoneyDigits): number {
  const rate = Math.max(0, Number(taxRatePercent || 0));
  return roundMoney(Math.max(0, Number(base || 0)) * (rate / 100), digits);
}
