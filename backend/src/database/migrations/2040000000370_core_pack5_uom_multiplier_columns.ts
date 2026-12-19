import { sql, type Kysely } from 'kysely';

/**
 * 0370 — Core Pack 5 Axis 2 UOM single authority
 * (INV-CORE5-UOM-MULTIPLIER-COLUMNS).
 *
 * purchase_order_items and goods_receipt_lines never had a
 * unit_multiplier column: a PO ordered in cartons and a GRN received
 * in cartons both silently read as base pieces on every downstream
 * formula (receipt progress, GRN bill base qty, reorder). purchase_items
 * and sale_items already carry NUMERIC(14,6) NOT NULL DEFAULT 1; this
 * brings the PO/GRN lines to the same shape. Existing rows default to
 * 1 — exactly how every formula already read them — so no posted
 * quantity changes meaning. Forward-only; down() is a no-op because
 * dropping the column would re-break carton documents written after
 * this migration.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE purchase_order_items
      ADD COLUMN IF NOT EXISTS unit_multiplier NUMERIC(14,6) NOT NULL DEFAULT 1
  `.execute(db);
  await sql`
    ALTER TABLE goods_receipt_lines
      ADD COLUMN IF NOT EXISTS unit_multiplier NUMERIC(14,6) NOT NULL DEFAULT 1
  `.execute(db);
  // A non-positive multiplier can only be corrupt data; reject new
  // writes without validating legacy rows at deploy time.
  for (const table of ['purchase_order_items', 'goods_receipt_lines']) {
    const constraint = `${table}_unit_multiplier_positive`;
    const { rows } = await sql<{ exists: boolean }>`
      select exists(
        select 1 from pg_constraint where conname = ${constraint}
      ) as exists
    `.execute(db);
    if (!rows[0]?.exists) {
      await sql
        .raw(`ALTER TABLE "${table}" ADD CONSTRAINT "${constraint}" CHECK (unit_multiplier > 0) NOT VALID`)
        .execute(db);
    }
  }
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: see header.
}
export const migration = { up, down };
