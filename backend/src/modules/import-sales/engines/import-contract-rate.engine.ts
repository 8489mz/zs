/**
 * No invented contract rate (Core Pack 1 axis 6): a foreign-currency
 * proforma must carry an explicit positive contract exchange rate.
 * Returns the Arabic rejection message, or null when the rate is
 * acceptable. EGP needs no rate (PO conversion uses 1). A rate that
 * is present but non-positive or non-finite is rejected for every
 * currency, so a rate can be corrected but never cleared to zero.
 */
import { BadRequestException } from '@nestjs/common';

export function assertContractExchangeRate(
  currency: string | null | undefined,
  rate: number | string | null | undefined,
): void {
  const error = contractExchangeRateError(currency, rate);
  if (error) throw new BadRequestException(error);
}

export function contractExchangeRateError(
  currency: string | null | undefined,
  rate: number | string | null | undefined,
): string | null {
  const code = String(currency || 'USD').toUpperCase();
  if (rate !== undefined && rate !== null && (!Number.isFinite(Number(rate)) || Number(rate) <= 0)) {
    return 'سعر صرف التعاقد يجب أن يكون رقمًا موجبًا صريحًا. [IMPORT_EXCHANGE_RATE_REQUIRED]';
  }
  if (code !== 'EGP' && !(Number(rate) > 0)) {
    return `سعر صرف التعاقد مطلوب لفاتورة مبدئية بعملة ${code}؛ اكتب سعر الصرف المتفق عليه في العقد، فلن يُحفظ بسعر افتراضي. [IMPORT_EXCHANGE_RATE_REQUIRED]`;
  }
  return null;
}
