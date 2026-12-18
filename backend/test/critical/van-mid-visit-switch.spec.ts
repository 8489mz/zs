/*
New file: backend/test/critical/van-mid-visit-switch.spec.ts
Pins INV-VAN-MID-VISIT-SWITCH-GUARD (Round 9 P1 #8, WC3 mid-visit
switch), driving the REAL VanFieldExecutionService on PGlite.

WHAT THE LIVE TRIAL SHOWED: choosing another customer silently
swapped the visit — the old visit was left open AND unclosable from
that device (the localStorage entry was overwritten, so its server
visit id was lost), and the cart survived the switch, so items for
customer A could be invoiced to customer B.

WHAT THIS PINS (server half; the frontend confirm + end-first +
cart-clear lives in VanSalesMobilePage.spec.tsx):
1. A check-in for another customer while one visit is still open is
   refused with 409 VAN_VISIT_ALREADY_OPEN — never auto-closed, so
   the open row stays the supervisor-visible "left open" signal, and
   no second visit row is written.
2. A check-in for the SAME customer is idempotent and returns the
   open visit id (resume after a reload; the shelf-inventory fast
   path checks in for the customer it is inventorying).
3. After the open visit is checked out, a check-in for the other
   customer succeeds with a new visit id.
4. The open-visit gate is scoped per rep: another rep's open visit
   does not block this rep's check-in.

RED-proven: cases 1–2 fail pre-fix (the second check-in succeeds
with a second visit row and the first row stays open).
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanFieldExecutionService } from '../../src/modules/delivery-reps/services/van-field-execution.service';

const TENANT = 't-mid-visit-switch';
const REP = 11;
const REP_OTHER = 22;
const CUST_A = 100;
const CUST_B = 200;
const CUST_C = 300;

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    // DDL mirrors the real migrations for the tables this path reads
    // (2040000000222 fmcg_field_execution_suite + 2040000000352
    // van_store_visits_geofence_unmapped_flag) — no hand-invented
    // columns, no missing ones.
    await pg.exec(`
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, metadata text, address text, customer_type text, credit_limit numeric DEFAULT 0);
      CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, account_id integer, trip_id integer, rep_id integer, customer_id integer, customer_name text, check_in_at timestamptz, check_out_at timestamptz, dwell_time_seconds integer DEFAULT 0, check_in_lat numeric, check_in_lng numeric, is_geofence_valid boolean DEFAULT true, geofence_distance_meters numeric DEFAULT 0, has_sale boolean DEFAULT false, sale_id integer, sale_amount numeric DEFAULT 0, has_collection boolean DEFAULT false, collection_amount numeric DEFAULT 0, no_sale_reason text, no_sale_notes text, is_unmapped_customer boolean DEFAULT false, store_inventory text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    `);

    const fraudStub = { recordSuspicionEvent: async () => undefined };
    const fieldExecution = new VanFieldExecutionService(db, fraudStub as never);

    const codes = (err: any) => (err && typeof err.code === 'string' ? err.code : '');
    const isCode = (code: string, status: number) => (err: any) =>
      err && err.code === code && err.statusCode === status;

    const seedCustomer = async (id: number, name: string, repId: number, lat: number, lng: number) => {
      await anyDb
        .insertInto('customers')
        .values({
          id,
          tenant_id: TENANT,
          name,
          metadata: JSON.stringify({ assigned_rep_ids: [repId], latitude: lat, longitude: lng }),
        })
        .execute();
    };
    await seedCustomer(CUST_A, 'محل ألف', REP, 30.05, 31.25);
    await seedCustomer(CUST_B, 'محل باء', REP, 30.06, 31.26);
    await seedCustomer(CUST_C, 'محل جيم', REP_OTHER, 30.07, 31.27);

    const visitRows = async () =>
      (await anyDb.selectFrom('van_store_visits').selectAll().where('tenant_id', '=', TENANT).execute()) as any[];
    const openRows = async () => (await visitRows()).filter((r: any) => r.check_out_at == null);

    // 1. Check-in for A succeeds and leaves one open visit row.
    const checkInA = await fieldExecution.checkInVisit(TENANT, 1, REP, {
      customerId: CUST_A,
      latitude: 30.05,
      longitude: 31.25,
    });
    assert.equal(checkInA.ok, true);
    assert.ok(Number(checkInA.visitId) > 0, 'first check-in must return a visit id');
    assert.equal((await visitRows()).length, 1, 'one visit row after the first check-in');
    assert.equal((await openRows()).length, 1, 'the first visit stays open');

    // 2. Check-in for B while A is still open is refused with 409 —
    // never auto-closed, no second row, the old row stays open.
    await assert.rejects(
      fieldExecution.checkInVisit(TENANT, 1, REP, {
        customerId: CUST_B,
        latitude: 30.06,
        longitude: 31.26,
      }),
      (err: any) => isCode('VAN_VISIT_ALREADY_OPEN', 409)(err) && String(err.message || '').includes('محل ألف'),
    );
    assert.equal((await visitRows()).length, 1, 'a refused switch must write no second visit row');
    const stillOpen = await openRows();
    assert.equal(stillOpen.length, 1, 'the refused switch must not auto-close the old visit');
    assert.equal(Number(stillOpen[0].customer_id), CUST_A, 'the open row is still the first customer');

    // 3. Re-check-in for the SAME customer is idempotent: the open
    // visit id comes back, no second row.
    const checkInAgain = await fieldExecution.checkInVisit(TENANT, 1, REP, {
      customerId: CUST_A,
      latitude: 30.05,
      longitude: 31.25,
    });
    assert.equal(checkInAgain.ok, true);
    assert.equal(
      Number(checkInAgain.visitId),
      Number(checkInA.visitId),
      'same-customer check-in returns the open visit',
    );
    assert.equal((await visitRows()).length, 1, 'an idempotent re-check-in writes no row');

    // 4. After the open visit is checked out, the other customer's
    // check-in succeeds with a new visit id.
    const checkOut = await fieldExecution.checkOutVisit(TENANT, Number(checkInA.visitId), undefined, REP);
    assert.equal(checkOut.ok, true);
    assert.equal((await openRows()).length, 0, 'the old visit is closed after check-out');
    const checkInB = await fieldExecution.checkInVisit(TENANT, 1, REP, {
      customerId: CUST_B,
      latitude: 30.06,
      longitude: 31.26,
    });
    assert.equal(checkInB.ok, true);
    assert.notEqual(Number(checkInB.visitId), Number(checkInA.visitId), 'the new visit is a new row');
    assert.equal((await visitRows()).length, 2, 'two rows once the second visit starts');
    assert.equal((await openRows()).length, 1, 'only the second visit is open now');

    // 5. The gate is scoped per rep: another rep's open visit does
    // not block this rep — and this rep's open visit does not block
    // the other rep's check-in.
    const checkInC = await fieldExecution.checkInVisit(TENANT, 1, REP_OTHER, {
      customerId: CUST_C,
      latitude: 30.07,
      longitude: 31.27,
    });
    assert.equal(checkInC.ok, true, "another rep's open visit must not block this rep");
    assert.equal((await openRows()).length, 2, 'both reps hold one open visit each');

    // 6. The invariant entry exists exactly once, and the slice
    // carries the refusal code. This spec pins the INV in
    // ARCHITECTURE_INVARIANTS.md + the source pin only — never the
    // guard tail or the last INV line.
    const invariants = fs.readFileSync(path.join(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(
      invariants.split('INV-VAN-MID-VISIT-SWITCH-GUARD').length - 1,
      1,
      'the invariant entry must exist exactly once',
    );
    const slice = fs.readFileSync(
      path.join(
        __dirname,
        '../../src/modules/delivery-reps/services/van-field-execution/van-field-execution-visits.slice.ts',
      ),
      'utf8',
    );
    assert.ok(slice.includes('VAN_VISIT_ALREADY_OPEN'), 'the visits slice must refuse with VAN_VISIT_ALREADY_OPEN');

    console.log('van mid-visit switch checks passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
