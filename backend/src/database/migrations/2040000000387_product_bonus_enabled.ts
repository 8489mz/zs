import { sql, type Kysely } from 'kysely';

/**
 * 0387 — per-item van bonus permission (owner order 2026-12-25).
 *
 * products.bonus_enabled: the admin/supervisor dashboard toggle that
 * allows a van rep to mark this item as bonus. Default FALSE for
 * every existing and new item: the rep cart shows the +بونص button
 * only on enabled items, and the field-sale writer refuses a manual
 * bonus line on a non-enabled item. The flag is permission/visibility
 * only — the BOGO promotion entitlement still binds the bonus qty.
 * Additive, idempotent, no backfill.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS bonus_enabled BOOLEAN NOT NULL DEFAULT FALSE`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE products DROP COLUMN IF EXISTS bonus_enabled`.execute(db);
}

export const migration = { up, down };
