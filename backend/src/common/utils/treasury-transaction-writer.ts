import type { Insertable } from 'kysely';
import type { Kysely, Transaction } from '../../database/kysely';
import type { Database, TreasuryTransactionTable } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import { roundMoney, type MoneyDigits } from '../../modules/accounting/engines/money-minor-units.engine';

/**
 * Priority 3C — Canonical Treasury Transaction Writer (`treasury_transactions`).
 *
 * Single write gateway mirroring `stock-movement-writer.ts`,
 * `partner-ledger-writer.ts`, and `cashier-shift-writer.ts`: every business
 * write into `treasury_transactions` MUST flow through this module (enforced as
 * a shrinking-only ratchet by `backend/test/critical/financial-tables-writes.spec.ts`).
 *
 * `treasury_transactions` is an append-only immutable cash-movement ledger:
 * reversals (`expense_reversal`, `movement_reversal`, `sale_cancel_restore`,
 * etc.) are recorded as compensating inserts — never in-place updates/deletes.
 *
 * Lives under `common/utils` (non-module shared layer) so Core, Tier-1, and
 * quarantined Tier-2 modules can write without introducing cross-module edges
 * or breaking `SCC = 0` in `module-boundary.spec.ts` / `module-doors.spec.ts`.
 *
 * Fail-closed invariants:
 * - Executor (`trx`) must be a valid Kysely / Transaction handle.
 * - `tenantId` and `accountId` must be non-empty strings.
 * - `txnType` must be a non-empty string.
 * - `amount` must be a finite, non-zero number (rejects NaN, Infinity, 0, -0,
 *   and sub-precision dust that rounds to 0) normalized via `roundMoney` from
 *   `money-minor-units.engine.ts`.
 * - Default rounding precision is 3 decimals when `moneyDigits` is omitted so
 *   3-decimal book currencies (KWD/BHD/OMR/JOD/TND/IQD/LYD) never drift while
 *   2-decimal values stay exact and IEEE-754 float dust is eliminated.
 * - Optional columns (`payment_channel`, `request_key`, `return_document_id`,
 *   `branch_id`, `location_id`, `created_by`, `created_at`) are included only
 *   when explicitly supplied (`!== undefined`), preserving exact column sets
 *   across callers and minimal PGlite schemas.
 */

export type TreasuryTransactionExecutor = Kysely<Database> | Transaction<Database>;

export type TreasuryPaymentChannel = 'cash' | 'bank' | 'bank_transfer' | 'card' | 'wallet' | 'instapay';

export const VALID_TREASURY_PAYMENT_CHANNELS: ReadonlySet<TreasuryPaymentChannel> = new Set([
  'cash',
  'bank',
  'bank_transfer',
  'card',
  'wallet',
  'instapay',
]);

export interface RecordTreasuryTransactionParams {
  tenantId: string;
  accountId: string;
  txnType: string;
  amount: number;
  note?: string | null;
  referenceType?: string | null;
  referenceId?: number | null;
  returnDocumentId?: number | null;
  branchId?: number | null;
  locationId?: number | null;
  createdBy?: number | null;
  paymentChannel?: TreasuryPaymentChannel;
  requestKey?: string | null;
  createdAt?: Date | string;
  moneyDigits?: MoneyDigits;
}

export interface RecordTreasuryTransactionOptions {
  returningId?: boolean;
}

export interface TreasuryTransactionWriteResult {
  id?: number;
  amount: number;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function assertExecutor(trx: TreasuryTransactionExecutor): void {
  if (!trx || typeof trx.insertInto !== 'function') {
    throw new AppError(
      'Treasury transaction write requires a valid database transaction executor',
      'TREASURY_EXECUTOR_REQUIRED',
      500,
    );
  }
}

function validateOptionalNullableNumber(value: number | null, fieldName: string): number | null {
  if (value === null) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new AppError(`Invalid ${fieldName} for treasury transaction`, 'INVALID_TREASURY_SCOPE_ID', 400);
  }
  return num;
}

function validateAndBuildRow(params: RecordTreasuryTransactionParams): {
  row: Insertable<TreasuryTransactionTable>;
  amount: number;
} {
  const tenantId = String(params.tenantId ?? '').trim();
  if (!tenantId) {
    throw new AppError('Treasury transaction write requires a non-empty tenantId', 'TENANT_SCOPE_REQUIRED', 500);
  }

  const accountId = String(params.accountId ?? '').trim();
  if (!accountId) {
    throw new AppError('Treasury transaction write requires a non-empty accountId', 'TENANT_SCOPE_REQUIRED', 500);
  }

  const txnType = String(params.txnType ?? '').trim();
  if (!txnType) {
    throw new AppError('Treasury transaction write requires a non-empty txnType', 'INVALID_TREASURY_TXN_TYPE', 400);
  }

  if (typeof params.amount !== 'number' || !Number.isFinite(params.amount)) {
    throw new AppError('Treasury transaction amount must be a finite number', 'INVALID_TREASURY_AMOUNT', 400);
  }

  if (params.moneyDigits !== undefined && params.moneyDigits !== 2 && params.moneyDigits !== 3) {
    throw new AppError('Invalid book digits for treasury transaction', 'INVALID_MONEY_DIGITS', 400);
  }
  const digits: MoneyDigits = params.moneyDigits ?? 3;
  const amount = normalizeZero(roundMoney(params.amount, digits));
  if (amount === 0) {
    throw new AppError('Treasury transaction amount must be non-zero', 'INVALID_TREASURY_AMOUNT', 400);
  }

  let referenceType: string | null = null;
  if (params.referenceType !== undefined && params.referenceType !== null) {
    const trimmed = String(params.referenceType).trim();
    if (!trimmed) {
      throw new AppError('Invalid referenceType for treasury transaction', 'INVALID_TREASURY_REFERENCE', 400);
    }
    referenceType = trimmed;
  }

  const referenceId = params.referenceId == null ? null : Number(params.referenceId);
  if (referenceId !== null && !Number.isFinite(referenceId)) {
    throw new AppError('Invalid referenceId for treasury transaction', 'INVALID_TREASURY_REFERENCE', 400);
  }

  let paymentChannelField: { payment_channel: TreasuryTransactionTable['payment_channel'] } | Record<string, never> =
    {};
  if (params.paymentChannel !== undefined) {
    const channel = String(params.paymentChannel).trim() as TreasuryPaymentChannel;
    if (!VALID_TREASURY_PAYMENT_CHANNELS.has(channel)) {
      throw new AppError('Invalid paymentChannel for treasury transaction', 'INVALID_TREASURY_PAYMENT_CHANNEL', 400);
    }
    paymentChannelField = { payment_channel: channel as TreasuryTransactionTable['payment_channel'] };
  }

  let requestKeyField: { request_key: string | null } | Record<string, never> = {};
  if (params.requestKey !== undefined) {
    if (params.requestKey === null) {
      requestKeyField = { request_key: null };
    } else {
      const cleanKey = String(params.requestKey).trim();
      if (!cleanKey) {
        throw new AppError(
          'Treasury transaction requestKey must be non-empty when provided',
          'INVALID_TREASURY_REQUEST_KEY',
          400,
        );
      }
      requestKeyField = { request_key: cleanKey };
    }
  }

  let returnDocumentField: { return_document_id: number | null } | Record<string, never> = {};
  if (params.returnDocumentId !== undefined) {
    if (params.returnDocumentId === null) {
      returnDocumentField = { return_document_id: null };
    } else {
      const retId = Number(params.returnDocumentId);
      if (!Number.isInteger(retId) || retId <= 0) {
        throw new AppError('Invalid returnDocumentId for treasury transaction', 'INVALID_TREASURY_REFERENCE', 400);
      }
      returnDocumentField = { return_document_id: retId };
    }
  }

  let createdAtField: { created_at: string } | Record<string, never> = {};
  if (params.createdAt !== undefined) {
    if (params.createdAt instanceof Date) {
      if (!Number.isFinite(params.createdAt.getTime())) {
        throw new AppError('Invalid createdAt timestamp for treasury transaction', 'INVALID_TREASURY_TIMESTAMP', 400);
      }
      createdAtField = { created_at: params.createdAt.toISOString() };
    } else {
      const trimmed = String(params.createdAt).trim();
      if (!trimmed) {
        throw new AppError('Invalid createdAt timestamp for treasury transaction', 'INVALID_TREASURY_TIMESTAMP', 400);
      }
      createdAtField = { created_at: trimmed };
    }
  }

  const row: Insertable<TreasuryTransactionTable> = {
    tenant_id: tenantId,
    account_id: accountId,
    txn_type: txnType,
    amount,
    note: String(params.note ?? ''),
    reference_type: referenceType,
    reference_id: referenceId,
    ...paymentChannelField,
    ...requestKeyField,
    ...returnDocumentField,
    ...(params.branchId !== undefined
      ? { branch_id: validateOptionalNullableNumber(params.branchId, 'branchId') }
      : {}),
    ...(params.locationId !== undefined
      ? { location_id: validateOptionalNullableNumber(params.locationId, 'locationId') }
      : {}),
    ...(params.createdBy !== undefined
      ? { created_by: validateOptionalNullableNumber(params.createdBy, 'createdBy') }
      : {}),
    ...createdAtField,
  };

  return { row, amount };
}

/**
 * The ONE canonical business insert site into `treasury_transactions`.
 */
async function executeTreasuryInsert(
  trx: TreasuryTransactionExecutor,
  rows: ReadonlyArray<Insertable<TreasuryTransactionTable>>,
  returningId: boolean,
): Promise<{ id?: number }> {
  const query = trx.insertInto('treasury_transactions').values(rows.length === 1 ? rows[0] : rows);
  if (returningId) {
    const inserted = await query.returning(['id']).executeTakeFirst();
    return { id: Number(inserted?.id || 0) };
  }
  await query.execute();
  return {};
}

export async function recordTreasuryTransaction(
  trx: TreasuryTransactionExecutor,
  params: RecordTreasuryTransactionParams,
  options: { returningId: true },
): Promise<{ id: number; amount: number }>;
export async function recordTreasuryTransaction(
  trx: TreasuryTransactionExecutor,
  params: RecordTreasuryTransactionParams,
  options?: { returningId?: false },
): Promise<{ id?: undefined; amount: number }>;
export async function recordTreasuryTransaction(
  trx: TreasuryTransactionExecutor,
  params: RecordTreasuryTransactionParams,
  options?: RecordTreasuryTransactionOptions,
): Promise<TreasuryTransactionWriteResult>;
export async function recordTreasuryTransaction(
  trx: TreasuryTransactionExecutor,
  params: RecordTreasuryTransactionParams,
  options?: RecordTreasuryTransactionOptions,
): Promise<TreasuryTransactionWriteResult> {
  assertExecutor(trx);
  const { row, amount } = validateAndBuildRow(params);
  const res = await executeTreasuryInsert(trx, [row], Boolean(options?.returningId));
  return options?.returningId ? { id: Number(res.id || 0), amount } : { amount };
}

export async function recordTreasuryTransactions(
  trx: TreasuryTransactionExecutor,
  entries: ReadonlyArray<RecordTreasuryTransactionParams>,
): Promise<{ amounts: number[] }> {
  assertExecutor(trx);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new AppError('Treasury transaction batch requires at least one entry', 'INVALID_TREASURY_BATCH', 400);
  }
  // Validate every entry before executing any SQL so partial batches never write.
  const normalized = entries.map((entry) => validateAndBuildRow(entry));
  await executeTreasuryInsert(
    trx,
    normalized.map((item) => item.row),
    false,
  );
  return { amounts: normalized.map((item) => item.amount) };
}
