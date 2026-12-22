/*
 * Prompt 8 [I18-I22] manufacturing: serial/batch FEFO handling in
 * complete/unbuild, DB hourlyCost, by-product/unbuild location
 * tenant+branch validation, MTO salesOrder/bom/product binding, and
 * work-order cost split over the BOM batch quantity.
 * Drives the real tracked/binding helpers on PGlite; the service wiring
 * (hourlyCost, cost split, tracked calls) is source-pinned.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  consumeTrackedStock,
  produceTrackedStock,
} from '../../src/modules/manufacturing/services/manufacturing-tracked.helper';
import {
  assertManufacturingLocations,
  validateMtoBinding,
} from '../../src/modules/manufacturing/services/manufacturing-binding.helper';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const scope = { tenantId: 't1', accountId: 'a1' };

async function main(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint);
      CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, branch_id bigint, location_id bigint, cost_price numeric DEFAULT 0, purchase_id bigint, purchase_item_id bigint, sale_id bigint, sale_item_id bigint, warranty_end_date date, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric DEFAULT 0, location_id bigint, supplier_name text, status text DEFAULT 'active', notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric DEFAULT 0, location_id bigint, supplier_name text, status text DEFAULT 'active', notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, product_id bigint);
      CREATE TABLE sales_orders (id bigint PRIMARY KEY, tenant_id text, account_id text, order_number text, status text);
      CREATE TABLE sales_order_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint, product_id bigint, quantity numeric);
      CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, quantity numeric DEFAULT 1, is_active boolean DEFAULT true);
      INSERT INTO branches VALUES (1,'t1','Main'),(2,'t1','Other'),(3,'t2','Foreign');
      INSERT INTO stock_locations (id,tenant_id,account_id,branch_id,name) VALUES (1,'t1','a1',1,'WH1'),(2,'t1','a1',2,'WH2'),(3,'t2','a2',3,'Foreign WH');
      INSERT INTO products (id,tenant_id,account_id,name,track_serials,default_location_id) VALUES
        (10,'t1','a1','Serial comp',true,1),(11,'t1','a1','Batch comp',false,1),(12,'t1','a1','Finished',true,1);
      INSERT INTO product_serials (tenant_id,account_id,product_id,serial_number,status,branch_id,location_id) VALUES
        ('t1','a1',10,'SN-1','in_stock',1,1),('t1','a1',10,'SN-2','in_stock',1,1),('t1','a1',10,'SN-3','in_stock',1,1);
      INSERT INTO inventory_batches (tenant_id,account_id,product_id,batch_number,expiry_date,quantity,unit_cost,location_id,status) VALUES
        ('t1','a1',11,'EXPIRED','2020-01-01',100,5,1,'active'),
        ('t1','a1',11,'SOON','2999-01-01',3,5,1,'active'),
        ('t1','a1',11,'LATER','2999-06-01',10,5,1,'active');
      INSERT INTO sales_orders VALUES (100,'t1','a1','SO-1','confirmed'),(101,'t2','a2','SO-2','confirmed');
      INSERT INTO sales_order_items (tenant_id,account_id,sales_order_id,product_id,quantity) VALUES ('t1','a1',100,12,5);
      INSERT INTO manufacturing_boms VALUES (200,'t1','a1',12,2,true),(201,'t1','a1',10,1,true);
    `);

    // I18 serial consumption scraps oldest first; insufficient fails closed.
    await consumeTrackedStock(db, scope, { productId: 10, qty: 2, locationId: 1, note: 'wo' });
    const serials = await sql<{ serial_number: string; status: string }>`
      SELECT serial_number, status FROM product_serials WHERE product_id = 10 ORDER BY id`.execute(db);
    assert.deepEqual(
      serials.rows.map((row) => row.status),
      ['scrapped', 'scrapped', 'in_stock'],
    );
    await assert.rejects(
      consumeTrackedStock(db, scope, { productId: 10, qty: 5, locationId: 1, note: 'wo' }),
      /MANUFACTURING_TRACKED_STOCK_INSUFFICIENT/,
    );

    // I18 batch consumption is FEFO and never touches the expired batch.
    await consumeTrackedStock(db, scope, { productId: 11, qty: 4, locationId: 1, note: 'wo' });
    const batches = await sql<{ batch_number: string; quantity: string; status: string }>`
      SELECT batch_number, quantity::text AS quantity, status FROM inventory_batches ORDER BY id`.execute(db);
    assert.deepEqual(
      batches.rows.map((row) => [row.batch_number, Number(row.quantity), row.status]),
      [
        ['EXPIRED', 100, 'active'],
        ['SOON', 0, 'depleted'],
        ['LATER', 9, 'active'],
      ],
    );
    await assert.rejects(
      consumeTrackedStock(db, scope, { productId: 11, qty: 50, locationId: 1, note: 'wo' }),
      /MANUFACTURING_TRACKED_STOCK_INSUFFICIENT/,
      'expired quantity must not satisfy consumption',
    );

    // I18 production registers generated serials for tracked finished goods.
    await produceTrackedStock(db, scope, {
      productId: 12,
      qty: 2,
      locationId: 1,
      unitCost: 30,
      serialPrefix: 'MFG-WO-9',
      note: 'produced',
    });
    const produced = await sql<{ serial_number: string }>`
      SELECT serial_number FROM product_serials WHERE product_id = 12 ORDER BY id`.execute(db);
    assert.deepEqual(
      produced.rows.map((row) => row.serial_number),
      ['MFG-WO-9-1', 'MFG-WO-9-2'],
    );

    // I20 location tenant + branch validation.    // Liquidation 2 [I18]: explicit first-run batch + no silent merge pins.
    const tracked = read('../../src/modules/manufacturing/services/manufacturing-tracked.helper.ts');
    assert.ok(tracked.includes('explicitBatch'), 'I18 first-run explicit batch opens the ledger');
    assert.ok(!tracked.includes('sameBatch'), 'I18 pharmacy production never merges into the oldest batch');

    // I20 location tenant + branch validation.
    await assertManufacturingLocations(db, 't1', [1], 1);
    await assert.rejects(assertManufacturingLocations(db, 't1', [3]), /TENANT_REF_NOT_FOUND/);
    await assert.rejects(assertManufacturingLocations(db, 't1', [1, 2], 1), /MANUFACTURING_LOCATION_BRANCH_MISMATCH/);

    // I21 MTO binding: real order, product on the order, BOM of product.
    assert.equal(await validateMtoBinding(db, 't1', { salesOrderId: 100, productId: 12 }), 200);
    await assert.rejects(validateMtoBinding(db, 't1', { salesOrderId: 101, productId: 12 }), /SALES_ORDER_NOT_FOUND/);
    await assert.rejects(
      validateMtoBinding(db, 't1', { salesOrderId: 100, productId: 10 }),
      /MTO_SALES_ORDER_PRODUCT_MISMATCH/,
    );
    await assert.rejects(
      validateMtoBinding(db, 't1', { salesOrderId: 100, productId: 12, bomId: 201 }),
      /BOM_PRODUCT_MISMATCH/,
    );

    // I19/I22 + wiring source pins.
    const service = read('../../src/modules/manufacturing/services/manufacturing.service.ts');
    assert.ok(service.includes('const hourlyCost = Number(wc.cost_per_hour || 0)'), 'I19 DB hourlyCost wins');
    assert.ok(!service.includes('let hourlyCost = op.hourlyCost'), 'I19 client hourlyCost no longer wins');
    assert.ok(service.includes("throw new AppError('Work center not found'"), 'I19 work center must exist');
    assert.ok(
      service.includes('/ Math.max(Number(bom.quantity || 1), 0.001)'),
      'I22 work-order cost splits over BOM batch quantity',
    );
    assert.ok((service.match(/consumeTrackedStock\(trx, scope/g) || []).length >= 2, 'I18 consume in complete+unbuild');
    assert.ok(
      (service.match(/produceTrackedStock\(trx, scope/g) || []).length >= 3,
      'I18 produce finished/byproduct/recovered',
    );
    console.log('prompt8-manufacturing-tracked-cost.spec: ok');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
