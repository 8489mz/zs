import { sql, type Kysely } from 'kysely';

/**
 * 0390 — van late discount adjustments (client order 2026-12-26).
 *
 * The rep could not apply the agreed discount (cap blocked it),
 * issued the invoice at full price and collected less cash, so the
 * drawer showed a shortage that was really a missed discount. A
 * posted invoice is never edited: the supervisor grants the missed
 * discount after the sale as its own linked document. This table
 * is that document — amount split by the leg it relieves (cash
 * custody / customer credit / electronic), mandatory reason,
 * approving supervisor, journal link, and the clientTxId that
 * makes a retry return the first document instead of posting
 * twice. Idempotent.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS van_late_discounts (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text,
      sale_id bigint NOT NULL,
      van_trip_id bigint NOT NULL,
      rep_id bigint,
      customer_id bigint,
      amount numeric NOT NULL CHECK (amount > 0),
      cash_amount numeric NOT NULL DEFAULT 0 CHECK (cash_amount >= 0),
      credit_amount numeric NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
      electronic_amount numeric NOT NULL DEFAULT 0 CHECK (electronic_amount >= 0),
      reason text NOT NULL,
      approved_by bigint,
      journal_entry_id bigint,
      client_tx_id text,
      created_at timestamptz NOT NULL DEFAULT NOW()
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_van_late_discounts_client_tx
      ON van_late_discounts (tenant_id, client_tx_id)
      WHERE client_tx_id IS NOT NULL
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_late_discounts_sale
      ON van_late_discounts (tenant_id, sale_id)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_late_discounts_trip
      ON van_late_discounts (tenant_id, van_trip_id)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS van_late_discounts`.execute(db);
}

export const migration = { up, down };
