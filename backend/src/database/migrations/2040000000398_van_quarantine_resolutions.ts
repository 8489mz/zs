import { sql, type Kysely } from 'kysely';

/**
 * 0398 — INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION.
 *
 * A quarantined offline collection that was already recorded (or
 * supervisor-approved as a genuine second payment) gets ONE
 * resolution row: UNIQUE(tenant_id, client_tx_id) makes the close
 * idempotent at the database level, UNIQUE(tenant_id,
 * matched_payment_id) stops two offline copies closing against the
 * same recorded twin. The row stores the offline doc number, the
 * matched receipt, the reason and the named authorizer — the audit
 * trail survives even if the phone is wiped.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS van_quarantine_resolutions (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT,
      client_tx_id TEXT NOT NULL,
      offline_doc_no TEXT,
      rep_id BIGINT,
      customer_id BIGINT,
      amount NUMERIC(14,2) NOT NULL,
      payment_channel TEXT,
      resolution TEXT NOT NULL,
      matched_payment_id BIGINT,
      matched_receipt_no TEXT,
      reason TEXT NOT NULL,
      authorized_by_id BIGINT,
      authorized_by_name TEXT,
      status TEXT NOT NULL DEFAULT 'pending_admin_review',
      reviewed_by_id BIGINT,
      reviewed_at TIMESTAMPTZ,
      review_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_van_quarantine_resolutions_client_tx UNIQUE (tenant_id, client_tx_id),
      CONSTRAINT uq_van_quarantine_resolutions_matched UNIQUE (tenant_id, matched_payment_id)
    )
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS van_quarantine_resolutions`.execute(db);
}
