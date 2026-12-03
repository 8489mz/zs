import { type Migration, sql } from 'kysely';

/*
 * 0352 — van store visits: persist the unmapped-shop geofence flag
 * (INV-VAN-GEOFENCE-NO-COORDS).
 *
 * GROUNDING (live supervisor sweep 2026-12-03): a shop with NO
 * coordinates showed geofence "مطابق (0م)". The engine returned
 * isValid:true at distance 0 for unmapped shops, and the visit row
 * stored only is_geofence_valid + geofence_distance_meters — the
 * isUnmappedCustomer flag was computed and then dropped, so the
 * history read had no way to tell "verified at the shop" apart
 * from "never checked".
 *
 * WHAT THIS DOES:
 * 1. ADD COLUMN is_unmapped_customer boolean NOT NULL DEFAULT false
 *    (fail-closed default: a row written without the flag reads as
 *    mapped, never as silently unmapped).
 * 2. ALTER COLUMN geofence_distance_meters DROP NOT NULL so the
 *    engine's null (no distance exists for an unmapped shop) can be
 *    stored honestly instead of being coerced back to 0.
 * Prospective only: existing rows are NOT relabelled — a stored
 * valid/0 row cannot tell a genuine 0m check-in from an unmapped
 * shop, so no backfill guesses. New rows carry the flag.
 */

export async function up(db: any): Promise<void> {
  await sql`ALTER TABLE van_store_visits ADD COLUMN IF NOT EXISTS is_unmapped_customer boolean NOT NULL DEFAULT false`.execute(
    db,
  );
  await sql`ALTER TABLE van_store_visits ALTER COLUMN geofence_distance_meters DROP NOT NULL`.execute(db);
}

export async function down(db: any): Promise<void> {
  await sql`UPDATE van_store_visits SET geofence_distance_meters = 0 WHERE geofence_distance_meters IS NULL`.execute(
    db,
  );
  await sql`ALTER TABLE van_store_visits ALTER COLUMN geofence_distance_meters SET NOT NULL`.execute(db);
  await sql`ALTER TABLE van_store_visits DROP COLUMN IF EXISTS is_unmapped_customer`.execute(db);
}

export const migration: Migration = { up, down };
