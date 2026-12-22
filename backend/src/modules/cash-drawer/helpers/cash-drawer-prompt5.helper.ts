import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { applyCashierShiftPostCloseCorrection } from '../../../common/utils/cashier-shift-writer';
import type { MoneyDigits } from '../../accounting/engines/money-minor-units.engine';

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
    moneyDigits: MoneyDigits;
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
