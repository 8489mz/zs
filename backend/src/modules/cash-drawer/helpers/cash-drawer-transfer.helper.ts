import { Kysely, Transaction, sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { canonicalLockIds } from '../../../common/utils/canonical-lock-order';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import type { TenantScope } from '../../../core/auth/utils/tenant-boundary';
import type { AuditService } from '../../../core/audit/audit.service';
import { Database } from '../../../database/database.types';
import { assertCashDrawerSufficientForPayout } from '../../../common/utils/cash-drawer-payout.util';
import { setCashierShiftExpectedCash } from '../../../common/utils/cashier-shift-writer';
import { recordTreasuryTransaction } from '../../../common/utils/treasury-transaction-writer';
import type { ShiftRow } from '../cash-drawer.types';

export async function executeDrawerToDrawerTransfer(params: {
  trx: Transaction<Database>;
  scope: TenantScope;
  auth: AuthContext;
  shiftId: number;
  targetShiftId: number;
  amount: number;
  note: string;
  requestKey: string;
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
}): Promise<boolean> {
  const {
    trx,
    scope,
    auth,
    shiftId,
    targetShiftId,
    amount,
    note,
    requestKey,
    digits,
    audit,
    computeShiftExpectedCashFromShift,
  } = params;

  // Canonical lock ordering prevents deadlocks on simultaneous opposite transfers (A->B and B->A).
  const lockOrder = canonicalLockIds([shiftId, targetShiftId]);
  const lockedRows = await trx
    .selectFrom('cashier_shifts')
    .selectAll()
    .where('tenant_id', '=', scope.tenantId)
    .where('id', 'in', lockOrder)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  const lockedSource = lockedRows.find((r) => Number(r.id) === shiftId);
  const lockedTarget = lockedRows.find((r) => Number(r.id) === targetShiftId);
  if (!lockedSource) throw new AppError('الوردية غير موجودة', 'SHIFT_NOT_FOUND', 404);
  if (!lockedTarget)
    throw new AppError('الوردية المستقبلة للتحويل غير موجودة', 'DRAWER_TRANSFER_TARGET_NOT_FOUND', 404);
  if (String(lockedSource.status || 'open') !== 'open') {
    throw new AppError('لا يمكن تسجيل حركة على وردية مغلقة', 'SHIFT_CLOSED', 400);
  }
  if (String(lockedTarget.status || 'open') !== 'open') {
    throw new AppError('الوردية المستقبلة مغلقة ولا يمكن التحويل إليها', 'DRAWER_TRANSFER_TARGET_CLOSED', 400);
  }
  if (Number(lockedSource.branch_id || 0) !== Number(lockedTarget.branch_id || 0)) {
    throw new AppError(
      'التحويل المباشر بين الأدراج مسموح فقط بين ورديات مفتوحة في نفس الفرع',
      'DRAWER_TRANSFER_BRANCH_MISMATCH',
      400,
    );
  }

  const sourceDocNo = String(lockedSource.doc_no || `SHIFT-${shiftId}`);
  const targetDocNo = String(lockedTarget.doc_no || `SHIFT-${targetShiftId}`);
  const expectedOutNote = `تحويل بين الأدراج إلى ${targetDocNo}: ${note}`;
  const expectedInNote = `تحويل بين الأدراج وارد من ${sourceDocNo}: ${note}`;

  const existing = await sql<{ id: number; txn_type: string; amount: number; note: string }>`
    SELECT id, txn_type, amount, note
    FROM treasury_transactions
    WHERE tenant_id = ${scope.tenantId} AND request_key = ${requestKey}
      AND reference_type = 'cashier_shift' AND reference_id = ${shiftId}
    FOR UPDATE
  `.execute(trx);
  const prior = existing.rows[0];
  if (prior) {
    if (
      String(prior.txn_type || '') !== 'drawer_transfer_out' ||
      Number(prior.amount) !== -Math.abs(amount) ||
      String(prior.note || '') !== expectedOutNote
    ) {
      throw new AppError(
        'Drawer movement request key was already used with different data',
        'DRAWER_IDEMPOTENCY_CONFLICT',
        409,
      );
    }
    return false;
  }

  // INV-DRAWER-NO-NEGATIVE-OUTFLOW: source drawer must cover the transfer amount.
  const sourceExpectedBefore = await computeShiftExpectedCashFromShift(
    lockedSource as ShiftRow,
    auth,
    undefined,
    undefined,
    trx,
    digits,
  );
  assertCashDrawerSufficientForPayout({
    amount,
    expectedCash: sourceExpectedBefore,
    digits,
    blindBalance: auth.role === 'cashier',
  });

  try {
    await recordTreasuryTransaction(trx, {
      txnType: 'drawer_transfer_out',
      amount: -Math.abs(amount),
      note: expectedOutNote,
      referenceType: 'cashier_shift',
      referenceId: shiftId,
      branchId: lockedSource.branch_id ? Number(lockedSource.branch_id) : null,
      locationId: lockedSource.location_id ? Number(lockedSource.location_id) : null,
      createdBy: auth.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      requestKey,
      paymentChannel: 'cash',
      moneyDigits: digits,
    });
    await recordTreasuryTransaction(trx, {
      txnType: 'drawer_transfer_in',
      amount: Math.abs(amount),
      note: expectedInNote,
      referenceType: 'cashier_shift',
      referenceId: targetShiftId,
      branchId: lockedTarget.branch_id ? Number(lockedTarget.branch_id) : null,
      locationId: lockedTarget.location_id ? Number(lockedTarget.location_id) : null,
      createdBy: auth.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      paymentChannel: 'cash',
      moneyDigits: digits,
    });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const message = err instanceof Error ? err.message : String(err || '');
    if (code === '23505' || message.includes('idx_treasury_txns_drawer_request_key_uniq')) {
      throw new AppError(
        'Drawer movement request key was already used with different data',
        'DRAWER_IDEMPOTENCY_CONFLICT',
        409,
      );
    }
    throw err;
  }

  const nextSourceExpected = await computeShiftExpectedCashFromShift(
    lockedSource as ShiftRow,
    auth,
    undefined,
    undefined,
    trx,
    digits,
  );
  const nextTargetExpected = await computeShiftExpectedCashFromShift(
    lockedTarget as ShiftRow,
    auth,
    undefined,
    undefined,
    trx,
    digits,
  );
  await setCashierShiftExpectedCash(trx, {
    tenantId: scope.tenantId,
    shiftId,
    expectedCash: nextSourceExpected,
    moneyDigits: digits,
  });
  await setCashierShiftExpectedCash(trx, {
    tenantId: scope.tenantId,
    shiftId: targetShiftId,
    expectedCash: nextTargetExpected,
    moneyDigits: digits,
  });

  // Both drawers sit under GL 1110 (Cash in Drawers) so net GL movement is 0;
  // custody change is recorded immutably in paired treasury_transactions + audit_logs.
  if (audit && typeof audit.logWithExecutor === 'function') {
    await audit.logWithExecutor(
      trx,
      'تحويل نقدية بين درجين',
      `تحويل ${amount} من وردية ${sourceDocNo} إلى وردية ${targetDocNo} بواسطة ${String(auth.username || '')} — ${note}`,
      auth,
    );
  }
  return true;
}
