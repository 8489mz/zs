import { sql, type Kysely } from 'kysely';

/**
 * 0383 — van non-cash transfers under accountant review (Neon
 * review item 3, owner direction 2026-12-24).
 *
 * A card / wallet / InstaPay / bank-transfer amount recorded by a
 * van rep (field sale or field collection) must not close as
 * confirmed collected in the rep's custody until an accountant
 * matches it against the bank/wallet statement. The sale and the
 * collection themselves are never blocked and the transfer
 * reference stays optional; the customer's balance still drops at
 * collection time (the customer has paid). What stays open is the
 * bank-confirmation side: new non-cash van rows are stamped
 * transfer_review_status='pending_review' and an accountant
 * confirms each one (status='confirmed' with reviewer + time)
 * from the van admin transfer-reviews queue. Cash and credit rows
 * keep NULL — there is nothing to match. Historical rows keep NULL
 * too (they closed under the old rule; no backfill, prospective
 * only).
 *
 * Columns only, forward-only and idempotent: IF NOT EXISTS
 * everywhere, all new columns nullable, no index build and no
 * data rewrite of existing rows.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE sales ADD COLUMN IF NOT EXISTS transfer_review_status varchar(32) NULL`.execute(db);
  await sql`ALTER TABLE sales ADD COLUMN IF NOT EXISTS transfer_reviewed_by bigint NULL`.execute(db);
  await sql`ALTER TABLE sales ADD COLUMN IF NOT EXISTS transfer_reviewed_at timestamptz NULL`.execute(db);
  await sql`ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS transfer_review_status varchar(32) NULL`.execute(db);
  await sql`ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS transfer_reviewed_by bigint NULL`.execute(db);
  await sql`ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS transfer_reviewed_at timestamptz NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE customer_payments DROP COLUMN IF EXISTS transfer_reviewed_at`.execute(db);
  await sql`ALTER TABLE customer_payments DROP COLUMN IF EXISTS transfer_reviewed_by`.execute(db);
  await sql`ALTER TABLE customer_payments DROP COLUMN IF EXISTS transfer_review_status`.execute(db);
  await sql`ALTER TABLE sales DROP COLUMN IF EXISTS transfer_reviewed_at`.execute(db);
  await sql`ALTER TABLE sales DROP COLUMN IF EXISTS transfer_reviewed_by`.execute(db);
  await sql`ALTER TABLE sales DROP COLUMN IF EXISTS transfer_review_status`.execute(db);
}
