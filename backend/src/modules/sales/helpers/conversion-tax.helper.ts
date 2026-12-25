import type { Kysely } from 'kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { computeInvoiceTotals } from '../../../common/utils/invoice-totals';
import { tenantBaseCurrency } from '../../../common/utils/tenant-base-currency.util';
import { currencyMoneyDigits, type MoneyDigits } from '../../../common/utils/money-minor-units.engine';

export interface ConversionTax {
  taxRate: number;
  pricesIncludeTax: false;
  /** Total the sale writer must reproduce; also the cash leg. */
  total: number;
}

/**
 * INV-CONVERSION-TAX-CARRIED: a document stores a tax AMOUNT while a sale
 * takes a RATE. Zero tax converts as exempt; a tax that equals the tenant
 * rate on the base (within one minor unit) converts at that rate; anything
 * else is refused before createSale.
 */
export function resolveConversionTax(
  base: number,
  storedTax: number,
  configuredRate: unknown,
  digits: MoneyDigits,
): ConversionTax {
  const tax = Number(storedTax || 0);
  const configured = Number(configuredRate);
  const rate = tax > 0 && Number.isFinite(configured) && configured > 0 ? configured : 0;
  const computed = computeInvoiceTotals(base, 0, rate, false, 0, 0, 0, digits);
  if (tax > 0 && (rate === 0 || Math.abs(computed.taxAmount - tax) > Math.pow(10, -digits) + 1e-9)) {
    throw new AppError(
      `ضريبة المستند (${tax}) لا تطابق نسبة ضريبة المنشأة على الوعاء (${base}). عدّل المستند قبل تحويله.`,
      'CONVERSION_TAX_MISMATCH',
      400,
    );
  }
  return { taxRate: rate, pricesIncludeTax: false, total: computed.total };
}

export async function loadConversionTax(
  db: Kysely<Database>,
  tenantId: string,
  money: { subtotal: number; discountAmount: unknown; taxAmount: unknown },
): Promise<ConversionTax> {
  const rows = await db
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', tenantId)
    .where('key', 'in', ['taxRate', 'tax_rate'])
    .execute();
  const settings = new Map<string, unknown>();
  for (const row of rows as Array<{ key: string; value: unknown }>) {
    try {
      settings.set(row.key, JSON.parse(String(row.value)));
    } catch {
      settings.set(row.key, row.value);
    }
  }
  const digits = currencyMoneyDigits(await tenantBaseCurrency(db, tenantId));
  return resolveConversionTax(
    Math.max(0, money.subtotal - Number(money.discountAmount || 0)),
    Number(money.taxAmount || 0),
    settings.get('taxRate') ?? settings.get('tax_rate'),
    digits,
  );
}
