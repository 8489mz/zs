import { Kysely, sql } from 'kysely';

/**
 * 0376 — Prompt 6 [P1, P16]: supplier-bill invoice number + explicit
 * unlimited-credit flag.
 *
 * P1: non-stock supplier bills gain `supplier_invoice_no` so the same
 * supplier invoice cannot be entered twice for one supplier. Nullable:
 * bills without a supplier invoice number stay allowed; the service
 * duplicate-checks only a supplied number (normalised trim/upper).
 *
 * P16: `credit_limit = 0` used to mean unlimited credit silently.
 * `customers.credit_unlimited` makes that an explicit flag. Existing
 * customers with credit_limit = 0 are backfilled to credit_unlimited
 * = true so nobody's live behaviour changes overnight; new customers
 * default to false, so a zero limit means no credit unless the flag
 * is set deliberately. Forward-only, idempotent.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE supplier_bills
      ADD COLUMN IF NOT EXISTS supplier_invoice_no text
  `.execute(db);
  await sql`
    ALTER TABLE customers
      ADD COLUMN IF NOT EXISTS credit_unlimited boolean NOT NULL DEFAULT false
  `.execute(db);
  await sql`
    UPDATE customers
       SET credit_unlimited = true
     WHERE COALESCE(credit_limit, 0) <= 0
       AND credit_unlimited = false
  `.execute(db);
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: columns and the backfill stay.
}
