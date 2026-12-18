/*
 * New file: backend/test/critical/van-fleet-status-derived.spec.ts
 * Pins INV-VAN-FLEET-STATUS-DERIVED, driving the REAL
 * VanFleetVehiclesSlice / VanFleetDriversSlice on PGlite.
 *
 * WHAT THE SUPERVISOR SWEEP FOUND (live, Round 9 P2 #13): the fleet
 * KPI, the row badge and the drivers dialog used three different
 * sources. `status` and `assigned_rep_id` are independent columns on
 * fleet_vehicles and the vehicle form's status wins: createFleetVehicle
 * re-applied payload.status AFTER the rep assignment, and
 * updateFleetVehicle preferred payload.status over the post-reassign
 * state — so a vehicle with a rep could sit at "available" while the
 * KPI counted it assigned (it ORs the rep in) and the drivers dialog,
 * which reads only the fleet_vehicle_drivers shift rows, claimed no
 * driver was assigned at all.
 *
 * WHAT THIS PINS:
 * Helper (pure derivation, imported from production code):
 * 1. rep + no requested status -> 'assigned'; no rep -> 'available'.
 * 2. A caller 'available' with a rep is ignored -> 'assigned'; a
 *    caller 'assigned' with no rep is ignored -> 'available'.
 * 3. An explicit 'maintenance' / 'retired' request is honored.
 * 4. A rep change with no requested status leaves a 'maintenance'
 *    / 'retired' vehicle in its lifecycle state.
 * 5. Completing maintenance (requesting 'available'/'assigned')
 *    falls through to the derivation from the rep.
 * Slice (create / update / assignRep on the real slice):
 * 6. Create with status 'available' + a rep stores 'assigned'.
 * 7. Create with status 'assigned' and no rep stores 'available'.
 * 8. Create with status 'maintenance' + a rep stores 'maintenance'
 *    with the rep set (lifecycle honored at create).
 * 9. Update of an assigned vehicle with status 'available' keeps
 *    'assigned'.
 * 10. Update unassigning the rep with status 'assigned' stores
 *     'available'.
 * 11. Update assigning a rep to a maintenance vehicle (no status)
 *     keeps 'maintenance' with the rep set.
 * 12. Update completing maintenance with status 'available' on a
 *     vehicle that has a rep stores 'assigned'.
 * 13. Update sending a vehicle to maintenance (no rep change)
 *     stores 'maintenance'.
 * 14. assignVehicleRep unassign / assign derive the status.
 * Drivers slice:
 * 15. Adding a driver shift to a maintenance vehicle with no rep
 *     sets the rep but keeps 'maintenance'.
 * 16. Removing the only driver shift clears the rep and stores
 *     'available'.
 *
 * HARNESS: PGlite tables mirror migration 0153 (fleet_vehicles)
 * without FK constraints — the slices only ever read/write the
 * columns listed here. The vehicle form's caller status reaches the
 * slice through the same payload shape the admin controller passes.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanFleetVehiclesSlice } from '../../src/modules/delivery-reps/services/van-fleet/van-fleet-vehicles.slice';
import { VanFleetDriversSlice } from '../../src/modules/delivery-reps/services/van-fleet/van-fleet-drivers.slice';
import { deriveFleetVehicleStatus } from '../../src/modules/delivery-reps/services/van-common.util';

const TENANT = 't-van-fleet-status';
const ACCOUNT = 'a-van-fleet-status';

const REP_A = 21;
const REP_B = 22;
const REP_C = 23;
const REP_D = 24;

async function main(): Promise<void> {
  // Helper cases 1-5: the pure derivation matrix.
  assert.equal(deriveFleetVehicleStatus(REP_A), 'assigned');
  assert.equal(deriveFleetVehicleStatus(null), 'available');
  assert.equal(deriveFleetVehicleStatus(undefined), 'available');
  assert.equal(deriveFleetVehicleStatus(REP_A, 'available'), 'assigned');
  assert.equal(deriveFleetVehicleStatus(null, 'assigned'), 'available');
  assert.equal(deriveFleetVehicleStatus(REP_A, 'maintenance'), 'maintenance');
  assert.equal(deriveFleetVehicleStatus(null, 'retired'), 'retired');
  assert.equal(deriveFleetVehicleStatus(REP_A, undefined, 'maintenance'), 'maintenance');
  assert.equal(deriveFleetVehicleStatus(null, undefined, 'retired'), 'retired');
  assert.equal(deriveFleetVehicleStatus(REP_A, 'available', 'maintenance'), 'assigned');
  assert.equal(deriveFleetVehicleStatus(null, 'assigned', 'maintenance'), 'available');

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    await pg.exec(`
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, permissions text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigserial PRIMARY KEY, tenant_id text, account_id text, plate_number text, model_name text, vehicle_type text DEFAULT 'van', vin_chassis text, van_location_id bigint, branch_id bigint, current_odometer numeric DEFAULT 0, fuel_type text DEFAULT 'gasoline', license_expires_at date, status text DEFAULT 'available', assigned_rep_id bigint, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, van_location_id bigint, status text);
      CREATE TABLE fleet_vehicle_drivers (id bigserial PRIMARY KEY, tenant_id text, account_id text, vehicle_id bigint, rep_id bigint, shift_name text, shift_start_time text, shift_end_time text, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW());
    `);

    await anyDb.insertInto('branches').values({ id: 1, tenant_id: TENANT, name: 'Main', is_active: true }).execute();
    for (const repId of [REP_A, REP_B, REP_C, REP_D]) {
      await anyDb
        .insertInto('delivery_representatives')
        .values({
          id: repId,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: `Rep ${repId}`,
          phone: `010000000${repId}`,
          is_van_rep: false,
          is_active: true,
        })
        .execute();
    }

    const vehicles = new VanFleetVehiclesSlice(db);
    const drivers = new VanFleetDriversSlice(db);

    const vehicleRow = async (id: number): Promise<any> =>
      anyDb
        .selectFrom('fleet_vehicles')
        .selectAll()
        .where('id', '=', id)
        .where('tenant_id', '=', TENANT)
        .executeTakeFirstOrThrow();
    const vehicleId = async (plate: string): Promise<number> => {
      const row = await anyDb
        .selectFrom('fleet_vehicles')
        .select(['id'])
        .where('tenant_id', '=', TENANT)
        .where('plate_number', '=', plate)
        .executeTakeFirstOrThrow();
      return Number(row.id);
    };

    // 6. Create with status 'available' + a rep stores 'assigned'.
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, {
      plateNumber: 'ABC-1',
      status: 'available',
      assignedRepId: REP_A,
    });
    const v1 = await vehicleRow(await vehicleId('ABC-1'));
    assert.equal(v1.status, 'assigned', 'create: a rep assignment must derive assigned, caller available ignored');
    assert.equal(Number(v1.assigned_rep_id), REP_A);

    // 7. Create with status 'assigned' and no rep stores 'available'.
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: 'ABC-2', status: 'assigned' });
    const v2 = await vehicleRow(await vehicleId('ABC-2'));
    assert.equal(v2.status, 'available', 'create: no rep must derive available, caller assigned ignored');
    assert.equal(v2.assigned_rep_id, null);

    // 8. Create with status 'maintenance' + a rep stores 'maintenance' with the rep set.
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, {
      plateNumber: 'ABC-3',
      status: 'maintenance',
      assignedRepId: REP_B,
    });
    const v3pre = await vehicleRow(await vehicleId('ABC-3'));
    assert.equal(v3pre.status, 'maintenance', 'create: explicit maintenance is honored');
    assert.equal(Number(v3pre.assigned_rep_id), REP_B);

    // 9. Update of an assigned vehicle with status 'available' keeps 'assigned'.
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v1.id), { status: 'available' });
    const v1b = await vehicleRow(Number(v1.id));
    assert.equal(v1b.status, 'assigned', 'update: caller available must not unassign a vehicle that has a rep');
    assert.equal(Number(v1b.assigned_rep_id), REP_A);

    // 10. Update unassigning the rep with status 'assigned' stores 'available'.
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v1.id), { status: 'assigned', assignedRepId: null });
    const v1c = await vehicleRow(Number(v1.id));
    assert.equal(v1c.status, 'available', 'update: clearing the rep must derive available, caller assigned ignored');
    assert.equal(v1c.assigned_rep_id, null);

    // 11. Update assigning a rep to a maintenance vehicle (no status) keeps 'maintenance'.
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v2.id), { status: 'maintenance' });
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v2.id), { assignedRepId: REP_C });
    const v2b = await vehicleRow(Number(v2.id));
    assert.equal(v2b.status, 'maintenance', 'update: a rep change must not pull a vehicle out of maintenance');
    assert.equal(Number(v2b.assigned_rep_id), REP_C);

    // 12. Update completing maintenance with status 'available' on a vehicle with a rep stores 'assigned'.
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v2.id), { status: 'available' });
    const v2c = await vehicleRow(Number(v2.id));
    assert.equal(v2c.status, 'assigned', 'update: completing maintenance derives from the rep');
    assert.equal(Number(v2c.assigned_rep_id), REP_C);

    // 13. Update sending a vehicle to maintenance (no rep change) stores 'maintenance'.
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v2.id), { status: 'maintenance' });
    const v2d = await vehicleRow(Number(v2.id));
    assert.equal(v2d.status, 'maintenance', 'update: explicit maintenance is honored');
    assert.equal(Number(v2d.assigned_rep_id), REP_C);

    // 14. assignVehicleRep unassign / assign derive the status.
    await vehicles.assignVehicleRep(TENANT, Number(v2.id), null);
    const v2e = await vehicleRow(Number(v2.id));
    assert.equal(v2e.status, 'maintenance', 'assignRep: unassigning must not pull a vehicle out of maintenance');
    assert.equal(v2e.assigned_rep_id, null);
    await vehicles.assignVehicleRep(TENANT, Number(v1.id), REP_C);
    const v1d = await vehicleRow(Number(v1.id));
    assert.equal(v1d.status, 'assigned', 'assignRep: assigning a rep derives assigned');
    assert.equal(Number(v1d.assigned_rep_id), REP_C);

    // 15. Adding a driver shift to a maintenance vehicle with no rep sets the rep but keeps 'maintenance'.
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v2.id), { status: 'maintenance' });
    const shift = await drivers.assignVehicleDriver(TENANT, ACCOUNT, {
      vehicleId: Number(v2.id),
      repId: REP_A,
      shiftName: 'صباحي',
    });
    assert.equal(shift.ok, true);
    const v2f = await vehicleRow(Number(v2.id));
    assert.equal(Number(v2f.assigned_rep_id), REP_A, 'drivers: the shift sets the vehicle rep');
    assert.equal(v2f.status, 'maintenance', 'drivers: a shift must not pull a vehicle out of maintenance');

    // 16. Removing the only driver shift clears the rep and stores 'available'.
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: 'ABC-4' });
    const v4id = await vehicleId('ABC-4');
    const shift4 = await drivers.assignVehicleDriver(TENANT, ACCOUNT, {
      vehicleId: v4id,
      repId: REP_D,
      shiftName: 'صباحي',
    });
    const v4a = await vehicleRow(v4id);
    assert.equal(v4a.status, 'assigned', 'drivers: the shift assigns the vehicle');
    await drivers.removeVehicleDriver(TENANT, Number(shift4.assignmentId));
    const v4b = await vehicleRow(v4id);
    assert.equal(v4b.assigned_rep_id, null, 'drivers: removing the shift clears the rep');
    assert.equal(v4b.status, 'available', 'drivers: clearing the rep derives available');

    console.log('van fleet status derived checks passed (16 cases)');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
