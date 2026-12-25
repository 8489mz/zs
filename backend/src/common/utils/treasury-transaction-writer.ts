import type { Insertable } from 'kysely';
import { sql, type Transaction } from '../../database/kysely';
import type { Database, TreasuryTransactionTable } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import { roundMoney, type MoneyDigits } from '../../modules/accounting/engines/money-minor-units.engine';
import { DRAWER_LINKED_REFERENCE_TYPES } from './drawer-cash-link.util';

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
 * - Executor (`trx`) must be a real Transaction handle (Core Pack 4
 *   Axis 1): the pool handle is rejected, so a treasury row can
 *   never commit apart from the document/journal it couples to.
 *   The type is `Transaction<Database>` only, and at runtime a pool
 *   handle (`isTransaction !== true` with a `transaction()` factory,
 *   the exact shape of a Kysely pool) throws before any SQL.
 * - `tenantId` and `accountId` must be non-empty strings.
 * - `txnType` must be a non-empty string.
 * - `amount` must be a finite, non-zero number (rejects NaN, Infinity, 0, -0,
 *   and sub-precision dust that rounds to 0) normalized via `roundMoney` from
 *   `money-minor-units.engine.ts`.
 * - Default rounding precision is 3 decimals when `moneyDigits` is omitted so
 *   3-decimal book currencies (KWD/BHD/OMR/JOD/TND/IQD/LYD) never drift while
 *   2-decimal values stay exact and IEEE-754 float dust is eliminated.
 * - `paymentChannel` is MANDATORY (Core Pack 4 Axis 2): a treasury row
 *   with a NULL channel is invisible to drawer/bank attribution, so the
 *   writer refuses to guess one. `chartAccountId` names the exact GL
 *   cash/bank account the row mirrors; when a caller omits it the
 *   writer resolves it from the channel (cash -> settings cash account
 *   / 1110, bank/card/wallet/instapay -> settings bank account / 1120)
 *   and fails closed when no such account exists. The stored row
 *   therefore ALWAYS carries payment_channel + chart_account_id on a
 *   migrated schema (migration 0368 adds the column plus NOT VALID
 *   checks); the columns are probed once per write only so minimal
 *   PGlite harness schemas that predate them keep working.
 * - Other optional columns (`request_key`, `return_document_id`,
 *   `branch_id`, `location_id`, `created_by`, `created_at`) are included only
 *   when explicitly supplied (`!== undefined`).
 */

export type TreasuryTransactionExecutor = Transaction<Database>;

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
  paymentChannel: TreasuryPaymentChannel;
  /** Exact GL cash/bank account this row mirrors; resolved from the channel when omitted. */
  chartAccountId?: number;
  requestKey?: string | null;
  /**
   * Shift whose drawer this document cash moved through
   * (INV-DRAWER-DOCUMENT-CASH-LINK); cash rows of
   * DRAWER_LINKED_REFERENCE_TYPES only.
   */
  cashierShiftId?: number | null;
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
  const handle = trx as unknown as {
    insertInto?: unknown;
    isTransaction?: boolean;
    transaction?: unknown;
  } | null;
  if (!handle || typeof handle.insertInto !== 'function') {
    throw new AppError(
      'Treasury transaction write requires a valid database transaction executor',
      'TREASURY_EXECUTOR_REQUIRED',
      500,
    );
  }
  if (handle.isTransaction !== true && typeof handle.transaction === 'function') {
    throw new AppError(
      'Treasury transaction write requires a transaction; the pool handle is rejected so the treasury row cannot commit apart from its document',
      'TREASURY_TRANSACTION_REQUIRED',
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

interface ValidatedTreasuryEntry {
  row: Record<string, unknown>;
  amount: number;
  tenantId: string;
  paymentChannel: TreasuryPaymentChannel;
  chartAccountId: number | null;
  cashierShiftId: number | null;
}

function validateAndBuildRow(params: RecordTreasuryTransactionParams): ValidatedTreasuryEntry {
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

  const paymentChannel = String(params.paymentChannel ?? '').trim() as TreasuryPaymentChannel;
  if (!VALID_TREASURY_PAYMENT_CHANNELS.has(paymentChannel)) {
    throw new AppError(
      'Treasury transaction requires an explicit paymentChannel (cash/bank/bank_transfer/card/wallet/instapay)',
      'INVALID_TREASURY_PAYMENT_CHANNEL',
      400,
    );
  }
  let chartAccountId: number | null = null;
  if (params.chartAccountId !== undefined) {
    chartAccountId = Number(params.chartAccountId);
    if (!Number.isSafeInteger(chartAccountId) || chartAccountId <= 0) {
      throw new AppError('Invalid chartAccountId for treasury transaction', 'INVALID_TREASURY_CHART_ACCOUNT', 400);
    }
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

  let cashierShiftId: number | null = null;
  if (params.cashierShiftId != null) {
    cashierShiftId = Number(params.cashierShiftId);
    if (!Number.isSafeInteger(cashierShiftId) || cashierShiftId <= 0) {
      throw new AppError('Invalid cashierShiftId for treasury transaction', 'INVALID_TREASURY_REFERENCE', 400);
    }
    // Any other reference type is already counted in expected cash from its
    // own table or shift reference; a link there would count it twice.
    if (paymentChannel !== 'cash' || !DRAWER_LINKED_REFERENCE_TYPES.has(referenceType || '')) {
      throw new AppError(
        `Treasury row (${paymentChannel}, ${referenceType}) cannot carry a drawer shift link`,
        'TREASURY_SHIFT_LINK_FORBIDDEN',
        500,
      );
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

  const row: Record<string, unknown> = {
    tenant_id: tenantId,
    account_id: accountId,
    txn_type: txnType,
    amount,
    note: String(params.note ?? ''),
    reference_type: referenceType,
    reference_id: referenceId,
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

  return { row, amount, tenantId, paymentChannel, chartAccountId, cashierShiftId };
}

/** Channel for a chart account code: 111x is physical cash, anything else bank-side. */
export function treasuryChannelForAccountCode(code: string | null | undefined): TreasuryPaymentChannel {
  return String(code || '').startsWith('111') ? 'cash' : 'bank';
}

interface TreasurySchemaProbe {
  hasPaymentChannel: boolean;
  hasChartAccountId: boolean;
  hasCashierShiftId: boolean;
  hasAccountsTable: boolean;
  hasSettingsTable: boolean;
}

async function probeTreasurySchema(trx: TreasuryTransactionExecutor): Promise<TreasurySchemaProbe> {
  let result;
  try {
    result = await sql<{
      has_payment_channel: boolean;
      has_chart_account_id: boolean;
      has_cashier_shift_id: boolean;
      has_accounts: boolean;
      has_settings: boolean;
    }>`
    SELECT
      EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'treasury_transactions'
                AND column_name = 'payment_channel') AS has_payment_channel,
      EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'treasury_transactions'
                AND column_name = 'chart_account_id') AS has_chart_account_id,
      EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'treasury_transactions'
                AND column_name = 'cashier_shift_id') AS has_cashier_shift_id,
      to_regclass('accounting_accounts') IS NOT NULL AS has_accounts,
      to_regclass('accounting_settings') IS NOT NULL AS has_settings
    `.execute(trx as any);
  } catch {
    // Minimal fake executor (unit harness): no raw-SQL surface, so no
    // optional columns to fill — the insert builder records the row.
    return {
      hasPaymentChannel: false,
      hasChartAccountId: false,
      hasCashierShiftId: false,
      hasAccountsTable: false,
      hasSettingsTable: false,
    };
  }
  const row = result.rows[0];
  return {
    hasPaymentChannel: Boolean(row?.has_payment_channel),
    hasChartAccountId: Boolean(row?.has_chart_account_id),
    hasCashierShiftId: Boolean(row?.has_cashier_shift_id),
    hasAccountsTable: Boolean(row?.has_accounts),
    hasSettingsTable: Boolean(row?.has_settings),
  };
}

/**
 * Resolve the GL cash/bank account a channel mirrors: the tenant's
 * configured cash/bank account first, then the system codes 1110/1120.
 * Fail-closed — a treasury row must never land without its chart leg.
 */
async function resolveChartAccountId(
  trx: TreasuryTransactionExecutor,
  probe: TreasurySchemaProbe,
  tenantId: string,
  channel: TreasuryPaymentChannel,
): Promise<number> {
  const isCash = channel === 'cash';
  const fallbackCode = isCash ? '1110' : '1120';
  if (!probe.hasAccountsTable) {
    throw new AppError(
      `Treasury chart account for channel ${channel} cannot be resolved (no chart of accounts)`,
      'TREASURY_CHART_ACCOUNT_REQUIRED',
      500,
    );
  }
  let configuredId: number | null = null;
  if (probe.hasSettingsTable) {
    const settings = await sql<{ configured_id: string | null }>`
      SELECT to_jsonb(s)->>${isCash ? 'cash_account_id' : 'bank_account_id'} AS configured_id
      FROM accounting_settings s
      WHERE s.tenant_id = ${tenantId}
      ORDER BY s.id ASC
      LIMIT 1
    `.execute(trx as any);
    const raw = settings.rows[0]?.configured_id;
    configuredId = raw != null && Number(raw) > 0 ? Number(raw) : null;
  }
  const accounts = await sql<{ id: string; code: string }>`
    SELECT a.id::text AS id, a.code
    FROM accounting_accounts a
    WHERE a.tenant_id = ${tenantId}
      AND COALESCE((to_jsonb(a)->>'is_active')::boolean, TRUE)
      AND (${configuredId}::bigint IS NOT NULL AND a.id = ${configuredId} OR a.code = ${fallbackCode})
    ORDER BY CASE WHEN ${configuredId}::bigint IS NOT NULL AND a.id = ${configuredId} THEN 0 ELSE 1 END, a.id ASC
    LIMIT 1
  `.execute(trx as any);
  const resolved = Number(accounts.rows[0]?.id || 0);
  if (!(resolved > 0)) {
    throw new AppError(
      `Treasury chart account ${fallbackCode} is missing for tenant ${tenantId}; seed the chart of accounts before posting treasury movements`,
      'TREASURY_CHART_ACCOUNT_REQUIRED',
      500,
    );
  }
  return resolved;
}

/** Attach payment_channel + chart_account_id to every validated row. */
async function finalizeTreasuryRows(
  trx: TreasuryTransactionExecutor,
  entries: ValidatedTreasuryEntry[],
): Promise<Array<Insertable<TreasuryTransactionTable>>> {
  const probe = await probeTreasurySchema(trx);
  const resolvedByKey = new Map<string, number>();
  const rows: Array<Insertable<TreasuryTransactionTable>> = [];
  for (const entry of entries) {
    let chartAccountId = entry.chartAccountId;
    // Resolution is mandatory only where the column exists (every
    // migrated schema); a pre-0368 minimal harness schema has nowhere
    // to store the chart leg, so it is not resolved there.
    if (chartAccountId == null && probe.hasChartAccountId) {
      const key = `${entry.tenantId}:${entry.paymentChannel === 'cash' ? 'cash' : 'bank'}`;
      if (!resolvedByKey.has(key)) {
        resolvedByKey.set(key, await resolveChartAccountId(trx, probe, entry.tenantId, entry.paymentChannel));
      }
      chartAccountId = resolvedByKey.get(key)!;
    }
    rows.push({
      ...entry.row,
      ...(probe.hasPaymentChannel ? { payment_channel: entry.paymentChannel } : {}),
      ...(probe.hasChartAccountId ? { chart_account_id: chartAccountId } : {}),
      ...(probe.hasCashierShiftId && entry.cashierShiftId != null ? { cashier_shift_id: entry.cashierShiftId } : {}),
    } as Insertable<TreasuryTransactionTable>);
  }
  return rows;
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
  const validated = validateAndBuildRow(params);
  const rows = await finalizeTreasuryRows(trx, [validated]);
  const { amount } = validated;
  const res = await executeTreasuryInsert(trx, rows, Boolean(options?.returningId));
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
  await executeTreasuryInsert(trx, await finalizeTreasuryRows(trx, normalized), false);
  return { amounts: normalized.map((item) => item.amount) };
}
