import type { Kysely, Transaction } from '../../database/kysely';
import { AppError } from '../errors/app-error';

/**
 * Core Pack 2 Axis 1 — central batch writer for the two batch ledgers
 * (`inventory_batches` + `pharmacy_batches`).
 *
 * Every business write into either table MUST flow through this module
 * (enforced by `batch-ledger-writer.guard.spec.ts`, a shrink-only ratchet:
 * the pinned exception list may only lose entries, never gain them).
 * Reads (selectFrom) stay at call sites — FEFO candidate selection, locks
 * and allocation arithmetic are path-specific; only the write itself is
 * centralized, so converted paths keep their exact quantities, statuses,
 * rounding and timestamps.
 *
 * Lives under `common/utils` (non-module shared layer, like
 * `stock-movement-writer.ts` / `cashier-shift-writer.ts`) so sales,
 * purchases, returns, inventory, delivery-reps and pharmacy can all write
 * without new cross-module edges.
 *
 * Fail-closed invariants:
 * - Executor must be a valid Kysely / Transaction handle.
 * - Table must be one of the two batch ledgers (dynamic names included —
 *   callers passing a variable get the same whitelist check at runtime).
 * - `tenantId` must be a non-empty string; row `id`(s) positive integers.
 * - A `quantity` being written must be finite and >= 0 (migration 0363
 *   already forbids negative batch quantity at the DB; rejecting here
 *   names the problem before the constraint fires).
 * - Identity columns (`id`, `tenant_id`) may never be mutated by an update.
 * - Inserts must carry a non-empty `tenant_id`.
 */

export type BatchLedgerTable = 'inventory_batches' | 'pharmacy_batches';
// `any` schema: several call sites hold the trx as Kysely<Record<...>> for
// the dynamic-table paths; the runtime executor/table checks below are the
// fail-closed gate, not the schema type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BatchLedgerExecutor = Kysely<any> | Transaction<any>;
export type BatchRowValues = Record<string, unknown>;

const BATCH_TABLES: ReadonlySet<string> = new Set(['inventory_batches', 'pharmacy_batches']);

function assertExecutor(trx: BatchLedgerExecutor): any {
  if (!trx || typeof (trx as any).insertInto !== 'function' || typeof (trx as any).executeQuery !== 'function') {
    throw new AppError(
      'Batch ledger write requires a valid database transaction executor',
      'BATCH_LEDGER_EXECUTOR_REQUIRED',
      500,
    );
  }
  return trx as any;
}

function assertTable(table: BatchLedgerTable): BatchLedgerTable {
  if (!BATCH_TABLES.has(table)) {
    throw new AppError(`Unknown batch ledger table: ${String(table)}`, 'BATCH_LEDGER_TABLE_INVALID', 500);
  }
  return table;
}

function assertTenantId(tenantId: string): string {
  const clean = String(tenantId ?? '').trim();
  if (!clean) {
    throw new AppError('Batch ledger write requires a non-empty tenantId', 'TENANT_SCOPE_REQUIRED', 500);
  }
  return clean;
}

function assertRowId(id: number): number {
  const clean = Number(id);
  if (!Number.isInteger(clean) || clean <= 0) {
    throw new AppError(
      `Batch ledger write requires a positive integer row id, got ${String(id)}`,
      'BATCH_LEDGER_ID_INVALID',
      500,
    );
  }
  return clean;
}

function assertQuantity(values: BatchRowValues): void {
  if (!('quantity' in values) || values.quantity == null) return;
  const qty = Number(values.quantity);
  if (!Number.isFinite(qty) || qty < 0) {
    throw new AppError(
      `Batch quantity must be finite and >= 0, got ${String(values.quantity)}`,
      'BATCH_LEDGER_QUANTITY_INVALID',
      500,
    );
  }
}

function assertUpdateSet(set: BatchRowValues): BatchRowValues {
  if (!set || typeof set !== 'object' || Object.keys(set).length === 0) {
    throw new AppError('Batch ledger update requires a non-empty set', 'BATCH_LEDGER_SET_REQUIRED', 500);
  }
  if ('id' in set || 'tenant_id' in set) {
    throw new AppError('Batch ledger update may not mutate id/tenant_id', 'BATCH_LEDGER_IDENTITY_MUTATION', 500);
  }
  assertQuantity(set);
  return set;
}

function assertInsertValues(values: BatchRowValues): BatchRowValues {
  if (!values || typeof values !== 'object' || Object.keys(values).length === 0) {
    throw new AppError('Batch ledger insert requires non-empty values', 'BATCH_LEDGER_VALUES_REQUIRED', 500);
  }
  assertTenantId(values.tenant_id as string);
  assertQuantity(values);
  return values;
}

/** Insert one batch row. Caller supplies the exact column values. */
export async function insertBatchRow(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  values: BatchRowValues,
): Promise<void> {
  await assertExecutor(trx).insertInto(assertTable(table)).values(assertInsertValues(values)).execute();
}

/** Insert one batch row and return its id (transit-batch shape). */
export async function insertBatchRowReturningId(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  values: BatchRowValues,
): Promise<number> {
  const inserted = await assertExecutor(trx)
    .insertInto(assertTable(table))
    .values(assertInsertValues(values))
    .returning('id')
    .executeTakeFirstOrThrow();
  return Number(inserted.id);
}

/** Insert one batch row and return the full stored row. */
export async function insertBatchRowReturningAll<T = Record<string, unknown>>(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  values: BatchRowValues,
): Promise<T> {
  return assertExecutor(trx)
    .insertInto(assertTable(table))
    .values(assertInsertValues(values))
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Update one batch row, always scoped by tenant + id. */
export async function updateBatchRow(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  tenantId: string,
  id: number,
  set: BatchRowValues,
): Promise<void> {
  await assertExecutor(trx)
    .updateTable(assertTable(table))
    .set(assertUpdateSet(set))
    .where('tenant_id', '=', assertTenantId(tenantId))
    .where('id', '=', assertRowId(id))
    .execute();
}

/** Update one batch row (tenant + id scoped) and return the full stored row. */
export async function updateBatchRowReturningAll<T = Record<string, unknown>>(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  tenantId: string,
  id: number,
  set: BatchRowValues,
): Promise<T> {
  return assertExecutor(trx)
    .updateTable(assertTable(table))
    .set(assertUpdateSet(set))
    .where('tenant_id', '=', assertTenantId(tenantId))
    .where('id', '=', assertRowId(id))
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Update several batch rows of one tenant by id list (status sweeps). */
export async function updateBatchRowsByIds(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  tenantId: string,
  ids: number[],
  set: BatchRowValues,
): Promise<void> {
  const cleanIds = (ids ?? []).map(assertRowId);
  if (cleanIds.length === 0) return;
  await assertExecutor(trx)
    .updateTable(assertTable(table))
    .set(assertUpdateSet(set))
    .where('tenant_id', '=', assertTenantId(tenantId))
    .where('id', 'in', cleanIds)
    .execute();
}

/** Delete every batch row of one tenant (demo-data wipe shape). */
export async function deleteTenantBatchRows(
  trx: BatchLedgerExecutor,
  table: BatchLedgerTable,
  tenantId: string,
): Promise<void> {
  await assertExecutor(trx).deleteFrom(assertTable(table)).where('tenant_id', '=', assertTenantId(tenantId)).execute();
}
