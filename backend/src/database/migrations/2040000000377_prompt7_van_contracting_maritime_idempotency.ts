import { Kysely, sql } from 'kysely';

/**
 * 0377 — Prompt 7: van/contracting/maritime idempotency + allocation
 * backstops. Partial UNIQUE indexes (0361 pattern): NULL keys on
 * historical rows never collide; a supplied key is one row per tenant.
 * Forward-only, idempotent (IF NOT EXISTS throughout).
 */
const CLIENT_TX_TABLES = [
  'van_trip_expenses',
  'van_trip_packaging_movements',
  'sales_orders',
  'van_stock_transfers',
  'van_rep_financial_settlements',
] as const;

export async function up(db: Kysely<any>): Promise<void> {
  for (const table of CLIENT_TX_TABLES) {
    await sql`ALTER TABLE ${sql.table(table)} ADD COLUMN IF NOT EXISTS client_tx_id text`.execute(db);
    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref(`uq_${table}_tenant_client_tx_id`)}
      ON ${sql.table(table)} (tenant_id, client_tx_id)
      WHERE client_tx_id IS NOT NULL
    `.execute(db);
  }

  // X2/X3: contracting extract creation idempotency.
  await sql`ALTER TABLE contracting_invoices ADD COLUMN IF NOT EXISTS request_key text`.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_contracting_invoices_tenant_request_key
    ON contracting_invoices (tenant_id, request_key)
    WHERE request_key IS NOT NULL
  `.execute(db);

  // X4/X5/X8: journal linkage for retention release, guarantee
  // confiscation and agent-settlement approval.
  await sql`ALTER TABLE contracting_retention_records ADD COLUMN IF NOT EXISTS journal_entry_id bigint`.execute(db);
  await sql`ALTER TABLE contracting_guarantees ADD COLUMN IF NOT EXISTS journal_entry_id bigint`.execute(db);
  await sql`ALTER TABLE contracting_guarantees ADD COLUMN IF NOT EXISTS invoked_amount numeric`.execute(db);
  await sql`ALTER TABLE maritime_agent_settlements ADD COLUMN IF NOT EXISTS journal_entry_id bigint`.execute(db);

  // X6: one journal per maritime invoice request key.
  await sql`
    CREATE TABLE IF NOT EXISTS maritime_invoice_idempotency (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      request_key text NOT NULL,
      job_id bigint NOT NULL,
      journal_entry_id bigint,
      amount numeric NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_maritime_invoice_idempotency_tenant_key
    ON maritime_invoice_idempotency (tenant_id, request_key)
  `.execute(db);

  // X7: customer-credit allocations — the same advance can never
  // settle more than its unallocated remainder across shipments.
  await sql`
    CREATE TABLE IF NOT EXISTS maritime_credit_allocations (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      customer_id bigint NOT NULL,
      job_id bigint NOT NULL,
      amount numeric NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_maritime_credit_allocations_customer
    ON maritime_credit_allocations (tenant_id, customer_id)
  `.execute(db);

  // X10: per-carrier RFQ magic-link tokens (hash only). The shared
  // per-RFQ token no longer identifies a carrier.
  await sql`
    CREATE TABLE IF NOT EXISTS maritime_rfq_carrier_tokens (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      rfq_id bigint NOT NULL,
      shipping_line_id bigint NOT NULL,
      token_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_maritime_rfq_carrier_tokens_rfq_line
    ON maritime_rfq_carrier_tokens (tenant_id, rfq_id, shipping_line_id)
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_maritime_rfq_carrier_tokens_hash
    ON maritime_rfq_carrier_tokens (token_hash)
  `.execute(db);

  // X10: one public-portal bid per carrier per RFQ.
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_maritime_rfq_bids_portal_carrier
    ON maritime_rfq_bids (tenant_id, rfq_id, shipping_line_id)
    WHERE shipping_line_id IS NOT NULL AND submission_channel = 'carrier_portal'
  `.execute(db);

  // X10: scrub any token persisted inside raw_bid_data (per-row
  // guarded so a non-JSON legacy row cannot abort the migration).
  await sql`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT id, raw_bid_data FROM maritime_rfq_bids WHERE raw_bid_data LIKE '%token%' LOOP
        BEGIN
          UPDATE maritime_rfq_bids
             SET raw_bid_data = (r.raw_bid_data::jsonb - 'token' - 'public_quote_token' - 'carrierToken')::text
           WHERE id = r.id;
        EXCEPTION WHEN others THEN
          UPDATE maritime_rfq_bids SET raw_bid_data = NULL WHERE id = r.id;
        END;
      END LOOP;
    END $$
  `.execute(db);
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: columns, tables and indexes stay.
}
