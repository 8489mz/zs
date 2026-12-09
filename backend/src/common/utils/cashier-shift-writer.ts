import { sql, type Insertable } from 'kysely';
import type { Kysely, Transaction } from '../../database/kysely';
import type { CashierShiftTable, Database } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import { roundMoney, type MoneyDigits } from '../../modules/accounting/engines/money-minor-units.engine';

/**
 * Priority 3B — Canonical Cashier Shift Writer (`cashier_shifts`).
 *
 * Single write gateway mirroring `stock-movement-writer.ts` and
 * `partner-ledger-writer.ts`: every business write into `cashier_shifts` MUST
 * flow through this module (enforced by `financial-tables-writes.spec.ts`).
 *
 * Lives under `common/utils` (non-module shared layer) so `cash-drawer`,
 * `accounting`, `returns`, `treasury`, and quarantined Tier-2 `hr` can all
 * write without adding cross-module edges or breaking `SCC = 0`.
 *
 * Fail-closed invariants:
 * - Executor (`trx`) must be a valid Kysely / Transaction handle.
 * - `tenantId` (and `accountId` on insert) must be non-empty strings.
 * - `shiftId` must be a positive integer on every update.
 * - All monetary inputs (`openingCash`, `expectedCash`, `delta`, `countedCash`,
 *   `variance`, `sweepAmount`) must be finite numbers (rejects NaN / Infinity)
 *   and are normalized through `roundMoney` from `money-minor-units.engine.ts`.
 * - `openingCash`, `countedCash`, and `sweepAmount` must be non-negative (>= 0).
 * - Default rounding precision is 3 decimals when `moneyDigits` is omitted so
 *   3-decimal book currencies (KWD/BHD/OMR/JOD/TND/IQD/LYD) never drift while
 *   2-decimal values stay exact and IEEE-754 float dust is scrubbed.
 */

export type CashierShiftExecutor = Kysely<Database> | Transaction<Database>;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function assertExecutor(trx: CashierShiftExecutor): void {
  if (!trx || typeof trx.insertInto !== 'function' || typeof trx.executeQuery !== 'function') {
    throw new AppError(
      'Cashier shift write requires a valid database transaction executor',
      'CASHIER_SHIFT_EXECUTOR_REQUIRED',
      500,
    );
  }
}

function assertTenantId(tenantId: string): string {
  const clean = String(tenantId ?? '').trim();
  if (!clean) {
    throw new AppError('Cashier shift write requires a non-empty tenantId', 'TENANT_SCOPE_REQUIRED', 500);
  }
  return clean;
}

function assertAccountId(accountId: string): string {
  const clean = String(accountId ?? '').trim();
  if (!clean) {
    throw new AppError('Cashier shift write requires a non-empty accountId', 'TENANT_SCOPE_REQUIRED', 500);
  }
  return clean;
}

function assertShiftId(shiftId: number): number {
  const id = Number(shiftId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError('Cashier shift write requires a positive integer shiftId', 'INVALID_SHIFT_ID', 400);
  }
  return id;
}

function resolveDigits(moneyDigits?: MoneyDigits): MoneyDigits {
  if (moneyDigits !== undefined && moneyDigits !== 2 && moneyDigits !== 3) {
    throw new AppError('Invalid book digits for cashier shift write', 'INVALID_MONEY_DIGITS', 400);
  }
  return moneyDigits ?? 3;
}

function normalizeFiniteMoney(
  value: number,
  fieldName: string,
  digits: MoneyDigits,
  opts?: { nonNegative?: boolean },
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError(`Cashier shift ${fieldName} must be a finite number`, 'INVALID_SHIFT_AMOUNT', 400);
  }
  const rounded = normalizeZero(roundMoney(value, digits));
  if (opts?.nonNegative && rounded < 0) {
    throw new AppError(`Cashier shift ${fieldName} cannot be negative`, 'INVALID_SHIFT_AMOUNT', 400);
  }
  return rounded;
}

function assertValidDate(value: Date, fieldName: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new AppError(`Invalid ${fieldName} timestamp for cashier shift write`, 'INVALID_SHIFT_TIMESTAMP', 400);
  }
  return value;
}

export interface InsertCashierShiftParams {
  tenantId: string;
  accountId: string;
  branchId: number | null;
  locationId: number | null;
  openedBy: number;
  openingCash: number;
  openingNote: string | null;
  terminalCode: string | null;
  createdAt?: Date | null;
  moneyDigits?: MoneyDigits;
}

export async function insertCashierShift(
  trx: CashierShiftExecutor,
  params: InsertCashierShiftParams,
): Promise<{ id: number; openingCash: number }> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const accountId = assertAccountId(params.accountId);
  const openedBy = Number(params.openedBy);
  if (!Number.isInteger(openedBy) || openedBy <= 0) {
    throw new AppError('Cashier shift requires a positive integer openedBy user id', 'INVALID_SHIFT_ACTOR', 400);
  }
  const digits = resolveDigits(params.moneyDigits);
  const openingCash = normalizeFiniteMoney(params.openingCash, 'openingCash', digits, { nonNegative: true });

  const row: Insertable<CashierShiftTable> = {
    doc_no: null,
    branch_id: params.branchId,
    location_id: params.locationId,
    opened_by: openedBy,
    opening_cash: openingCash,
    opening_note: params.openingNote,
    status: 'open',
    expected_cash: openingCash,
    tenant_id: tenantId,
    account_id: accountId,
    terminal_code: params.terminalCode,
    ...(params.createdAt ? { created_at: assertValidDate(params.createdAt, 'createdAt').toISOString() } : {}),
  };

  const inserted = await trx.insertInto('cashier_shifts').values(row).returning(['id']).executeTakeFirst();
  const id = Number(inserted?.id || 0);
  if (!id) throw new AppError('Could not open cashier shift', 'SHIFT_OPEN_FAILED', 400);
  return { id, openingCash };
}

export async function setCashierShiftDocNo(
  trx: CashierShiftExecutor,
  params: { tenantId: string; shiftId: number; docNo: string },
): Promise<void> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const docNo = String(params.docNo ?? '').trim();
  if (!docNo) {
    throw new AppError('Cashier shift docNo must be non-empty', 'INVALID_SHIFT_DOC_NO', 400);
  }

  await trx
    .updateTable('cashier_shifts')
    .set({ doc_no: docNo })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', shiftId)
    .execute();
}

export async function setCashierShiftExpectedCash(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    expectedCash: number;
    requireOpen?: boolean;
    moneyDigits?: MoneyDigits;
  },
): Promise<{ expectedCash: number }> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const digits = resolveDigits(params.moneyDigits);
  const expectedCash = normalizeFiniteMoney(params.expectedCash, 'expectedCash', digits);

  let query = trx
    .updateTable('cashier_shifts')
    .set({ expected_cash: expectedCash })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', shiftId);
  if (params.requireOpen) {
    query = query.where('status', '=', 'open');
  }
  await query.execute();
  return { expectedCash };
}

export async function adjustCashierShiftExpectedCash(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    delta: number;
    moneyDigits?: MoneyDigits;
  },
): Promise<{ delta: number }> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const digits = resolveDigits(params.moneyDigits);
  const delta = normalizeFiniteMoney(params.delta, 'delta', digits);

  await sql`
    UPDATE cashier_shifts
    SET expected_cash = COALESCE(expected_cash, 0) + ${delta}, updated_at = NOW()
    WHERE id = ${shiftId} AND tenant_id = ${tenantId} AND status = 'open'
  `.execute(trx);
  return { delta };
}

export async function closeCashierShift(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    status: 'closed' | 'pending_review';
    expectedCash: number;
    countedCash: number;
    variance: number;
    closeNote: string;
    closedBy: number;
    closedAt: Date;
    moneyDigits?: MoneyDigits;
  },
): Promise<{ expectedCash: number; countedCash: number; variance: number }> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  if (params.status !== 'closed' && params.status !== 'pending_review') {
    throw new AppError('Invalid close status for cashier shift', 'INVALID_SHIFT_STATUS', 400);
  }
  const digits = resolveDigits(params.moneyDigits);
  const expectedCash = normalizeFiniteMoney(params.expectedCash, 'expectedCash', digits);
  const countedCash = normalizeFiniteMoney(params.countedCash, 'countedCash', digits, { nonNegative: true });
  const variance = normalizeFiniteMoney(params.variance, 'variance', digits);
  const closedAt = assertValidDate(params.closedAt, 'closedAt');

  await sql`update cashier_shifts set status = ${params.status}, expected_cash = ${expectedCash}, counted_cash = ${countedCash}, variance = ${variance}, close_note = ${params.closeNote}, closed_by = ${params.closedBy}, closed_at = ${closedAt} where tenant_id = ${tenantId} and id = ${shiftId}`.execute(
    trx,
  );
  return { expectedCash, countedCash, variance };
}

export async function reopenCashierShiftFromReview(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    closeNote: string;
    updatedAt: Date;
  },
): Promise<void> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const updatedAt = assertValidDate(params.updatedAt, 'updatedAt');

  await sql`update cashier_shifts set status = 'open', counted_cash = null, variance = null, close_note = ${params.closeNote}, closed_by = null, closed_at = null, updated_at = ${updatedAt} where tenant_id = ${tenantId} and id = ${shiftId}`.execute(
    trx,
  );
}

export async function approveCashierShiftReview(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    closeNote: string;
    closedBy: number;
    closedAt: Date;
    updatedAt: Date;
  },
): Promise<void> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const closedAt = assertValidDate(params.closedAt, 'closedAt');
  const updatedAt = assertValidDate(params.updatedAt, 'updatedAt');

  await sql`update cashier_shifts set status = 'closed', close_note = ${params.closeNote}, closed_by = coalesce(closed_by, ${params.closedBy}), closed_at = coalesce(closed_at, ${closedAt}), updated_at = ${updatedAt} where tenant_id = ${tenantId} and id = ${shiftId}`.execute(
    trx,
  );
}

export async function applyCashierShiftPostCloseCorrection(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    expectedCash: number;
    variance: number;
    closeNote: string;
    moneyDigits?: MoneyDigits;
  },
): Promise<{ expectedCash: number; variance: number }> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const digits = resolveDigits(params.moneyDigits);
  const expectedCash = normalizeFiniteMoney(params.expectedCash, 'expectedCash', digits);
  const variance = normalizeFiniteMoney(params.variance, 'variance', digits);

  await trx
    .updateTable('cashier_shifts')
    .set({
      expected_cash: expectedCash,
      variance,
      close_note: params.closeNote,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', shiftId)
    .execute();
  return { expectedCash, variance };
}

export async function recordCashierShiftVarianceResolution(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    varianceResolution: string | null;
    varianceJournalEntryId: number | null;
    varianceChargedToUserId: number | null;
    varianceApprovedBy?: number | null;
    stampApprovedAt?: boolean;
  },
): Promise<void> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  let resolution: string | null = null;
  if (params.varianceResolution !== null) {
    resolution = String(params.varianceResolution).trim();
    if (!resolution) {
      throw new AppError(
        'Cashier shift varianceResolution must be null or non-empty',
        'INVALID_SHIFT_VARIANCE_RESOLUTION',
        400,
      );
    }
  }
  let journalEntryId: number | null = null;
  if (params.varianceJournalEntryId !== null) {
    journalEntryId = Number(params.varianceJournalEntryId);
    if (!Number.isInteger(journalEntryId) || journalEntryId <= 0) {
      throw new AppError('Invalid varianceJournalEntryId for cashier shift', 'INVALID_JOURNAL_ENTRY_ID', 400);
    }
  }

  await trx
    .updateTable('cashier_shifts')
    .set({
      variance_resolution: resolution,
      variance_journal_entry_id: journalEntryId,
      variance_charged_to_user_id: params.varianceChargedToUserId,
      ...(params.varianceApprovedBy !== undefined ? { variance_approved_by: params.varianceApprovedBy } : {}),
      ...(params.stampApprovedAt ? { variance_approved_at: sql<Date>`NOW()` } : {}),
    })
    .where('id', '=', shiftId)
    .where('tenant_id', '=', tenantId)
    .execute();
}

export async function recordCashierShiftSafeSweep(
  trx: CashierShiftExecutor,
  params: {
    tenantId: string;
    shiftId: number;
    sweepAmount: number;
    targetAccountId: number;
    journalEntryId: number;
    moneyDigits?: MoneyDigits;
  },
): Promise<{ sweepAmount: number }> {
  assertExecutor(trx);
  const tenantId = assertTenantId(params.tenantId);
  const shiftId = assertShiftId(params.shiftId);
  const digits = resolveDigits(params.moneyDigits);
  const sweepAmount = normalizeFiniteMoney(params.sweepAmount, 'sweepAmount', digits, { nonNegative: true });
  const targetAccountId = Number(params.targetAccountId);
  if (!Number.isInteger(targetAccountId) || targetAccountId <= 0) {
    throw new AppError('Invalid targetAccountId for cashier shift safe sweep', 'INVALID_SWEEP_ACCOUNT_ID', 400);
  }
  const journalEntryId = Number(params.journalEntryId);
  if (!Number.isInteger(journalEntryId) || journalEntryId <= 0) {
    throw new AppError('Invalid journalEntryId for cashier shift safe sweep', 'INVALID_JOURNAL_ENTRY_ID', 400);
  }

  await trx
    .updateTable('cashier_shifts')
    .set({
      close_safe_sweep_amount: sweepAmount,
      close_safe_sweep_account_id: targetAccountId,
      close_safe_sweep_journal_entry_id: journalEntryId,
    })
    .where('id', '=', shiftId)
    .where('tenant_id', '=', tenantId)
    .execute();
  return { sweepAmount };
}
