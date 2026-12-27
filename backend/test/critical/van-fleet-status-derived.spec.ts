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
import {
  deriveFleetVehicleStatus,
  getOrCreateVanLocation,
} from '../../src/modules/delivery-reps/services/van-common.util';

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
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, metadata jsonb);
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

    // 17. INV-VAN-ONE-WAREHOUSE-PER-VEHICLE: a rep who already owns a
    // van location (VAN_<repId> from his first load) registering his
    // plate in the fleet adopts that location — no duplicate VAN-CAR
    // warehouse beside it (Emad 1961/9471).
    const repLoc = await anyDb
      .insertInto('stock_locations')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'سيارة مندوب: Rep 25 (1961)',
        code: 'VAN_25',
        location_type: 'van_stock',
        is_active: true,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: 25,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Rep 25',
        phone: '01000000025',
        vehicle_plate: '1961',
        van_location_id: Number(repLoc.id),
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    const locCountBefore = (
      await anyDb.selectFrom('stock_locations').selectAll().where('tenant_id', '=', TENANT).execute()
    ).length;
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: '1961', assignedRepId: 25 });
    const v1961 = await vehicleRow(await vehicleId('1961'));
    assert.equal(Number(v1961.van_location_id), Number(repLoc.id), 'fleet create adopts the rep van warehouse');
    const locCountAfter = (
      await anyDb.selectFrom('stock_locations').selectAll().where('tenant_id', '=', TENANT).execute()
    ).length;
    assert.equal(locCountAfter, locCountBefore, 'fleet create mints no duplicate warehouse');

    // 18. The same plate cannot be registered twice.
    await assert.rejects(
      () => vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: '1961' }),
      /مسجلة بالفعل/,
      'duplicate plate is refused',
    );

    // 19. Reverse door: a rep with the plate but no location pointer
    // adopts the fleet vehicle warehouse instead of minting VAN_<id>.
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: 26,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Rep 26',
        phone: '01000000026',
        vehicle_plate: '9471',
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: '9471' });
    const v9471 = await vehicleRow(await vehicleId('9471'));
    const adopted = await getOrCreateVanLocation(db, 26, TENANT, ACCOUNT);
    assert.equal(adopted.id, Number(v9471.van_location_id), 'rep load adopts the fleet warehouse');
    const ownRows = await anyDb
      .selectFrom('stock_locations')
      .selectAll()
      .where('tenant_id', '=', TENANT)
      .where('code', '=', 'VAN_26')
      .execute();
    assert.equal(ownRows.length, 0, 'no second VAN_<repId> warehouse minted');

    // 20. Manual assignment door: fleet vehicle created manually and
    // a rep manually carrying the plate with his own loaded VAN_<id>
    // warehouse — assigning him adopts his warehouse into the vehicle
    // and deactivates the empty fleet orphan, never strands his stock.
    const rep27Loc = await anyDb
      .insertInto('stock_locations')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'سيارة مندوب: Rep 27 (5555)',
        code: 'VAN_27',
        location_type: 'van_stock',
        is_active: true,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: 27,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Rep 27',
        phone: '01000000027',
        vehicle_plate: '5555',
        van_location_id: Number(rep27Loc.id),
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('fleet_vehicles')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        plate_number: '6666',
        status: 'available',
        assigned_rep_id: null,
      })
      .execute();
    const orphanLoc = await anyDb
      .insertInto('stock_locations')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'سيارة فان (6666) - أسطول التوزيع',
        code: 'VAN-CAR-1-1',
        location_type: 'van_stock',
        is_active: true,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await anyDb
      .updateTable('fleet_vehicles')
      .set({ van_location_id: Number(orphanLoc.id) })
      .where('tenant_id', '=', TENANT)
      .where('plate_number', '=', '6666')
      .execute();
    await vehicles.assignVehicleRep(TENANT, await vehicleId('6666'), 27);
    const v6666 = await vehicleRow(await vehicleId('6666'));
    assert.equal(Number(v6666.van_location_id), Number(rep27Loc.id), 'manual assign adopts the rep loaded warehouse');
    const orphanRow = await anyDb
      .selectFrom('stock_locations')
      .selectAll()
      .where('id', '=', Number(orphanLoc.id))
      .executeTakeFirst();
    assert.equal(orphanRow.is_active, false, 'empty fleet orphan deactivated');

    // 21. INV-VAN-VEHICLE-PLATE-SYNC (2026-12-27 live: fleet plate
    // 9851 renamed to 1961, rep still showed 9851 and saw no route
    // customers): renaming a fleet plate follows every copy of the
    // old plate — the rep carrying it as text (no assigned_rep_id
    // link), both warehouse names, and customer route text.
    const rep28Loc = await anyDb
      .insertInto('stock_locations')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'سيارة مندوب: الزيكو (9851)',
        code: 'VAN_28',
        location_type: 'van_stock',
        is_active: true,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: 28,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'الزيكو',
        phone: '01000000028',
        vehicle_plate: '9851',
        van_location_id: Number(rep28Loc.id),
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: '9851' });
    const v9851 = await vehicleRow(await vehicleId('9851'));
    await anyDb
      .insertInto('customers')
      .values([
        { id: 1, tenant_id: TENANT, metadata: { route: 'عربية 9851' } },
        { id: 2, tenant_id: TENANT, metadata: { routes: ['عربية 9851 و 3242'] } },
        { id: 3, tenant_id: TENANT, metadata: { route: 'عربية 1963' } },
      ])
      .execute();
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v9851.id), { plateNumber: '1963' });
    const rep28 = await anyDb
      .selectFrom('delivery_representatives')
      .selectAll()
      .where('id', '=', 28)
      .executeTakeFirstOrThrow();
    assert.equal(rep28.vehicle_plate, '1963', 'plate rename syncs the rep carrying the old plate');
    const locNames = (
      await anyDb.selectFrom('stock_locations').select(['name']).where('tenant_id', '=', TENANT).execute()
    ).map((r: any) => r.name);
    assert.ok(
      locNames.some((n: string) => n.includes('(1963)')),
      'plate rename syncs warehouse names',
    );
    assert.ok(!locNames.some((n: string) => n.includes('(9851)')), 'no warehouse keeps the old plate');
    const cust = await anyDb
      .selectFrom('customers')
      .selectAll()
      .where('tenant_id', '=', TENANT)
      .orderBy('id')
      .execute();
    assert.equal(cust[0].metadata.route, 'عربية 1963', 'customer route follows the vehicle');
    assert.equal(cust[1].metadata.routes[0], 'عربية 1963 و 3242', 'shared route plate token replaced only');
    assert.equal(cust[2].metadata.route, 'عربية 1963', 'already-matching route untouched');

    // 22. Renaming onto an existing plate is refused, nothing moves.
    await assert.rejects(
      () => vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v9851.id), { plateNumber: '9471' }),
      /مسجلة بالفعل/,
      'rename onto a registered plate is refused',
    );
    const rep28b = await anyDb
      .selectFrom('delivery_representatives')
      .selectAll()
      .where('id', '=', 28)
      .executeTakeFirstOrThrow();
    assert.equal(rep28b.vehicle_plate, '1963', 'refused rename leaves the rep plate alone');

    // 23. Already-renamed heal: the live rename happened BEFORE this
    // fix (fleet 7778, rep/warehouse/customer still 7777). Saving the
    // vehicle again with the same plate heals the stale copies,
    // inferred from the warehouse name still carrying the old plate.
    await vehicles.createFleetVehicle(TENANT, ACCOUNT, { plateNumber: '7777' });
    const v7777 = await vehicleRow(await vehicleId('7777'));
    await anyDb
      .updateTable('fleet_vehicles')
      .set({ plate_number: '7778' })
      .where('id', '=', Number(v7777.id))
      .execute();
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: 29,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Rep 29',
        phone: '01000000029',
        vehicle_plate: '7777',
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('customers')
      .values({ id: 4, tenant_id: TENANT, metadata: { route: 'عربية 7777' } })
      .execute();
    await vehicles.updateFleetVehicle(TENANT, ACCOUNT, Number(v7777.id), { plateNumber: '7778' });
    const rep29 = await anyDb
      .selectFrom('delivery_representatives')
      .selectAll()
      .where('id', '=', 29)
      .executeTakeFirstOrThrow();
    assert.equal(rep29.vehicle_plate, '7778', 're-saving heals the already-renamed rep plate');
    const cust4 = await anyDb.selectFrom('customers').selectAll().where('id', '=', 4).executeTakeFirstOrThrow();
    assert.equal(cust4.metadata.route, 'عربية 7778', 're-saving heals customer route text');

    console.log('van fleet status derived checks passed (23 cases)');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
