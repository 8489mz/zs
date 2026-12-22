/*
Closure batch 1 [I11]: every serial insert path requires a concrete
location (explicit or the single active default, else explicit
reject), locks the location balance, and enforces the balance
invariant for its timing; re-entry stamps a location.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import {
  assertSerialLocationBalance,
  lockSerialLocationBalance,
  requireSerialLocationId,
  resolveSerialLocationId,
  resolveSerialReentryLocationId,
} from '../../src/common/utils/serial-location-balance.helper';
import { insertValidatedPurchaseSerials } from '../../src/modules/purchases/helpers/receive-goods-serials.helper';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE product_location_stock (id bigint PRIMARY KEY, tenant_id text, product_id bigint, location_id bigint, qty numeric);
      CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        serial_number text, imei_2 text, status text, branch_id bigint, location_id bigint, cost_price numeric,
        purchase_id bigint, purchase_item_id bigint, warranty_end_date date, notes text);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, location_id bigint);
      INSERT INTO stock_locations VALUES (1,'t1',NULL,true),(2,'t1',NULL,true);
      INSERT INTO product_location_stock VALUES (1,'t1',1,1,5);
      INSERT INTO sales VALUES (9,'t1',2);
    `);

    assert.throws(
      () => requireSerialLocationId(null),
      (e: any) => e.code === 'SERIAL_LOCATION_REQUIRED',
    );
    assert.throws(
      () => requireSerialLocationId(0),
      (e: any) => e.code === 'SERIAL_LOCATION_REQUIRED',
    );
    assert.equal(requireSerialLocationId(3), 3);
    // Two active locations: no unambiguous default, explicit reject.
    await assert.rejects(
      () => resolveSerialLocationId(db, 't1', null),
      (e: any) => e.code === 'SERIAL_LOCATION_REQUIRED',
    );
    assert.equal(await resolveSerialLocationId(db, 't1', 2), 2);
    await assert.rejects(
      () => resolveSerialLocationId(db, 't1', 99),
      (e: any) => e.code === 'SERIAL_LOCATION_NOT_FOUND',
    );
    await pg.exec(`UPDATE stock_locations SET is_active=false WHERE id=2`);
    assert.equal(await resolveSerialLocationId(db, 't1', null), 1, 'single active default resolves');

    // Balance invariants by timing.
    assert.throws(
      () => assertSerialLocationBalance({ mode: 'catalog', existingActive: 5, newCount: 1, balance: 5 }),
      (e: any) => e.code === 'SERIAL_LOCATION_BALANCE_EXCEEDED',
    );
    assertSerialLocationBalance({ mode: 'catalog', existingActive: 4, newCount: 1, balance: 5 });
    assertSerialLocationBalance({ mode: 'post-movement', existingActive: 5, newCount: 1, balance: 6 });
    assertSerialLocationBalance({ mode: 'catalog', existingActive: 99, newCount: 1, balance: null });

    // Receipt path: missing location with two active locations
    // rejects; explicit location inserts stamped.
    await pg.exec(`UPDATE stock_locations SET is_active=true WHERE id=2`);
    const receipt = (locationId: number | null, serial: string) =>
      db.transaction().execute((trx) =>
        insertValidatedPurchaseSerials(trx, {
          tenantId: 't1',
          accountId: 'a1',
          productId: 1,
          trackSerials: true,
          baseQty: 1,
          rawSerials: [serial],
          seenAcrossReceipt: new Set<string>(),
          branchId: null,
          locationId,
          costPrice: 10,
          purchaseId: 1,
          purchaseItemId: 1,
        }),
      );
    await assert.rejects(
      () => receipt(null, 'SN-1'),
      (e: any) => e.code === 'SERIAL_LOCATION_REQUIRED',
    );
    await receipt(1, 'SN-1');
    const rows = await pg.query(`SELECT location_id FROM product_serials WHERE serial_number='SN-1'`);
    assert.equal(Number((rows.rows[0] as any).location_id), 1);

    // Re-entry: stored location kept; null derives the sale location.
    assert.equal(await resolveSerialReentryLocationId(db, 't1', [1, 1], 9), null);
    assert.equal(await resolveSerialReentryLocationId(db, 't1', [null], 9), 2);
    await assert.rejects(
      () => resolveSerialReentryLocationId(db, 't1', [null], null),
      (e: any) => e.code === 'SERIAL_LOCATION_REQUIRED',
    );

    const balance = await db
      .transaction()
      .execute((trx) => lockSerialLocationBalance(trx, { tenantId: 't1', productId: 1, locationId: 1 }));
    assert.equal(balance, 5);
    console.log('closure-batch1-i11-serial-location.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
