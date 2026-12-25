/*
 * New file: backend/test/critical/van-load-qty-submit-review.spec.ts
 *
 * WHAT THIS PINS (round 9 P0 #12, WCC2 load-qty): a load request for
 * 999,999 cartons against stock 26 was ACCEPTED at the save layer —
 * submit wrote the pending permit and review stored the approved
 * qty without any check; only dispatch refused, leaving a permit
 * that could never dispatch. The fix is a server check in submit +
 * review against the SAME canonical available the dispatch pre-check
 * enforces (on-hand minus reserved, capped by the global leg):
 * 400 INSUFFICIENT_SOURCE_STOCK when qty > avail, 400
 * INVALID_LOAD_QTY when qty <= 0. The dispatch gate stays the
 * authority under lock (a concurrent move landing after the submit
 * read still fails closed there); this check is the early-fail guard
 * so an impossible permit is never saved. An admin create with
 * dispatchImmediately whose dispatch then fails deletes the
 * just-created pending permit instead of leaving it behind.
 *
 * WHAT IS DRIVEN (real PGlite, real service methods):
 * (a) submit 999,999 against stock 26 -> 400
 *     INSUFFICIENT_SOURCE_STOCK naming available 26, no row saved;
 * (b) submit qty 0 and qty -5 -> 400 INVALID_LOAD_QTY, no row saved;
 * (c) submit qty 27 (avail + 1) -> 400 INSUFFICIENT_SOURCE_STOCK;
 * (d) submit qty 26 (exactly avail) -> ok, one pending row;
 * (e) review of a valid permit with approved qty 999,999 -> 400
 *     INSUFFICIENT_SOURCE_STOCK, stored approved items unchanged;
 * (f) review qty 0 -> 400 INVALID_LOAD_QTY (stored unchanged);
 *     review qty 26 -> ok, stored 26;
 * (g) reserved stock shrinks the available number: 6 reserved of 26
 *     -> submit 21 refuses naming avail 20, submit 20 succeeds;
 * (h) admin create with dispatchImmediately whose dispatch throws
 *     deletes the just-created pending permit and rethrows;
 * (i) the invariant entry exists exactly once in
 *     ARCHITECTURE_INVARIANTS.md. (No "last INV line" check: the
 *     last line moves with every later package, so pinning it here
 *     would break on the next merge; the tail itself is covered by
 *     architecture-guard.spec.ts, F12 §3 and the 54-spec sweep.)
 *
 * NOT DRIVEN: true two-connection concurrency (PGlite is
 * single-connection — the dispatch lock is the authority there).
 * The frontend clamp + stepper max are implemented alongside (cart
 * handler clamps to the available qty, the steppers carry max +
 * disabled increment, the review hook clamps approved qtys) but not
 * spec-driven here; CI typechecks the frontend.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AppError } from '../../src/common/errors/app-error';
import { VanRequisitionsService } from '../../src/modules/delivery-reps/services/van-requisitions.service';
import { VanRequisitionDispatchService } from '../../src/modules/delivery-reps/services/van-requisition-dispatch.service';

const TENANT = 't1';
const ACCOUNT = 'a1';
const REP = 4;
const WAREHOUSE = 1;
const PRODUCT = 1;
const ON_HAND = 26;
const ABSURD_QTY = 999999;

const NEW_INV = 'INV-VAN-LOAD-QTY-AVAILABILITY-GATE';
const INVARIANTS = resolve(__dirname, '../../..', 'ARCHITECTURE_INVARIANTS.md');

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  // Each PGlite instance holds WASM memory until closed — Kysely's
  // destroy alone does not free it, so close the instance with the
  // connection to keep the peak at one live DB.
  const origDestroy = db.destroy.bind(db);
  (db as any).destroy = async () => {
    try {
      await origDestroy();
    } finally {
      try {
        await pg.close();
      } catch {
        // The dialect already closed the instance — nothing left to free.
      }
    }
  };
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, national_id text, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, supplier_id bigint, category_id bigint, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, is_active boolean DEFAULT true, default_location_id bigint, metadata text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: WAREHOUSE,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Warehouse',
      code: 'WH',
      is_active: true,
      location_type: 'branch_stock',
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: REP,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep 4',
      phone: null,
      vehicle_plate: null,
      van_location_id: null,
      employee_id: null,
      national_id: null,
    })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: PRODUCT,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'صنف التحميل',
      barcode: '6220000000019',
      supplier_id: null,
      category_id: null,
      cost_price: 10,
      retail_price: 20,
      stock_qty: ON_HAND,
      reserved_qty: 0,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: PRODUCT,
      branch_id: null,
      location_id: WAREHOUSE,
      qty: ON_HAND,
      reserved_qty: 0,
    })
    .execute();
}

function buildReqService(db: any): VanRequisitionsService {
  return new VanRequisitionsService(db);
}

async function requisitionCount(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any).selectFrom('van_load_requisitions').select('id').execute();
  return rows.length;
}

async function readApprovedItems(db: Kysely<Database>, requisitionId: number): Promise<any[]> {
  const row = await (db as any)
    .selectFrom('van_load_requisitions')
    .select('approved_items')
    .where('id', '=', requisitionId)
    .executeTakeFirst();
  const raw = row?.approved_items;
  return typeof raw === 'string' ? JSON.parse(raw) : raw || [];
}

async function expectCode(fn: () => Promise<any>, code: string, status: number): Promise<any> {
  try {
    await fn();
  } catch (error: any) {
    assert.equal(error?.code, code, `expected error code ${code}, got ${error?.code}: ${error?.message}`);
    assert.equal(error?.statusCode ?? error?.status, status, `expected HTTP ${status} for ${code}`);
    return error;
  }
  assert.fail(`expected ${code} (${status}) but the call succeeded`);
}

async function setReserved(db: Kysely<Database>, reserved: number): Promise<void> {
  await (db as any).updateTable('products').set({ reserved_qty: reserved }).where('id', '=', PRODUCT).execute();
  await (db as any)
    .updateTable('product_location_stock')
    .set({ reserved_qty: reserved })
    .where('product_id', '=', PRODUCT)
    .where('location_id', '=', WAREHOUSE)
    .execute();
}

async function main(): Promise<void> {
  // (a) The live shape: 999,999 cartons against stock 26.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const svc = buildReqService(db);
      const error = await expectCode(
        () =>
          svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
            sourceWarehouseId: WAREHOUSE,
            items: [{ productId: PRODUCT, qty: ABSURD_QTY }],
          }),
        'INSUFFICIENT_SOURCE_STOCK',
        400,
      );
      assert.match(String(error?.message || ''), /المتوفر للتحميل: 26/, 'the refusal names the available 26');
      assert.match(String(error?.message || ''), /المطلوب: 999999/, 'the refusal names the requested 999999');
      assert.equal(await requisitionCount(db), 0, 'no permit row is saved for the impossible qty');
    } finally {
      await db.destroy();
    }
  }

  // (b) Zero and negative quantities never reach the save layer.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const svc = buildReqService(db);
      await expectCode(
        () =>
          svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
            sourceWarehouseId: WAREHOUSE,
            items: [{ productId: PRODUCT, qty: 0 }],
          }),
        'INVALID_LOAD_QTY',
        400,
      );
      await expectCode(
        () =>
          svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
            sourceWarehouseId: WAREHOUSE,
            items: [{ productId: PRODUCT, qty: -5 }],
          }),
        'INVALID_LOAD_QTY',
        400,
      );
      assert.equal(await requisitionCount(db), 0, 'no permit row is saved for qty <= 0');
    } finally {
      await db.destroy();
    }
  }

  // (c) One unit over the available number refuses; (d) exactly the
  // available number saves.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const svc = buildReqService(db);
      await expectCode(
        () =>
          svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
            sourceWarehouseId: WAREHOUSE,
            items: [{ productId: PRODUCT, qty: ON_HAND + 1 }],
          }),
        'INSUFFICIENT_SOURCE_STOCK',
        400,
      );
      assert.equal(await requisitionCount(db), 0, 'avail + 1 saves nothing');
      const created = await svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
        sourceWarehouseId: WAREHOUSE,
        items: [{ productId: PRODUCT, qty: ON_HAND }],
      });
      assert.equal(created.ok, true, 'exactly-available submit succeeds');
      assert.equal(await requisitionCount(db), 1, 'exactly-available submit saves one row');
    } finally {
      await db.destroy();
    }
  }

  // (e) Review cannot raise the approved qty past the available
  // number — the stored approved items stay as submitted.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const svc = buildReqService(db);
      const created = await svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
        sourceWarehouseId: WAREHOUSE,
        items: [{ productId: PRODUCT, qty: 10 }],
      });
      await expectCode(
        () => svc.reviewLoadRequisition(TENANT, created.requisitionId, [{ productId: PRODUCT, qty: ABSURD_QTY }]),
        'INSUFFICIENT_SOURCE_STOCK',
        400,
      );
      const stored = await readApprovedItems(db, created.requisitionId);
      assert.equal(stored.length, 1, 'the approved items row still holds one line');
      assert.equal(Number(stored[0].qty), 10, 'the refused review leaves the approved qty at 10');
    } finally {
      await db.destroy();
    }
  }

  // (f) Review qty <= 0 refuses; review qty == avail saves.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const svc = buildReqService(db);
      const created = await svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
        sourceWarehouseId: WAREHOUSE,
        items: [{ productId: PRODUCT, qty: 10 }],
      });
      await expectCode(
        () => svc.reviewLoadRequisition(TENANT, created.requisitionId, [{ productId: PRODUCT, qty: 0 }]),
        'INVALID_LOAD_QTY',
        400,
      );
      assert.equal(
        Number((await readApprovedItems(db, created.requisitionId))[0].qty),
        10,
        'the refused review leaves the approved qty at 10',
      );
      const reviewed = await svc.reviewLoadRequisition(TENANT, created.requisitionId, [
        { productId: PRODUCT, qty: ON_HAND },
      ]);
      assert.equal(reviewed.ok, true, 'review at exactly avail succeeds');
      assert.equal(
        Number((await readApprovedItems(db, created.requisitionId))[0].qty),
        ON_HAND,
        'the approved qty is stored at 26',
      );
    } finally {
      await db.destroy();
    }
  }

  // (g) Reserved stock shrinks the available number the check reads.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await setReserved(db, 6);
      const svc = buildReqService(db);
      const error = await expectCode(
        () =>
          svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
            sourceWarehouseId: WAREHOUSE,
            items: [{ productId: PRODUCT, qty: 21 }],
          }),
        'INSUFFICIENT_SOURCE_STOCK',
        400,
      );
      assert.match(String(error?.message || ''), /المتوفر للتحميل: 20/, '6 reserved of 26 leaves avail 20');
      const created = await svc.submitLoadRequisition(REP, TENANT, ACCOUNT, {
        sourceWarehouseId: WAREHOUSE,
        items: [{ productId: PRODUCT, qty: 20 }],
      });
      assert.equal(created.ok, true, 'qty == avail-after-reserved succeeds');
    } finally {
      await db.destroy();
    }
  }

  // (h) Admin create + immediate dispatch whose dispatch throws
  // deletes the just-created pending permit and rethrows.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const reqService = buildReqService(db);
      const dispatchService = new VanRequisitionDispatchService({
        db: db as any,
        vanRequisitionsService: reqService,
        submitLoadRequisition: reqService.submitLoadRequisition.bind(reqService),
        dispatchRequisition: async () => {
          throw new AppError('صرف تجريبي فاشل', 'DISPATCH_BOOM', 400);
        },
        loadSupplementaryStockToActiveTrip: (async () => undefined) as any,
        openTripAndLoad: (async () => undefined) as any,
      });
      await expectCode(
        () =>
          dispatchService.createLoadRequisitionByAdmin(TENANT, ACCOUNT, 1, {
            repId: REP,
            sourceWarehouseId: WAREHOUSE,
            items: [{ productId: PRODUCT, qty: 10 }],
            dispatchImmediately: true,
          }),
        'DISPATCH_BOOM',
        400,
      );
      assert.equal(await requisitionCount(db), 0, 'the failed immediate dispatch leaves no pending permit');
    } finally {
      await db.destroy();
    }
  }

  // (i) The invariant entry exists exactly once in the invariants
  // file. (No "last INV line" check here: the last line moves with
  // every later package; the tail is covered by the guard spec.)
  {
    const invariants = readFileSync(INVARIANTS, 'utf8');
    const ids = invariants
      .split('\n')
      .filter((line) => line.startsWith('- INV-'))
      .map((line) => line.split(' ')[1]);
    assert.equal(new Set(ids).size, ids.length, 'invariant ids must be unique: no duplicated entry');
    assert.equal(
      (invariants.match(new RegExp(NEW_INV, 'g')) || []).length,
      1,
      'the invariants file must carry the new INV exactly once',
    );
  }

  console.log('van-load-qty-submit-review checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
