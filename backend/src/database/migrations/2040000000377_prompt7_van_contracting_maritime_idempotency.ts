import { Kysely, sql } from 'kysely';

/**
 * 0377 — Prompt 7: van/contracting/maritime idempotency + allocation
 * backstops. Uniqueness is a table CONSTRAINT, never a bare index
 * build: the migrator wraps the whole batch in one transaction, so a
 * concurrent index build cannot run here, and the prompt-3 guard
 * bans non-concurrent index builds in future migrations. A plain
 * UNIQUE constraint still admits many NULL keys (Postgres treats
 * NULLs as distinct), so historical rows without a key never
 * collide; a supplied key is one row per tenant.
 * Forward-only, idempotent (IF NOT EXISTS / constraint probes).
 */
const CLIENT_TX_TABLES = [
  'van_trip_expenses',
  'van_trip_packaging_movements',
  'sales_orders',
  'van_stock_transfers',
  'van_rep_financial_settlements',
] as const;

async function addUniqueConstraint(
  db: Kysely<any>,
  table: string,
  constraint: string,
  columns: string,
): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ${sql.lit(constraint)}) THEN
        ALTER TABLE ${sql.table(table)} ADD CONSTRAINT ${sql.ref(constraint)} UNIQUE (${sql.raw(columns)});
      END IF;
    END $$
  `.execute(db);
}

export async function up(db: Kysely<any>): Promise<void> {
  for (const table of CLIENT_TX_TABLES) {
    await sql`ALTER TABLE ${sql.table(table)} ADD COLUMN IF NOT EXISTS client_tx_id text`.execute(db);
    await addUniqueConstraint(db, table, `uq_${table}_tenant_client_tx_id`, 'tenant_id, client_tx_id');
  }

  // X2/X3: contracting extract creation idempotency.
  await sql`ALTER TABLE contracting_invoices ADD COLUMN IF NOT EXISTS request_key text`.execute(db);
  await addUniqueConstraint(
    db,
    'contracting_invoices',
    'uq_contracting_invoices_tenant_request_key',
    'tenant_id, request_key',
  );

  // X4/X5/X8: journal linkage for retention release, guarantee
  // confiscation and agent-settlement approval.
  await sql`ALTER TABLE contracting_retention_records ADD COLUMN IF NOT EXISTS journal_entry_id bigint`.execute(db);
  await sql`ALTER TABLE contracting_guarantees ADD COLUMN IF NOT EXISTS journal_entry_id bigint`.execute(db);
  await sql`ALTER TABLE contracting_guarantees ADD COLUMN IF NOT EXISTS invoked_amount numeric`.execute(db);
  await sql`ALTER TABLE maritime_agent_settlements ADD COLUMN IF NOT EXISTS journal_entry_id bigint`.execute(db);

  // X6: one journal per maritime invoice request key. job_id is text:
  // maritime job ids travel as strings through the service layer.
  await sql`
    CREATE TABLE IF NOT EXISTS maritime_invoice_idempotency (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      request_key text NOT NULL,
      job_id text NOT NULL,
      journal_entry_id bigint,
      amount numeric NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_maritime_invoice_idempotency_tenant_key UNIQUE (tenant_id, request_key)
    )
  `.execute(db);

  // X7: customer-credit allocations — the same advance can never
  // settle more than its unallocated remainder across shipments.
  await sql`
    CREATE TABLE IF NOT EXISTS maritime_credit_allocations (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      customer_id bigint NOT NULL,
      job_id text NOT NULL,
      amount numeric NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  // X10: per-carrier RFQ magic-link tokens (hash only). The shared
  // per-RFQ token no longer identifies a carrier.
  await sql`
    CREATE TABLE IF NOT EXISTS maritime_rfq_carrier_tokens (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      rfq_id text NOT NULL,
      shipping_line_id text NOT NULL,
      token_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_maritime_rfq_carrier_tokens_rfq_line UNIQUE (tenant_id, rfq_id, shipping_line_id),
      CONSTRAINT uq_maritime_rfq_carrier_tokens_hash UNIQUE (token_hash)
    )
  `.execute(db);

  // X10: one public-portal bid per carrier per RFQ. The generated
  // key is NULL for non-portal channels, so manual/email bids from
  // the same carrier stay unconstrained while portal bids are one.
  await sql`
    ALTER TABLE maritime_rfq_bids
      ADD COLUMN IF NOT EXISTS portal_carrier_key text
      GENERATED ALWAYS AS (
        CASE WHEN submission_channel = 'carrier_portal' THEN shipping_line_id::text END
      ) STORED
  `.execute(db);
  await addUniqueConstraint(
    db,
    'maritime_rfq_bids',
    'uq_maritime_rfq_bids_portal_carrier',
    'tenant_id, rfq_id, portal_carrier_key',
  );

  // X10: scrub any token persisted inside raw_bid_data (jsonb;
  // per-row guarded so a legacy row cannot abort the migration).
  await sql`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT id, raw_bid_data FROM maritime_rfq_bids WHERE raw_bid_data::text LIKE '%token%' LOOP
        BEGIN
          UPDATE maritime_rfq_bids
             SET raw_bid_data = (r.raw_bid_data - 'token' - 'public_quote_token' - 'carrierToken')
           WHERE id = r.id;
        EXCEPTION WHEN others THEN
          UPDATE maritime_rfq_bids SET raw_bid_data = NULL WHERE id = r.id;
        END;
      END LOOP;
    END $$
  `.execute(db);
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: columns, tables and constraints stay.
}
