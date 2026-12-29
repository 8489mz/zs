import { sql, type Kysely } from 'kysely';

/**
 * 0395 — Van shortage traceability, governed transfer corrections & waiver governance.
 *
 * Adds:
 * 1. `van_shortage_resolutions`: immutable history of transfer corrections,
 *    waiver reversals, and review events linked to `van_rep_financial_settlements`.
 *    Enforces partial unique `(tenant_id, normalized_transfer_ref)` so the same
 *    electronic transfer reference can never settle two shortages.
 * 2. Additive nullable governance columns on `van_rep_financial_settlements`
 *    (waiver_reason_code, waiver_evidence_url, resolved_transfer_amount,
 *    under_review_at, under_review_notes, waiver_reversed_at). Zero historical
 *    data mutation; completely idempotent.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS van_shortage_resolutions (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text,
      settlement_item_id bigint NOT NULL,
      trip_id bigint,
      rep_id bigint NOT NULL,
      resolution_kind text NOT NULL,
      amount numeric(14, 3) NOT NULL CHECK (amount > 0),
      transfer_channel text,
      transfer_reference text,
      normalized_transfer_ref text,
      transfer_date timestamptz,
      target_account_id bigint,
      linked_customer_payment_id bigint,
      linked_sale_id bigint,
      linked_customer_id bigint,
      evidence_url text,
      evidence_sha256 text,
      evidence_mime_type text,
      evidence_filename text,
      reason text NOT NULL,
      status text NOT NULL DEFAULT 'posted',
      waiver_reversal_journal_entry_id bigint,
      settlement_journal_entry_id bigint,
      created_by bigint,
      approved_by bigint,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_van_shortage_resolutions_tenant_ref
    ON van_shortage_resolutions (tenant_id, normalized_transfer_ref)
    WHERE status = 'posted' AND normalized_transfer_ref IS NOT NULL AND normalized_transfer_ref <> ''
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_shortage_resolutions_tenant_item
    ON van_shortage_resolutions (tenant_id, settlement_item_id)
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_shortage_resolutions_tenant_trip
    ON van_shortage_resolutions (tenant_id, trip_id)
    WHERE trip_id IS NOT NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_shortage_resolutions_tenant_evidence_sha
    ON van_shortage_resolutions (tenant_id, evidence_sha256)
    WHERE status = 'posted' AND evidence_sha256 IS NOT NULL AND evidence_sha256 <> ''
  `.execute(db);

  await sql`
    ALTER TABLE van_rep_financial_settlements
      ADD COLUMN IF NOT EXISTS waiver_reason_code text,
      ADD COLUMN IF NOT EXISTS waiver_evidence_url text,
      ADD COLUMN IF NOT EXISTS resolved_transfer_amount numeric(14, 3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS under_review_at timestamptz,
      ADD COLUMN IF NOT EXISTS under_review_notes text,
      ADD COLUMN IF NOT EXISTS waiver_reversed_at timestamptz
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS van_shortage_resolutions`.execute(db);
  await sql`
    ALTER TABLE van_rep_financial_settlements
      DROP COLUMN IF EXISTS waiver_reason_code,
      DROP COLUMN IF EXISTS waiver_evidence_url,
      DROP COLUMN IF EXISTS resolved_transfer_amount,
      DROP COLUMN IF EXISTS under_review_at,
      DROP COLUMN IF EXISTS under_review_notes,
      DROP COLUMN IF EXISTS waiver_reversed_at
  `.execute(db);
}

export const migration = { up, down };
