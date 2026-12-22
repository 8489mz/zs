/*
 * Prompt 8 [X14-X16] shipping: enabled + order-state checks, no second
 * waybill for shipped/delivered orders, COD/currency/recipient derived
 * from the DB order, bosta cancel surfaces carrier failure and never
 * moves a delivered order back to confirmed. Drives both services.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { BostaService } from '../../src/modules/bosta/bosta.service';
import { GccShippingService } from '../../src/modules/gcc-shipping/gcc-shipping.service';

const ACTOR = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: ['*'],
} as unknown as AuthContext;

async function main(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const realFetch = globalThis.fetch;
  try {
    await pg.exec(`
      CREATE TABLE settings (key text NOT NULL, value text, tenant_id text NOT NULL, account_id text NOT NULL, PRIMARY KEY (tenant_id, key));
      CREATE TABLE online_orders (
        id serial PRIMARY KEY, tenant_id varchar(128) NOT NULL, account_id varchar(160) NOT NULL,
        order_number varchar(64) NOT NULL, customer_name varchar(255) NOT NULL, customer_phone varchar(64) NOT NULL,
        customer_address text, customer_notes text, items_json text DEFAULT '[]' NOT NULL,
        subtotal numeric(15,2) DEFAULT 0 NOT NULL, delivery_fee numeric(15,2) DEFAULT 0 NOT NULL,
        total_amount numeric(15,2) DEFAULT 0 NOT NULL, status varchar(32) DEFAULT 'pending' NOT NULL,
        payment_method varchar(64) DEFAULT 'cod' NOT NULL, payment_status varchar(32) DEFAULT 'pending',
        delivery_zone_name varchar(255), branch_id integer, sale_id integer, country_code varchar(8),
        shipping_carrier varchar(32) DEFAULT 'internal',
        bosta_delivery_id varchar(128), bosta_tracking_number varchar(128), bosta_status varchar(64),
        bosta_awb_url text, bosta_created_at timestamptz,
        gcc_shipping_carrier varchar(32), gcc_shipping_id varchar(128), gcc_tracking_number varchar(128),
        gcc_shipping_status varchar(64), gcc_awb_url text, gcc_shipping_created_at timestamptz,
        created_at timestamptz DEFAULT now() NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL
      );
      INSERT INTO online_orders (id,tenant_id,account_id,order_number,customer_name,customer_phone,customer_address,total_amount,status,payment_status,delivery_zone_name)
        VALUES (1,'t1','a1','ORD-1','أحمد','01011112222','شارع التحرير',250,'confirmed','pending','Cairo'),
               (2,'t1','a1','ORD-2','سارة','01033334444','الرياض',320,'confirmed','pending','الرياض'),
               (3,'t1','a1','ORD-3','خالد','01055556666','جدة',100,'delivered','paid','جدة');
    `);
    const bosta = new BostaService(db);
    const gcc = new GccShippingService(db);

    // X14: disabled carriers reject before any waybill.
    await assert.rejects(bosta.createDelivery(1, {}, ACTOR), /غير مفعّل/);
    await assert.rejects(gcc.createShipment(2, {}, ACTOR), /غير مفعّل/);

    await bosta.saveSettings({ enabled: true, environment: 'sandbox' }, ACTOR);
    await gcc.saveSettings({ enabled: true, environment: 'sandbox', smsaCustomsCurrency: 'SAR' }, ACTOR);

    // X16: DTO COD/recipient/currency ignored, DB order wins (GCC response).
    const gccRes = await gcc.createShipment(
      2,
      { codAmount: 1, currency: 'USD', receiverName: 'Fake', receiverPhone: '000', receiverCity: 'Fake City' } as never,
      ACTOR,
    );
    assert.equal(gccRes.codAmount, 320, 'COD from DB order total');
    assert.equal(gccRes.currency, 'SAR', 'currency from tenant settings');

    // X15: shipped order gets no second waybill on either carrier.
    await assert.rejects(gcc.createShipment(2, {}, ACTOR), /بوليصة ثانية/);
    await assert.rejects(bosta.createDelivery(2, {}, ACTOR), /بوليصة ثانية/);
    await assert.rejects(bosta.createDelivery(3, {}, ACTOR), /بوليصة ثانية/, 'delivered order blocked');

    // X16 bosta production payload: COD + recipient from DB order.
    await bosta.saveSettings({ environment: 'production', apiKey: 'live-key' }, ACTOR);
    const calls: Array<{ url: string; init: { body?: string; method?: string } }> = [];
    globalThis.fetch = (async (url: string, init: { body?: string; method?: string }) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { _id: 'bst_live_8', trackingNumber: '248888888', status: { value: 'Created' } } }),
      };
    }) as never;
    await bosta.createDelivery(1, { cod: 1, receiverCity: 'Fake', receiverAddress: 'Fake' } as never, ACTOR);
    const body = JSON.parse(String(calls[0].init.body)) as {
      cod: number;
      dropOffAddress: { city: string; firstLine: string };
      receiver: { phone: string };
    };
    assert.equal(body.cod, 250);
    assert.equal(body.dropOffAddress.city, 'Cairo');
    assert.equal(body.dropOffAddress.firstLine, 'شارع التحرير');
    assert.equal(body.receiver.phone, '01011112222');

    // X16 cancel: carrier failure surfaces, order state untouched.
    globalThis.fetch = (async () => ({
      ok: false,
      status: 500,
      json: async () => ({ message: 'carrier down' }),
    })) as never;
    await assert.rejects(bosta.cancelDelivery('bst_live_8', ACTOR), /carrier down/);
    let row = await sql<{ status: string }>`SELECT status FROM online_orders WHERE id = 1`.execute(db);
    assert.equal(row.rows[0].status, 'shipped', 'failed cancel leaves order shipped');

    // Delivered order never returns to confirmed via cancel.
    await sql`UPDATE online_orders SET status = 'delivered' WHERE id = 1`.execute(db);
    await assert.rejects(bosta.cancelDelivery('bst_live_8', ACTOR), /تم تسليمه/);
    row = await sql<{ status: string }>`SELECT status FROM online_orders WHERE id = 1`.execute(db);
    assert.equal(row.rows[0].status, 'delivered');
    console.log('prompt8-shipping-bosta-gcc.spec: ok');
  } finally {
    globalThis.fetch = realFetch;
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
