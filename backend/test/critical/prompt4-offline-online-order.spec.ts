/* Prompt 4 [S3, S4]: offline uniqueness/policy/drift + online-order exact match. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import {
  assertOfflineSaleUniqueAndAllowed,
  assertOnlineOrderExactMatch,
} from '../../src/modules/sales/helpers/prompt4-sale-gates.helper';
import { decideOfflineSalePriceDrift } from '../../src/modules/sales/engines/pos-offline-sale.engine';

async function main(): Promise<void> {
  // Drift bound binds with a floor too (forged offline at pennies).
  assert.equal(
    decideOfflineSalePriceDrift({
      isOfflineSyncSale: true,
      providedUnitPrice: 10,
      allowedUnitPrice: 100,
      productId: 1,
      productName: 'x',
      source: 'pos',
      costPrice: 5,
      minSellingPrice: 8,
    }).acceptWithAudit,
    false,
  );
  assert.equal(
    decideOfflineSalePriceDrift({
      isOfflineSyncSale: true,
      providedUnitPrice: 90,
      allowedUnitPrice: 100,
      productId: 1,
      productName: 'x',
      source: 'pos',
      costPrice: 5,
    }).acceptWithAudit,
    true,
  );

  // Online order: strict convertible states + exact customer/items/qty.
  const order = {
    status: 'processing',
    customer_phone: '01001234567',
    items_json: JSON.stringify([
      { productId: 3, quantity: 2 },
      { productId: 4, quantity: 1 },
    ]),
  };
  const exact = {
    customerId: 9,
    items: [
      { productId: 4, qty: 1, unitMultiplier: 1 },
      { productId: 3, qty: 1, unitMultiplier: 2 },
    ],
  };
  assertOnlineOrderExactMatch(order, exact, '01001234567');
  for (const bad of [
    { ...order, status: 'shipped' },
    { ...order, status: 'cancelled' },
    { ...order, status: 'delivered' },
  ]) {
    assert.throws(() => assertOnlineOrderExactMatch(bad, exact, '01001234567'), /حالة طلب/);
  }
  assert.throws(
    () =>
      assertOnlineOrderExactMatch(
        order,
        { customerId: 9, items: [{ productId: 3, qty: 3, unitMultiplier: 1 }] },
        '01001234567',
      ),
    /لا تطابق/,
  );
  assert.throws(() => assertOnlineOrderExactMatch(order, exact, '01999999999'), /عميل الفاتورة/);

  // Offline uniqueness + tenant policy on real PGlite.
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await sql`create table settings (tenant_id text, account_id text, key text, value text)`.execute(db);
    await sql`create table sales (id serial primary key, tenant_id text, notes text)`.execute(db);
    await db.transaction().execute(async (trx) => {
      await assertOfflineSaleUniqueAndAllowed(trx, 't1', 'INV-T1-1');
      await trx.insertInto('sales').values({ tenant_id: 't1', notes: 'x [إيصال أوفلاين: INV-T1-1] y' }).execute();
    });
    await assert.rejects(
      db.transaction().execute((trx) => assertOfflineSaleUniqueAndAllowed(trx, 't1', 'INV-T1-1')),
      /من قبل/,
    );
    // Same doc number under another tenant is a different receipt.
    await db.transaction().execute((trx) => assertOfflineSaleUniqueAndAllowed(trx, 't2', 'INV-T1-1'));
    // Explicit tenant policy off blocks offline sync.
    await sql`insert into settings values ('t3', 'a3', 'posOfflineSalesEnabled', 'false')`.execute(db);
    await assert.rejects(
      db.transaction().execute((trx) => assertOfflineSaleUniqueAndAllowed(trx, 't3', 'INV-T3-1')),
      /معطل/,
    );
  } finally {
    await db.destroy();
    await pg.close();
  }
  console.log('prompt4-offline-online-order.spec: ok');
}

void main();
