import { Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AppError } from '../../common/errors/app-error';
import { accountingDateKey, assertTaxPeriodOpen } from './accounting-tax-lock';
import { resolveBusinessDateKey } from './engines/accounting-date.engine';

/** Serialize a tenant's postings and fiscal-period transitions in one transaction. */
export async function lockAccountingPeriod(queryable: Kysely<Database>, tenantId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId} || ':accounting-period'))`.execute(queryable);
}

/** Also used by legacy domain writers that insert their own journal headers. */
export async function assertAutomatedJournalPeriodOpen(
  queryable: Kysely<Database>,
  tenantId: string,
  entryDate: Date | string,
  accountIds: number[],
  options?: { adviserManualJournal?: boolean },
): Promise<void> {
  await lockAccountingPeriod(queryable, tenantId);
  const date = await resolveBusinessDateKey(queryable, tenantId, entryDate);
  const settings = await queryable
    .selectFrom('accounting_settings')
    .select(['lock_date_all', 'lock_date_non_adviser'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', 1)
    .executeTakeFirst();
  if (settings?.lock_date_all && date <= accountingDateKey(settings.lock_date_all)) {
    throw new AppError(
      'الفترة المحاسبية مقفلة نهائياً. لا يمكن الترحيل في فترة مغلقة.',
      'ACCOUNTING_PERIOD_LOCKED',
      422,
    );
  }
  // INV-PROMPT5-ADVISER-LOCK-EXCEPTION: an authorized manual
  // journal by an adviser (admin/super_admin, the same definition
  // assertNotInLockedPeriod uses) is exempt from the non-adviser
  // operational lock only — lock_date_all, the tax lock and closed
  // monthly periods still bind everyone.
  if (
    !options?.adviserManualJournal &&
    settings?.lock_date_non_adviser &&
    date <= accountingDateKey(settings.lock_date_non_adviser)
  ) {
    throw new AppError(
      'الفترة المحاسبية مقفلة للعمليات التشغيلية. يرجى مراجعة الإدارة المالية.',
      'ACCOUNTING_PERIOD_LOCKED_OPERATIONAL',
      422,
    );
  }
  await assertTaxPeriodOpen(queryable, tenantId, entryDate, accountIds);
  const closedPeriod = await queryable
    .selectFrom('accounting_fiscal_periods')
    .select('name')
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'closed')
    .where('start_date', '<=', date)
    .where('end_date', '>=', date)
    .executeTakeFirst();
  if (closedPeriod) {
    throw new AppError(`الفترة المحاسبية الشهرية [${closedPeriod.name}] مقفلة.`, 'ACCOUNTING_PERIOD_LOCKED', 422);
  }
}

const LOCKED_PERIOD_ERROR_CODES = new Set([
  'ACCOUNTING_PERIOD_LOCKED',
  'ACCOUNTING_PERIOD_LOCKED_OPERATIONAL',
  'ACCOUNTING_TAX_PERIOD_LOCKED',
]);

/**
 * Enforces fiscal & tax period locks against the ORIGINAL document's posting/business date
 * before an operational cancel, edit, or reversal mutates historical records.
 */
export async function assertOriginalDocumentPeriodOpenForReversal(
  queryable: Kysely<Database>,
  params: {
    tenantId: string;
    originalEntryDate: Date | string;
    accountIds: number[];
    docLabel: string;
  },
): Promise<void> {
  try {
    await assertAutomatedJournalPeriodOpen(queryable, params.tenantId, params.originalEntryDate, params.accountIds);
  } catch (error) {
    if (error instanceof AppError && LOCKED_PERIOD_ERROR_CODES.has(error.code)) {
      throw new AppError(
        `لا يمكن تعديل أو إلغاء ${params.docLabel} لأن تاريخ المستند الأصلي يقع ضمن فترة محاسبية أو ضريبية مقفلة؛ يرجى إنشاء مرتجع/إشعار دائن أو قيد تسوية في الفترة المفتوحة.`,
        error.code,
        422,
      );
    }
    throw error;
  }
}
