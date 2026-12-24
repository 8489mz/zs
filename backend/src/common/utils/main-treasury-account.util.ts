import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { AppError } from '../errors/app-error';

/**
 * The main-treasury safe (GL 1111) a `cash_source = 'main_treasury'`
 * cash leg posts to. Refuses when the tenant has no usable 1111 account,
 * as expenses do: falling back to 1110 would credit the drawer account
 * for cash that expected_cash never sees.
 */
export async function requireMainTreasuryAccountId(queryable: Kysely<Database>, tenantId: string): Promise<number> {
  const safe = await queryable
    .selectFrom('accounting_accounts')
    .select(['id'])
    .where('tenant_id', '=', tenantId)
    .where('code', '=', '1111')
    .where('account_type', '=', 'asset')
    .where('normal_balance', '=', 'debit')
    .where('is_cash_bank', '=', true)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!safe?.id) {
    throw new AppError(
      'حساب الخزينة الرئيسية (1111) غير موجود أو غير نشط؛ لا يمكن ترحيل حركة الخزينة الرئيسية على درج الكاشير',
      'MAIN_TREASURY_ACCOUNT_NOT_FOUND',
      409,
    );
  }
  return Number(safe.id);
}
