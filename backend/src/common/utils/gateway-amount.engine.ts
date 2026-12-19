import { currencyMoneyDigits, toMinorUnits } from '../../modules/accounting/engines/money-minor-units.engine';

/**
 * INV-CORE5-GATEWAY-MINOR-UNITS (2026-12-19): payment gateways take
 * integer minor units of the CHARGE currency. The old fixed `* 100`
 * undercharged every 3-decimal currency (KWD/OMR/BHD/JOD/TND/IQD/LYD)
 * by 10x and silently rounded amounts finer than the currency allows.
 * toMinorUnits fails closed on excess precision instead of charging a
 * different amount than the invoice shows.
 */
export function toGatewayMinorUnits(amount: number, currency: string): number {
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Gateway amount must be positive');
  return toMinorUnits(amount, currencyMoneyDigits(currency));
}
