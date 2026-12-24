/*
 * INV-STOCK-LEDGER-NO-SILENT-CORRECTION-PACK3
 * New file: backend/test/critical/van-pack3-ledger-pool.spec.ts
 *
 * WHAT THIS PINS (zs Package 3, slice A — ledger/pool):
 * (1) preview* reads are READ-ONLY: plain selects, in-memory
 *     matching, no ensure* provisioning / writes / FOR UPDATE, and
 *     the on-hand preview returns the SIGNED location balance.
 * (2) ensureUnassignedBalance never mints the global-vs-located
 *     discrepancy into the pool (either sign); a missing pool row is
 *     provisioned at 0 only.
 * (3) The global counter moves by exactly the movement delta
 *     (globalBefore + delta), never silently re-based to
 *     SUM(location balances); drift survives and is surfaced.
 * (4) moveVanStock passes disableAutoDrain:true unconditionally —
 *     a van movement never drains the unassigned pool.
 * (5) Van load availability is the SOURCE ROW only (poolExcluded):
 *     pool and drift units are not loadable. POS/sales-order pooled
 *     availability keeps the ACTUAL pool row, never invented drift.
 * (6) getLocationAvailability never virtually adds discrepancy as
 *     sellable, pooled or poolExcluded, and names the signed drift.
 * (7) releaseLocationStock over-release throws the named
 *     STOCK_RESERVATION_OVER_RELEASE instead of clamping.
 * (8) Drift is exposed (driftQty / named in van+transfer refusals)
 *     without hard-blocking the pooled legacy path.
 * (9) A negative location delta shrinks product_bin_allocations at
 *     that location deterministically (bin_id DESC, allocation id
 *     DESC), never below 0, total shrink =
 *     min(|delta|, bin sum above the new location qty).
 *
 * Driven on real PGlite through the production ledger functions,
 * moveVanStock and the van load gate — no re-implemented arithmetic.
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
import {
  applyStockDelta,
  beginLocationTransfer,
  computeVanLoadAvailableQty,
  getLocationAvailability,
  previewAssignedLocationOnHandQty,
  previewAssignedLocationStockQty,
  previewConsumableStockQty,
  releaseLocationStock,
  reserveLocationStock,
  setScopedStockQty,
} from '../../src/common/utils/location-stock-ledger';
import { moveVanStock } from '../../src/modules/delivery-reps/services/van-common.util';
import { assertVanLoadItemsWithinAvailable } from '../../src/modules/delivery-reps/services/van-load-availability.helper';

const TENANT = 't1';
const ACCOUNT = 'a1';
const WH = 1;
const VAN = 10;
const scope = { tenantId: TENANT, accountId: ACCOUNT };

async function makeDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const origDestroy = db.destroy.bind(db);
  (db as any).destroy = async () => {
    try {
      await origDestroy();
    } finally {
      try {
        await pg.close();
      } catch {
        // dialect already closed it
      }
    }
  };
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric DEFAULT 0, before_qty numeric DEFAULT 0, after_qty numeric DEFAULT 0, unit_cost numeric DEFAULT 0, total_cost numeric DEFAULT 0, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE warehouse_bins (id bigint PRIMARY KEY, tenant_id text, account_id text, location_id bigint, code text, barcode text, is_active boolean DEFAULT true, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_bin_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, bin_id bigint, product_id bigint, quantity numeric DEFAULT 0, is_primary boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    INSERT INTO settings VALUES ('${TENANT}', 'currency', 'EGP');
    INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('${TENANT}', 'EGP', 1, true);
  `);
  return db;
}

async function seedProduct(db: any, id: number, globalQty: number, reservedQty = 0): Promise<void> {
  await db
    .insertInto('products')
    .values({
      id,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: `P${id}`,
      stock_qty: globalQty,
      reserved_qty: reservedQty,
    })
    .execute();
}

async function seedBalance(
  db: any,
  productId: number,
  locationId: number | null,
  qty: number,
  reservedQty = 0,
): Promise<void> {
  await db
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: productId,
      branch_id: null,
      location_id: locationId,
      qty,
      reserved_qty: reservedQty,
    })
    .execute();
}

async function balanceQty(db: any, productId: number, locationId: number | null): Promise<number | null> {
  let q = db
    .selectFrom('product_location_stock')
    .select('qty')
    .where('product_id', '=', productId)
    .where('tenant_id', '=', TENANT);
  q =
    locationId == null
      ? q.where('location_id', 'is', null).where('branch_id', 'is', null)
      : q.where('location_id', '=', locationId);
  const row = await q.executeTakeFirst();
  return row == null ? null : Number(row.qty);
}

async function globalQty(db: any, productId: number): Promise<number> {
  const row = await db.selectFrom('products').select('stock_qty').where('id', '=', productId).executeTakeFirst();
  return Number(row?.stock_qty || 0);
}

async function snapshot(db: any): Promise<string> {
  const products = await db.selectFrom('products').selectAll().orderBy('id', 'asc').execute();
  const balances = await db.selectFrom('product_location_stock').selectAll().orderBy('id', 'asc').execute();
  return JSON.stringify({ products, balances }, (k, v) => (k === 'updated_at' ? undefined : v));
}

async function main(): Promise<void> {
  // One PGlite instance for all cases (distinct product ids per
  // case): repeated instances hold WASM memory and OOM the cell.
  const db: any = await makeDb();
  try {
    // (a) Preview reads write nothing on a drifted product; pooled POS
    // leg is the actual pool row, van leg is the source row, drift is
    // named and never sellable.
    {
      await seedProduct(db, 1, 100);
      await seedBalance(db, 1, WH, 30, 5);
      await seedBalance(db, 1, null, 10, 2);
      await seedBalance(db, 1, VAN, 20);
      await seedProduct(db, 2, 50); // global only, no balance rows at all
      const before = await snapshot(db);
      assert.equal(
        await previewConsumableStockQty(db, { ...scope, productId: 1, locationId: WH }),
        33,
        'pooled = (30-5)+(10-2)',
      );
      assert.equal(await previewAssignedLocationStockQty(db, { ...scope, productId: 1, locationId: WH }), 25);
      assert.equal(await previewAssignedLocationOnHandQty(db, { ...scope, productId: 1, locationId: WH }), 30);
      assert.equal(
        await previewConsumableStockQty(db, { ...scope, productId: 2, locationId: WH }),
        0,
        'drift alone is not consumable',
      );
      assert.equal(await previewAssignedLocationStockQty(db, { ...scope, productId: 2, locationId: WH }), 0);
      assert.equal(await previewAssignedLocationOnHandQty(db, { ...scope, productId: 2, locationId: WH }), 0);
      const pooled = await getLocationAvailability(db, { ...scope, productId: 1, locationId: WH });
      assert.equal(pooled.availableAtLocation, 33, 'pooled availability = source + actual pool');
      assert.equal(pooled.unassignedQty, 10, 'pool leg is the actual row, not row+drift');
      assert.equal(pooled.driftQty, 40, 'drift 100-(30+10+20) is explicit');
      assert.equal(computeVanLoadAvailableQty(pooled), 25, 'van load from a pooled read is still source-row only');
      const van = await getLocationAvailability(db, { ...scope, productId: 1, locationId: WH, poolExcluded: true });
      assert.equal(van.availableAtLocation, 25, 'poolExcluded = source row only');
      assert.equal(van.driftQty, 40);
      assert.equal(await snapshot(db), before, 'preview/availability reads wrote nothing (no provisioned rows)');
      console.log('  (a) preview read-only on drifted product passed');
    }

    // (b) Signed on-hand: a negative location balance reads negative.
    {
      await seedProduct(db, 3, 3);
      await seedBalance(db, 3, WH, -7);
      await seedBalance(db, 3, null, 10);
      assert.equal(
        await previewAssignedLocationOnHandQty(db, { ...scope, productId: 3, locationId: WH }),
        -7,
        'signed, not floored/capped',
      );
      assert.equal(await previewAssignedLocationStockQty(db, { ...scope, productId: 3, locationId: WH }), 0);
      assert.equal(
        await previewConsumableStockQty(db, { ...scope, productId: 3, locationId: WH }),
        3,
        'pooled capped by global',
      );
      console.log('  (b) signed on-hand passed');
    }

    // (c) Drift is not minted (either sign) and global = before + delta.
    {
      await seedProduct(db, 4, 100);
      await seedBalance(db, 4, WH, 30);
      await seedBalance(db, 4, null, 10); // drift +60
      const moved = await db
        .transaction()
        .execute((trx: any) =>
          applyStockDelta(trx, { ...scope, productId: 4, locationId: WH, delta: 5, disableAutoDrain: true }),
        );
      assert.equal(moved.globalBefore, 100);
      assert.equal(moved.globalAfter, 105, 'global = before + delta, not SUM(locations)+delta = 45');
      assert.equal(moved.driftQty, 60, 'drift preserved and surfaced');
      assert.equal(await balanceQty(db, 4, null), 10, 'pool not plugged with drift');
      assert.equal(await globalQty(db, 4), 105);

      const counted = await db
        .transaction()
        .execute((trx: any) =>
          setScopedStockQty(trx, { ...scope, productId: 4, locationId: WH, nextQty: 40, disableAutoDrain: true }),
        );
      assert.equal(counted.globalAfter, 110, 'count set: global = 105 + (40-35)');
      assert.equal(counted.driftQty, 60);

      // Missing pool row provisions at 0, then takes only the delta.
      await seedProduct(db, 5, 80);
      await seedBalance(db, 5, WH, 30); // drift +50, no pool row
      const pooled = await db
        .transaction()
        .execute((trx: any) => applyStockDelta(trx, { ...scope, productId: 5, delta: 5 }));
      assert.equal(pooled.scopeBefore, 0, 'pool provisioned at 0, not at the 50 drift');
      assert.equal(await balanceQty(db, 5, null), 5);
      assert.equal(pooled.globalAfter, 85);
      assert.equal(pooled.driftQty, 50);

      // Negative drift is not plugged either.
      await seedProduct(db, 6, 10);
      await seedBalance(db, 6, WH, 30);
      await seedBalance(db, 6, null, 0); // drift -20
      const neg = await db
        .transaction()
        .execute((trx: any) =>
          applyStockDelta(trx, { ...scope, productId: 6, locationId: WH, delta: 5, disableAutoDrain: true }),
        );
      assert.equal(neg.globalAfter, 15);
      assert.equal(neg.driftQty, -20);
      assert.equal(await balanceQty(db, 6, null), 0, 'pool not debited to plug negative drift');
      console.log('  (c) drift not minted, global = before + delta passed');
    }

    // (d) Van move drains no pool; the load gate is source-row only
    // and names the drift.
    {
      await seedProduct(db, 7, 100);
      await seedBalance(db, 7, WH, 30);
      await seedBalance(db, 7, null, 40);
      await seedBalance(db, 7, VAN, 0); // drift +30
      await assert.rejects(
        () => assertVanLoadItemsWithinAvailable(db, TENANT, ACCOUNT, [{ productId: 7, qty: 31 }], () => WH),
        (e: any) => {
          assert.equal(e?.code, 'INSUFFICIENT_SOURCE_STOCK');
          assert.match(
            String(e?.message || ''),
            /المتوفر للتحميل: 30/,
            'gate availability is the source row, not 30+40+30',
          );
          assert.match(String(e?.message || ''), /\(drift\): 30/, 'refusal names the drift');
          assert.match(String(e?.message || ''), /"P7"/, 'refusal names the product, not a bare #id');
          return true;
        },
      );
      const move = (delta: number, locationId: number) =>
        db.transaction().execute((trx: any) =>
          moveVanStock(trx, {
            productId: 7,
            delta,
            locationId,
            tenantId: TENANT,
            accountId: ACCOUNT,
            movementType: delta < 0 ? 'van_load_out' : 'van_load_in',
            note: 'spec',
            referenceType: 'van_sales_trip',
            referenceId: 1,
            skipGlobalUpdate: true,
            unitCost: 10,
          }),
        );
      await move(-12, WH);
      await move(12, VAN);
      assert.equal(await balanceQty(db, 7, WH), 18);
      assert.equal(await balanceQty(db, 7, VAN), 12);
      assert.equal(await balanceQty(db, 7, null), 40, 'van move drained no pool');
      assert.equal(await globalQty(db, 7), 100);
      await assert.rejects(
        () => move(-19, WH),
        (e: any) => e?.code === 'INSUFFICIENT_VAN_STOCK',
      );
      assert.equal(await balanceQty(db, 7, WH), 18, 'refused move left the source untouched');
      assert.equal(await balanceQty(db, 7, null), 40, 'refused move still drained no pool');
      console.log('  (d) van move drains no pool passed');
    }

    // (e) Pooled reserve still works off the actual pool (POS leg),
    // and over-release throws named instead of clamping.
    {
      await seedProduct(db, 8, 25);
      await seedBalance(db, 8, WH, 5);
      await seedBalance(db, 8, null, 20);
      await reserveLocationStock(db, { ...scope, locationId: WH, items: [{ productId: 8, qty: 15 }] });
      await assert.rejects(
        () =>
          db
            .transaction()
            .execute((trx: any) =>
              releaseLocationStock(trx, { ...scope, locationId: WH, items: [{ productId: 8, qty: 16 }] }),
            ),
        (e: any) => {
          assert.equal(e?.code, 'STOCK_RESERVATION_OVER_RELEASE');
          assert.equal(e?.statusCode, 409);
          return true;
        },
      );
      const row = await db
        .selectFrom('product_location_stock')
        .select('reserved_qty')
        .where('product_id', '=', 8)
        .where('location_id', '=', WH)
        .executeTakeFirst();
      assert.equal(Number(row.reserved_qty), 15, 'refused over-release changed nothing');
      await releaseLocationStock(db, { ...scope, locationId: WH, items: [{ productId: 8, qty: 15 }] });
      await assert.rejects(
        () => releaseLocationStock(db, { ...scope, locationId: WH, items: [{ productId: 8, qty: 1 }] }),
        (e: any) => e?.code === 'STOCK_RESERVATION_OVER_RELEASE',
      );
      console.log('  (e) pooled reserve + over-release throws passed');
    }

    // (f) Bins shrink deterministically on a location decrease.
    {
      for (const binId of [1, 2, 3]) {
        await db
          .insertInto('warehouse_bins')
          .values({
            id: binId,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            location_id: WH,
            code: `B${binId}`,
            barcode: `BC${binId}`,
          })
          .execute();
      }
      await seedProduct(db, 9, 20);
      await seedBalance(db, 9, WH, 20);
      for (const [binId, qty] of [
        [1, 5],
        [2, 5],
        [3, 10],
      ] as const) {
        await db
          .insertInto('product_bin_allocations')
          .values({ tenant_id: TENANT, account_id: ACCOUNT, bin_id: binId, product_id: 9, quantity: qty })
          .execute();
      }
      await db
        .transaction()
        .execute((trx: any) =>
          applyStockDelta(trx, { ...scope, productId: 9, locationId: WH, delta: -12, disableAutoDrain: true }),
        );
      const allocs = await db
        .selectFrom('product_bin_allocations')
        .select(['bin_id', 'quantity'])
        .where('product_id', '=', 9)
        .orderBy('bin_id', 'asc')
        .execute();
      assert.deepEqual(
        allocs.map((a: any) => [Number(a.bin_id), Number(a.quantity)]),
        [
          [1, 5],
          [2, 3],
          [3, 0],
        ],
        'shrink 12 in bin_id DESC order: bin3 10->0, bin2 5->3, bin1 untouched; sum = new location qty 8',
      );

      // Pre-existing bin excess: shrink is capped at |delta|.
      await seedProduct(db, 10, 10);
      await seedBalance(db, 10, WH, 10);
      await db
        .insertInto('product_bin_allocations')
        .values({ tenant_id: TENANT, account_id: ACCOUNT, bin_id: 3, product_id: 10, quantity: 25 })
        .execute();
      await db
        .transaction()
        .execute((trx: any) =>
          applyStockDelta(trx, { ...scope, productId: 10, locationId: WH, delta: -4, disableAutoDrain: true }),
        );
      const excess = await db
        .selectFrom('product_bin_allocations')
        .select('quantity')
        .where('product_id', '=', 10)
        .executeTakeFirst();
      assert.equal(Number(excess.quantity), 21, 'shrink = min(4, 25-6) = 4, not the whole pre-existing excess');

      // Transfer-out is a location decrease too, and surfaces drift.
      await seedProduct(db, 11, 50);
      await seedBalance(db, 11, WH, 10);
      await seedBalance(db, 11, null, 0); // drift +40
      await db
        .insertInto('product_bin_allocations')
        .values({ tenant_id: TENANT, account_id: ACCOUNT, bin_id: 1, product_id: 11, quantity: 10 })
        .execute();
      const sent = await db
        .transaction()
        .execute((trx: any) => beginLocationTransfer(trx, { ...scope, productId: 11, qty: 4, locationId: WH }));
      assert.equal(sent.driftQty, 40, 'transfer result surfaces drift');
      assert.equal(await balanceQty(db, 11, WH), 6);
      assert.equal(await balanceQty(db, 11, null), 4, 'transit leg is the actual pool row');
      const binAfter = await db
        .selectFrom('product_bin_allocations')
        .select('quantity')
        .where('product_id', '=', 11)
        .executeTakeFirst();
      assert.equal(Number(binAfter.quantity), 6, 'bins follow the transfer-out decrease');
      console.log('  (f) bin shrink deterministic passed');
    }

    // Source pins: the wiring, not just the arithmetic.
    {
      const here = __dirname;
      const ledger = readFileSync(resolve(here, '../../src/common/utils/location-stock-ledger.ts'), 'utf8');
      const previewSlice = ledger.slice(
        ledger.indexOf('export async function previewConsumableStockQty'),
        ledger.indexOf('export async function applyStockDelta'),
      );
      assert.ok(!previewSlice.includes('ensureUnassignedBalance'), 'previews never ensure the pool');
      assert.ok(!previewSlice.includes('ensureLocationBalance'), 'previews never ensure a location row');
      assert.ok(!previewSlice.includes('forUpdate'), 'previews never lock');
      assert.ok(ledger.includes('poolExcluded'), 'ledger defines the poolExcluded variant');
      assert.ok(ledger.includes('STOCK_RESERVATION_OVER_RELEASE'), 'ledger names the over-release error');
      const helper = readFileSync(resolve(here, '../../src/common/utils/location-stock-ledger.helper.ts'), 'utf8');
      assert.ok(
        !helper.includes('.forUpdate()') || helper.includes('FOR UPDATE OF pba'),
        'read snapshot takes no row locks',
      );
      const vanCommon = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-common.util.ts'),
        'utf8',
      );
      const moveSlice = vanCommon.slice(
        vanCommon.indexOf('export async function moveVanStock'),
        vanCommon.indexOf('export async function getOrCreateVanLocation'),
      );
      assert.ok(moveSlice.includes('disableAutoDrain: true'), 'moveVanStock disables auto-drain unconditionally');
      const requisitions = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-requisitions.service.ts'),
        'utf8',
      );
      assert.ok(requisitions.includes('poolExcluded: true'), 'requisitions form/review copies exclude the pool');
      assert.ok(
        !requisitions.includes('discrepancy > 0.001 ? discrepancy'),
        'requisitions never add discrepancy as loadable',
      );
      const catalog = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-pre-sales/warehouse-catalog.ts'),
        'utf8',
      );
      assert.ok(catalog.includes('poolExcluded: true'), 'warehouse catalog excludes the pool');
      assert.ok(!catalog.includes('unassignedStockMap'), 'catalog no longer reads the pool as warehouse stock');
      console.log('  source pins passed');
    }

    console.log('van-pack3-ledger-pool: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
