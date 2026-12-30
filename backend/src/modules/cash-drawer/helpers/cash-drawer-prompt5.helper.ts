import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { applyCashierShiftPostCloseCorrection } from '../../../common/utils/cashier-shift-writer';

/**
 * INV-PROMPT5-IDEMPOTENCY-FINGERPRINT: for a safe transfer the
 * counterpart account is payload identity. It is not stored on the
 * treasury row, so compare against the journal legs the first
 * attempt posted (source cash_drawer_<type>, source_id = treasury
 * txn id): the requested counterpart must be one of those legs.
 */
export async function assertDrawerCounterpartFingerprint(
  trx: Kysely<Database>,
  params: { tenantId: string; movementType: string; priorTxnId: number; counterpartAccountId?: number },
): Promise<void> {
  const legs = await sql<{ account_id: number }>`
    SELECT jel.account_id
    FROM journal_entries je
    JOIN journal_entry_lines jel
      ON jel.journal_entry_id = je.id AND jel.tenant_id = je.tenant_id
    WHERE je.tenant_id = ${params.tenantId}
      AND je.source_type = ${'cash_drawer_' + params.movementType}
      AND je.source_id = ${params.priorTxnId}
      AND je.status = 'posted'
  `.execute(trx);
  const legIds = legs.rows.map((leg) => Number(leg.account_id));
  const requestedCounterpart = Number(params.counterpartAccountId || 0);
  if (legIds.length > 0 && !legIds.includes(requestedCounterpart)) {
    throw new AppError(
      'Drawer movement request key was already used with different data',
      'DRAWER_IDEMPOTENCY_CONFLICT',
      409,
    );
  }
}

/**
 * INV-PROMPT5-SHIFT-REVIEW-RECOMPUTE: store the recomputed
 * expected/variance before approval when they differ from the
 * figures stored at blind close.
 */
export async function applyShiftReviewCorrectionIfChanged(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    shiftId: number;
    storedExpected: number;
    storedVariance: number;
    expectedCash: number;
    variance: number;
    closeNote: string;
    moneyDigits: 2 | 3;
  },
): Promise<void> {
  if (params.expectedCash === params.storedExpected && params.variance === params.storedVariance) return;
  await applyCashierShiftPostCloseCorrection(trx, {
    tenantId: params.tenantId,
    shiftId: params.shiftId,
    expectedCash: params.expectedCash,
    variance: params.variance,
    closeNote: params.closeNote,
    moneyDigits: params.moneyDigits,
  });
}

/**
 * Safe-transfer counterpart validation, fail-fast before the approval
 * check so a bad counterpart never consumes a password/PIN attempt;
 * the journal writer re-validates under lock inside the transaction.
 * The drawer cash account itself can never be the counterpart
 * (INV-DRAWER-DISBURSE-CASHIER-PASSWORD trial T31): the tenant's
 * cash_account_id (seeded 1110), with the 1110-row lookup as the same
 * fallback the journal writer uses.
 */
export async function assertDrawerTransferCounterpart(
  db: Kysely<Database>,
  tenantId: string,
  counterpartAccountId: number | null | undefined,
): Promise<void> {
  const counterpartId = Number(counterpartAccountId || 0);
  if (!(counterpartId > 0)) {
    throw new AppError(
      'A counterpart cash or bank account is required for a safe transfer',
      'DRAWER_COUNTERPART_REQUIRED',
      400,
    );
  }
  const counterpart = await db
    .selectFrom('accounting_accounts')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', counterpartId)
    .where('account_type', '=', 'asset')
    .where('normal_balance', '=', 'debit')
    .where('is_cash_bank', '=', true)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!counterpart) {
    throw new AppError(
      'The counterpart must be an active cash or bank account in this tenant',
      'TREASURY_ACCOUNT_NOT_FOUND',
      400,
    );
  }
  const settingsRow = await db
    .selectFrom('accounting_settings')
    .select('cash_account_id')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  let drawerCashAccountId = Number(
    (settingsRow as { cash_account_id?: number | null } | undefined)?.cash_account_id || 0,
  );
  if (!(drawerCashAccountId > 0)) {
    const cashByCode = await db
      .selectFrom('accounting_accounts')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('code', '=', '1110')
      .executeTakeFirst();
    drawerCashAccountId = Number((cashByCode as { id?: number | null } | undefined)?.id || 0);
  }
  if (drawerCashAccountId > 0 && counterpartId === drawerCashAccountId) {
    throw new AppError(
      'لا يمكن تحويل النقدية إلى حساب الدرج نفسه؛ اختر حساب الخزنة الآمنة (1111) أو البنك',
      'DRAWER_COUNTERPART_SAME_AS_CASH',
      400,
    );
  }
}
