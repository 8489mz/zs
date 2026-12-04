import { type Migration, sql } from 'kysely';

/*
 * 0353 — van field collections: store GPS on the payment row
 * (INV-VAN-COLLECTION-GPS).
 *
 * GROUNDING (live supervisor sweep 2026-12-03): voucher #1838 has no
 * GPS. customer_payments has NO gps columns — GPS lives only on the
 * customer_ledger row — so the voucher itself can never show where
 * the collection was taken, even when the rep's device captured
 * coordinates.
 *
 * WHAT THIS DOES:
 * 1. ADD COLUMN gps_lat DOUBLE PRECISION (nullable: a collection
 *    taken with the rep's GPS flag off, or by a legacy unconfigured
 *    rep, honestly stores NULL — never a (0, 0) "no fix" pair).
 * 2. ADD COLUMN gps_lng DOUBLE PRECISION (same rule).
 * The column type matches the ledger row's gps_lat / gps_lng, so a
 * voucher and its ledger row always carry the same precision.
 * Prospective only: existing rows keep NULL — a past collection
 * cannot tell where it was taken, so no backfill guesses.
 */

export async function up(db: any): Promise<void> {
  await sql`ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS gps_lat DOUBLE PRECISION`.execute(db);
  await sql`ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS gps_lng DOUBLE PRECISION`.execute(db);
}

export async function down(db: any): Promise<void> {
  await sql`ALTER TABLE customer_payments DROP COLUMN IF EXISTS gps_lng`.execute(db);
  await sql`ALTER TABLE customer_payments DROP COLUMN IF EXISTS gps_lat`.execute(db);
}

export const migration: Migration = { up, down };
