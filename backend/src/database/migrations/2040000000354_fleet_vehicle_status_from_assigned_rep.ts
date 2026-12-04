import { type Migration, sql } from 'kysely';

/*
 * 0354 — fleet vehicle status derived from the assigned rep
 * (INV-VAN-FLEET-STATUS-DERIVED).
 *
 * GROUNDING (live supervisor sweep 2026-12-03): the fleet KPI, the
 * row badge and the drivers dialog disagreed because
 * fleet_vehicles.status and assigned_rep_id were independent columns
 * and the vehicle form's status won — a vehicle with a rep could sit
 * at "available" while the KPI counted it assigned and the drivers
 * dialog claimed no driver was assigned. The backend now derives the
 * assignment states from assigned_rep_id (a rep means 'assigned',
 * no rep means 'available'); 'maintenance'/'retired' stay explicit
 * lifecycle states.
 *
 * WHAT THIS DOES (data backfill only, no schema change):
 * 1. status 'available' + a rep assigned -> 'assigned'.
 * 2. status 'assigned' + no rep assigned -> 'available'.
 * 'maintenance'/'retired' rows are untouched: a lifecycle state is
 * not a contradiction, it survives rep changes by design.
 *
 * Prospective only: the backfill repairs the stored contradiction;
 * the derivation in the fleet slices keeps new writes consistent.
 * Down is a no-op: the pre-backfill contradiction cannot be
 * reconstructed (which rows were wrong is exactly what this
 * migration stops recording).
 */

export async function up(db: any): Promise<void> {
  await sql`
    UPDATE fleet_vehicles
    SET status = 'assigned', updated_at = NOW()
    WHERE status = 'available' AND assigned_rep_id IS NOT NULL
  `.execute(db);
  await sql`
    UPDATE fleet_vehicles
    SET status = 'available', updated_at = NOW()
    WHERE status = 'assigned' AND assigned_rep_id IS NULL
  `.execute(db);
}

export async function down(_db: any): Promise<void> {
  // No-op by design: the backfill is a one-way repair (see header).
}

export const migration: Migration = { up, down };
