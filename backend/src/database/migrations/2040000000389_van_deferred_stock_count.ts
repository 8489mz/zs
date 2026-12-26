import { sql, type Kysely } from 'kysely';

/**
 * 0389 — deferred van stock count (client order 2026-12-26).
 *
 * The rep may close the day on cash alone while the remaining goods
 * stay in the vehicle; the physical count happens next morning
 * before any new load. The settled trip carries the deferral stamp,
 * the book snapshot the morning count is reconciled against, and
 * the resolution stamp. Idempotent.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE van_sales_trips ADD COLUMN IF NOT EXISTS stock_count_deferred_at timestamptz`.execute(db);
  await sql`ALTER TABLE van_sales_trips ADD COLUMN IF NOT EXISTS stock_count_snapshot jsonb`.execute(db);
  await sql`ALTER TABLE van_sales_trips ADD COLUMN IF NOT EXISTS stock_count_resolved_at timestamptz`.execute(db);
  await sql`ALTER TABLE van_sales_trips ADD COLUMN IF NOT EXISTS stock_count_resolved_by integer`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE van_sales_trips DROP COLUMN IF EXISTS stock_count_resolved_by`.execute(db);
  await sql`ALTER TABLE van_sales_trips DROP COLUMN IF EXISTS stock_count_resolved_at`.execute(db);
  await sql`ALTER TABLE van_sales_trips DROP COLUMN IF EXISTS stock_count_snapshot`.execute(db);
  await sql`ALTER TABLE van_sales_trips DROP COLUMN IF EXISTS stock_count_deferred_at`.execute(db);
}

export const migration = { up, down };
