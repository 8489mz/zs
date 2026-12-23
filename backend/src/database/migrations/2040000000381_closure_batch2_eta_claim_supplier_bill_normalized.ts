import { sql, type Kysely } from 'kysely';

/**
 * 0381 — final closure batch 2/2 schema.
 *
 * A2: sales.eta_claim_owner_token / eta_claimed_at stamp the one
 * ETA submission attempt that owns the 'submitting' claim; only
 * that token may finalize or restore the invoice. Nullable: legacy
 * rows (including any pre-migration 'submitting' row with no
 * token) are treated as stale claims and parked in manual_review
 * by the service, never auto-resent.
 *
 * P1: supplier_bills.normalized_invoice_number carries the
 * trim/spaces/case-normalized supplier invoice number under a
 * unique constraint (tenant_id, supplier_id,
 * normalized_invoice_number); NULL normalized forms stay
 * distinct, so legacy duplicates with NULL never collide (the
 * constraint form also avoids a non-concurrent index build,
 * which post-0373 migrations must not introduce). Backfill is
 * production-safe with old data: the first
 * bill (lowest id) per (tenant, supplier, normalized) keeps the
 * normalized form; later legacy duplicates keep their raw
 * supplier_invoice_no untouched and get NULL normalized, so the
 * constraint builds without deleting or rewriting any bill. The
 * service pre-check matches the raw column too, so a new bill
 * duplicating a legacy duplicate is still refused.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE sales ADD COLUMN IF NOT EXISTS eta_claim_owner_token uuid NULL`.execute(db);
  await sql`ALTER TABLE sales ADD COLUMN IF NOT EXISTS eta_claimed_at timestamptz NULL`.execute(db);
  await sql`
    ALTER TABLE supplier_bills
      ADD COLUMN IF NOT EXISTS normalized_invoice_number text NULL
  `.execute(db);
  await sql`
    WITH normalized AS (
      SELECT id,
             UPPER(REGEXP_REPLACE(TRIM(supplier_invoice_no), '\\s+', ' ', 'g')) AS normalized_value,
             ROW_NUMBER() OVER (
               PARTITION BY tenant_id, supplier_id,
                 UPPER(REGEXP_REPLACE(TRIM(supplier_invoice_no), '\\s+', ' ', 'g'))
               ORDER BY id
             ) AS rn
      FROM supplier_bills
      WHERE supplier_invoice_no IS NOT NULL
        AND TRIM(supplier_invoice_no) <> ''
    )
    UPDATE supplier_bills b
    SET normalized_invoice_number = n.normalized_value
    FROM normalized n
    WHERE b.id = n.id AND n.rn = 1
      AND b.normalized_invoice_number IS NULL
  `.execute(db);
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'supplier_bills_tenant_supplier_normalized_invoice_uq'
      ) THEN
        ALTER TABLE supplier_bills
          ADD CONSTRAINT supplier_bills_tenant_supplier_normalized_invoice_uq
          UNIQUE (tenant_id, supplier_id, normalized_invoice_number);
      END IF;
    END $$
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE supplier_bills DROP CONSTRAINT IF EXISTS supplier_bills_tenant_supplier_normalized_invoice_uq`.execute(
    db,
  );
  await sql`ALTER TABLE supplier_bills DROP COLUMN IF EXISTS normalized_invoice_number`.execute(db);
  await sql`ALTER TABLE sales DROP COLUMN IF EXISTS eta_claimed_at`.execute(db);
  await sql`ALTER TABLE sales DROP COLUMN IF EXISTS eta_claim_owner_token`.execute(db);
}
