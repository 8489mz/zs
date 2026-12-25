import { sql, type Kysely } from 'kysely';

/**
 * 0385 — optional customer tag on a van load requisition
 * (owner order 2026-12-25).
 *
 * A rep may request load items FOR a specific customer. The tag is
 * optional (NULL = general van stock), the supervisor sees it on
 * the requisition, and once dispatched the customer card shows a
 * loaded-for-you badge; the rep opens it as a pre-order draft,
 * edits add/remove, then issues/prints the invoice from the normal
 * sale flow. Column only, forward-only, idempotent, nullable, no
 * backfill of historical rows.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE van_load_requisitions ADD COLUMN IF NOT EXISTS customer_id bigint NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE van_load_requisitions DROP COLUMN IF EXISTS customer_id`.execute(db);
}
