import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';

/**
 * Prompt 6 [P11] — purchase creation discipline: lifecycle status is
 * a closed set (cancelled can never be created), tax rate is capped
 * at 100%, and a supplied currency must be a real tenant currency
 * (base or a configured exchange-rate currency).
 */
const ALLOWED_LIFECYCLE = new Set(['', 'posted', 'purchase_order', 'grn_bill', 'grn_received']);

export async function validatePurchaseCreateDiscipline(
  db: Kysely<Database>,
  tenantId: string,
  payload: { lifecycleStatus?: string; taxRate?: number; currency?: string },
): Promise<void> {
  const lifecycle = String(payload.lifecycleStatus || '').trim();
  if (!ALLOWED_LIFECYCLE.has(lifecycle)) {
    throw new AppError(
      `Purchase lifecycle status '${lifecycle}' is not allowed on creation`,
      'PURCHASE_LIFECYCLE_INVALID',
      422,
    );
  }
  const taxRate = Number(payload.taxRate || 0);
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
    throw new AppError('Purchase tax rate must be between 0 and 100', 'PURCHASE_TAX_RATE_INVALID', 422);
  }
  const currency = String(payload.currency || '')
    .trim()
    .toUpperCase();
  if (currency) {
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new AppError(
        `Purchase currency '${currency}' is not a valid currency code`,
        'PURCHASE_CURRENCY_INVALID',
        422,
      );
    }
    const base = String(await tenantBaseCurrency(db, tenantId)).toUpperCase();
    if (currency !== base) {
      const reg = await sql<{ reg: string | null }>`SELECT to_regclass('currency_exchange_rates')::text AS reg`.execute(
        db,
      );
      const known = reg.rows[0]?.reg
        ? await db
            .selectFrom('currency_exchange_rates')
            .select('currency_code')
            .where('tenant_id', '=', tenantId)
            .where(sql<boolean>`UPPER(currency_code) = ${currency}`)
            .executeTakeFirst()
        : null;
      if (!known) {
        throw new AppError(
          `Purchase currency '${currency}' is not configured for this tenant`,
          'PURCHASE_CURRENCY_UNKNOWN',
          422,
        );
      }
    }
  }
}
