import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { assertCashDrawerSufficientForPayout } from '../../../common/utils/cash-drawer-payout.util';
import { setCashierShiftExpectedCash } from '../../../common/utils/cashier-shift-writer';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { type TenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AuditService } from '../../../core/audit/audit.service';
import type { ShiftRow } from '../cash-drawer.types';

export const REVERSIBLE_DRAWER_MOVEMENT_TYPES = new Set(['cash_in', 'cash_out', 'safe_drop', 'safe_replenishment']);

export function isReversibleDrawerMovementType(txnType: unknown): boolean {
  return REVERSIBLE_DRAWER_MOVEMENT_TYPES.has(String(txnType || '').trim());
}

export function buildMovementReversalRequestKey(movementId: number): string {
  return `reverse-tt-${movementId}`;
}

export interface ExecuteCashDrawerMovementReversalParams {
  trx: Kysely<Database>;
  scope: TenantScope;
  auth: AuthContext;
  shiftId: number;
  movementId: number;
  reason?: string;
  digits: 2 | 3;
  audit?: AuditService;
  computeShiftExpectedCashFromShift: (
    shift: ShiftRow,
    auth: AuthContext,
    salesBreakdown?: undefined,
    serviceBreakdown?: undefined,
    queryable?: Kysely<Database>,
    digits?: 2 | 3,
  ) => Promise<number>;
  postCashDrawerMovementReversal: (
    queryable: Kysely<Database>,
    txnId: number,
    reason: string,
    auth: AuthContext,
  ) => Promise<{ reversed: boolean; journalEntryId: number | null }>;
}

/**
 * INV-CASH-DRAWER-MOVEMENT-REVERSAL: cancels a mistaken manual drawer
 * movement (`cash_in`, `cash_out`, `safe_drop`, `safe_replenishment`)
 * on an OPEN shift by posting an exact mirror GL entry (never deleting
 * or rewriting the original journal) and recording an immutable
 * `movement_reversal` row in `treasury_transactions` keyed by
 * `reverse-tt-<movementId>`.
 */
export async function executeCashDrawerMovementReversal(params: ExecuteCashDrawerMovementReversalParams): Promise<{
  movementId: number;
  journalEntryId: number | null;
  expectedCash: number;
  alreadyReversed: boolean;
}> {
  const {
    trx,
    scope,
    auth,
    shiftId,
    movementId,
    digits,
    audit,
    computeShiftExpectedCashFromShift,
    postCashDrawerMovementReversal,
  } = params;

  const role = String(auth.role || '').trim();
  if (!['admin', 'super_admin', 'manager'].includes(role)) {
    throw new AppError('عكس حركات درج النقدية متاح للمدير أو مشرف النظام فقط', 'SHIFT_MOVEMENT_REVERSE_FORBIDDEN', 403);
  }
  if (!Number.isSafeInteger(shiftId) || shiftId <= 0) {
    throw new AppError('الوردية غير موجودة', 'SHIFT_NOT_FOUND', 404);
  }
  if (!Number.isSafeInteger(movementId) || movementId <= 0) {
    throw new AppError('حركة الدرج غير موجودة', 'DRAWER_MOVEMENT_NOT_FOUND', 404);
  }

  const cleanReason = String(params.reason || '')
    .trim()
    .slice(0, 500);
  if (cleanReason.length < 5) {
    throw new AppError(
      'يجب كتابة سبب واضح لعكس حركة الدرج (5 أحرف على الأقل) لأغراض التدقيق المحاسبي',
      'DRAWER_MOVEMENT_REVERSE_REASON_REQUIRED',
      400,
    );
  }

  const lockedShift = await trx
    .selectFrom('cashier_shifts')
    .selectAll()
    .where('id', '=', shiftId)
    .where('tenant_id', '=', scope.tenantId)
    .forUpdate()
    .executeTakeFirst();
  if (!lockedShift) {
    throw new AppError('الوردية غير موجودة', 'SHIFT_NOT_FOUND', 404);
  }
  if (String(lockedShift.status || '') !== 'open') {
    throw new AppError(
      'لا يمكن عكس حركة درج إلا على وردية مفتوحة — ارفض المراجعة لإعادة فتح الوردية أولاً',
      'SHIFT_CLOSED',
      400,
    );
  }

  const movementRes = await sql<{
    id: number;
    txn_type: string | null;
    amount: number | string;
    note: string | null;
    branch_id: number | null;
    location_id: number | null;
    return_document_id: number | null;
  }>`
    SELECT id, txn_type, amount, note, branch_id, location_id, return_document_id
    FROM treasury_transactions
    WHERE tenant_id = ${scope.tenantId}
      AND id = ${movementId}
      AND reference_type = 'cashier_shift'
      AND reference_id = ${shiftId}
    FOR UPDATE
  `.execute(trx);

  const movement = movementRes.rows[0];
  if (!movement) {
    throw new AppError('حركة الدرج غير موجودة ضمن هذه الوردية', 'DRAWER_MOVEMENT_NOT_FOUND', 404);
  }
  if (!isReversibleDrawerMovementType(movement.txn_type) || movement.return_document_id != null) {
    throw new AppError(
      'هذا النوع من حركات الدرج لا يمكن عكسه من هنا؛ يجب عكسه من المستند الأصلي',
      'DRAWER_MOVEMENT_NOT_REVERSIBLE',
      400,
    );
  }

  const reversalRequestKey = buildMovementReversalRequestKey(movementId);
  const existingReversalRes = await sql<{ id: number }>`
    SELECT id
    FROM treasury_transactions
    WHERE tenant_id = ${scope.tenantId}
      AND reference_type = 'cashier_shift'
      AND reference_id = ${shiftId}
      AND txn_type = 'movement_reversal'
      AND to_jsonb(treasury_transactions)->>'request_key' = ${reversalRequestKey}
    LIMIT 1
  `.execute(trx);

  if (existingReversalRes.rows[0]) {
    const existingJournal = await sql<{ id: number }>`
      SELECT id
      FROM journal_entries
      WHERE tenant_id = ${scope.tenantId}
        AND source_type = 'cash_drawer_movement_reversal'
        AND source_id = ${movementId}
        AND status = 'posted'
      ORDER BY id DESC
      LIMIT 1
    `.execute(trx);
    const currentExpected = await computeShiftExpectedCashFromShift(
      lockedShift as ShiftRow,
      auth,
      undefined,
      undefined,
      trx,
      digits,
    );
    return {
      movementId,
      journalEntryId: existingJournal.rows[0] ? Number(existingJournal.rows[0].id) : null,
      expectedCash: currentExpected,
      alreadyReversed: true,
    };
  }

  const originalSignedAmount = Number(movement.amount || 0);
  const absAmount = Math.abs(originalSignedAmount);
  if (!(absAmount > 0)) {
    throw new AppError('قيمة حركة الدرج غير صالحة للعكس', 'DRAWER_MOVEMENT_NOT_REVERSIBLE', 400);
  }

  // Reversing an inbound movement (cash_in / safe_replenishment) removes cash
  // from the drawer, so it must respect the anti-negative drawer balance rule.
  // Reversing an outbound movement (cash_out / safe_drop) returns cash to the
  // drawer and is always permitted — this is how a negative-expected shift is
  // repaired cleanly.
  if (originalSignedAmount > 0) {
    const currentExpectedBefore = await computeShiftExpectedCashFromShift(
      lockedShift as ShiftRow,
      auth,
      undefined,
      undefined,
      trx,
      digits,
    );
    assertCashDrawerSufficientForPayout({
      amount: absAmount,
      expectedCash: currentExpectedBefore,
      digits,
      blindBalance: false,
    });
  }

  const reversal = await postCashDrawerMovementReversal(trx, movementId, cleanReason, auth);
  if (!reversal.journalEntryId) {
    throw new AppError(
      'لم يتم العثور على قيد محاسبي مرحّل لهذه الحركة، لذا لا يمكن عكسها تلقائياً',
      'DRAWER_MOVEMENT_JOURNAL_NOT_FOUND',
      409,
    );
  }

  const compensatingAmount = -originalSignedAmount;
  const originalNote = String(movement.note || '').trim();
  const reversalNote = `عكس حركة درج #${movementId}${originalNote ? ` (${originalNote})` : ''}${cleanReason ? ` — ${cleanReason}` : ''}`;

  await sql`
    INSERT INTO treasury_transactions (
      txn_type,
      amount,
      note,
      reference_type,
      reference_id,
      branch_id,
      location_id,
      created_by,
      tenant_id,
      account_id,
      request_key
    ) VALUES (
      'movement_reversal',
      ${compensatingAmount},
      ${reversalNote},
      'cashier_shift',
      ${shiftId},
      ${movement.branch_id ? Number(movement.branch_id) : null},
      ${movement.location_id ? Number(movement.location_id) : null},
      ${auth.userId},
      ${scope.tenantId},
      ${scope.accountId},
      ${reversalRequestKey}
    )
  `.execute(trx);

  const expectedCash = await computeShiftExpectedCashFromShift(
    lockedShift as ShiftRow,
    auth,
    undefined,
    undefined,
    trx,
    digits,
  );
  await setCashierShiftExpectedCash(trx, {
    tenantId: scope.tenantId,
    shiftId,
    expectedCash,
    moneyDigits: digits,
  });

  if (audit && typeof audit.logWithExecutor === 'function') {
    await audit.logWithExecutor(
      trx,
      'عكس حركة درج نقدية',
      `عكس ${String(auth.username || '')} حركة درج #${movementId} (${String(movement.txn_type || '')}) بمبلغ ${absAmount.toFixed(digits)} على وردية #${shiftId} — قيد عكسي #${reversal.journalEntryId}${cleanReason ? ` — السبب: ${cleanReason}` : ''}`,
      auth,
    );
  }

  return {
    movementId,
    journalEntryId: reversal.journalEntryId,
    expectedCash,
    alreadyReversed: false,
  };
}
