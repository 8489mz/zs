/*
 * INV-VAN-OFFLINE-PAYLOAD-PARITY: DB-stable idempotency for the four
 * van offline writes (sale, field collection, field return, load
 * requisition). The client-supplied clientTxId is persisted in a
 * real client_tx_id column (migration 2040000000361; the collection
 * column already existed since 2040000000268) and the DATABASE is
 * the authority on a retry: the in-memory recent-result caches and
 * the legacy [tx:clientTxId] note tag are only fast paths / legacy
 * fallbacks, never the sole record. A retry with the same
 * clientTxId returns the original row's response and writes
 * nothing twice (no second invoice, stock move, journal, payment,
 * return, or permit).
 *
 * Scope, per table:
 * - sales: (tenant_id, client_tx_id) partial unique — one offline
 *   sale identity per tenant, whichever trip the retry lands on.
 * - van_field_returns: (tenant_id, client_tx_id) partial unique.
 * - van_load_requisitions: (tenant_id, client_tx_id) partial
 *   unique. A multi-warehouse submit creates one permit per
 *   warehouse; only the FIRST permit carries the client_tx_id
 *   (the rest store NULL), so the unique index holds and a retry
 *   replays the first permit.
 * - customer_payments (field collection): (tenant_id,
 *   client_tx_id) partial unique, unified with the other three
 *   (owner decision 2026-12-17, superseding the B8 trip scope):
 *   the client generates a real UUID per operation, so one key
 *   is one collection per tenant whichever trip a retry lands
 *   on. The in-transaction check still runs under the trip row
 *   lock, and the unique index backstops cross-trip races.
 *
 * Every lookup is gated on a present clientTxId by its caller, and
 * every insert spreads client_tx_id only when one was sent, so a
 * keyless online write is byte-identical to before.
 */

export function isUniqueViolation(err: unknown): boolean {
  return Boolean(err) && typeof err === 'object' && (err as { code?: unknown }).code === '23505';
}

export async function findSaleByClientTxId(db: any, tenantId: string, clientTxId: string): Promise<any | null> {
  const byColumn = await db
    .selectFrom('sales')
    .select(['id', 'doc_no', 'total', 'payment_type'])
    .where('tenant_id', '=', tenantId)
    .where('client_tx_id', '=', clientTxId)
    .executeTakeFirst();
  if (byColumn) return byColumn;
  // Legacy fallback: rows written before migration 2040000000361
  // whose [tx:...] note tag the backfill could not parse. The
  // column above is the authority for every row written since.
  const byNote = await db
    .selectFrom('sales')
    .select(['id', 'doc_no', 'total', 'payment_type'])
    .where('tenant_id', '=', tenantId)
    .where('note', 'like', `%[tx:${clientTxId}]%`)
    .executeTakeFirst();
  return byNote ?? null;
}

export async function findFieldReturnByClientTxId(
  db: any,
  tenantId: string,
  clientTxId: string,
): Promise<any | null> {
  const row = await db
    .selectFrom('van_field_returns')
    .select(['id', 'doc_no', 'status', 'total_amount'])
    .where('tenant_id', '=', tenantId)
    .where('client_tx_id', '=', clientTxId)
    .executeTakeFirst();
  return row ?? null;
}

export async function findLoadRequisitionByClientTxId(
  db: any,
  tenantId: string,
  clientTxId: string,
): Promise<any | null> {
  const row = await db
    .selectFrom('van_load_requisitions')
    .select(['id', 'doc_no', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('client_tx_id', '=', clientTxId)
    .executeTakeFirst();
  return row ?? null;
}

export async function findFieldCollectionByClientTxId(
  db: any,
  tenantId: string,
  clientTxId: string,
): Promise<any | null> {
  const row = await db
    .selectFrom('customer_payments')
    .select(['id', 'amount', 'note', 'customer_id', 'van_trip_id'])
    .where('tenant_id', '=', tenantId)
    .where('client_tx_id', '=', clientTxId)
    .executeTakeFirst();
  return row ?? null;
}
