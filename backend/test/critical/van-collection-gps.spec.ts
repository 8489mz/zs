/*
New file: backend/test/critical/van-collection-gps.spec.ts
Pins INV-VAN-COLLECTION-GPS, driving the REAL VanSalesService
recordFieldCollection on PGlite.

WHAT THE SUPERVISOR SWEEP FOUND (live, Round 9 P2 #12iii): voucher
#1838 has no GPS. customer_payments has NO gps columns at all — GPS
lives only on the customer_ledger row — so even a collection captured
with coordinates leaves the voucher itself without any. And the
frontend capture silently swallowed the failure: a desktop
geolocation denial resolves to undefined, the fallback to the active
visit is undefined too (a visit started with the GPS flag off carries
no coordinates), and the submit went through with no warning at all.

WHAT THIS PINS:
1. A collection WITH GPS stores the coordinates on the payment row
   (the voucher) as well as on the ledger row, verbatim.
2. A collection WITHOUT GPS is refused when the acting rep's
   require_gps_on_visit flag is on — the same gate as the visit
   check-in — with REP_COLLECTION_GPS_REQUIRED, and writes no payment
   row, no ledger row, and moves no balance.
3. The gate is channel-independent: a non-cash collection without GPS
   is refused the same way, before the supervisor-PIN evidence gate.
4. A partial fix (latitude only) is still missing GPS and is refused.
5. A rep whose flag is explicitly OFF collects without GPS, and the
   payment row stores null coordinates honestly (never 0, 0).
6. A legacy rep with NO permissions object at all keeps the pre-flag
   behaviour and collects without GPS (the same legacy decision as
   the H9 flags spec).
7. A non-cash collection WITH GPS and the PIN + reference evidence
   still succeeds and stores the coordinates.

HARNESS: the real VanSalesService with a no-op posting stub
(postVanFieldCollection) and a no-op fraud radar, exactly as the H9
spec stubs them — the spec pins the gate's throw and the payment-row
write, not the journal or the audit write. resolveSystemAuthContext
is shadowed the way the H9 spec does it, because on PGlite's
single-connection dialect a pool read inside the collection
transaction would deadlock. The PGlite customer_payments schema
mirrors migration 0353 (gps_lat / gps_lng DOUBLE PRECISION).
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { hashManagerPin } from '../../src/common/utils/manager-approval';

const TENANT = 't-van-collection-gps';
const ACCOUNT = 'a-van-collection-gps';
const PIN = '4321';

const REP_GPS_ON = 11;
const REP_GPS_OFF = 12;
const REP_LEGACY = 13;

const CUST_ON = 100;
const CUST_OFF = 101;
const CUST_LEGACY = 102;

const GPS_LAT = 30.05;
const GPS_LNG = 31.25;

function flags(over: Record<string, unknown>): string {
  return JSON.stringify({
    can_edit_routes: false,
    can_add_customers: true,
    require_gps_on_visit: true,
    can_give_discount: false,
    max_discount_percent: 0,
    can_sell_over_credit_limit: false,
    can_collect_cash: true,
    ...over,
  });
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, request_key text, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, payment_channel text, chart_account_id bigint, cashier_shift_id bigint, created_at timestamptz DEFAULT NOW());
      
      CREATE TABLE IF NOT EXISTS return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_type text, invoice_id bigint, doc_no text, total numeric DEFAULT 0, total_amount numeric DEFAULT 0, settlement_mode text, refund_method text, refund_allocations jsonb, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, permissions text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, account_id text, username text, display_name text, phone text, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0);
      CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, negative_reason text, postponed_to_date date, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, customer_name text, check_in_at timestamptz, check_out_at timestamptz, dwell_time_seconds integer DEFAULT 0, check_in_lat numeric, check_in_lng numeric, is_geofence_valid boolean, geofence_distance_meters numeric, has_sale boolean DEFAULT false, sale_id bigint, sale_amount numeric DEFAULT 0, has_collection boolean DEFAULT false, collection_amount numeric DEFAULT 0, no_sale_reason text, no_sale_notes text, is_unmapped_customer boolean DEFAULT false, store_inventory text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, doc_no text, total_amount numeric DEFAULT 0, return_reason text, refund_method text, status text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT now());
      CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, customer_id bigint, amount numeric, note text, transfer_reference text, transfer_receipt_url text, tenant_id text, account_id text, van_trip_id bigint, rep_id bigint, payment_channel text, client_tx_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW());
    `);

    const postingStub = {
      postSale: async () => undefined,
      clearPostingFailure: async () => undefined,
      postVanFieldCollection: async () => undefined,
      postVanStockTransfer: async () => undefined,
    };
    const fraudStub = { recordSuspicionEvent: async () => undefined };
    const service = new VanSalesService(
      db,
      {} as never,
      {} as never,
      postingStub as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fraudStub as never,
    );
    (service as any).resolveSystemAuthContext = async () => ({
      userId: 1,
      sessionId: 'spec',
      username: 'spec',
      role: 'admin',
      permissions: ['accounting'],
      tenantId: TENANT,
      accountId: ACCOUNT,
    });

    await anyDb
      .insertInto('settings')
      .values([
        { tenant_id: TENANT, key: 'currency', value: 'EGP' },
        { tenant_id: TENANT, key: 'managerPin', value: JSON.stringify(await hashManagerPin(PIN)) },
      ])
      .execute();
    await anyDb
      .insertInto('currency_exchange_rates')
      .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
      .execute();
    await anyDb
      .insertInto('users')
      .values({
        id: 1,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        username: 'sys',
        display_name: 'Sys',
        phone: '01000000000',
        role: 'admin',
        password_hash: '',
        password_salt: '',
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('stock_locations')
      .values({ id: 20, tenant_id: TENANT, account_id: ACCOUNT, name: 'Van', location_type: 'van', is_active: true })
      .execute();

    for (const [id, phone, permissions] of [
      [REP_GPS_ON, '01000000011', flags({})],
      [REP_GPS_OFF, '01000000012', flags({ require_gps_on_visit: false })],
      [REP_LEGACY, '01000000013', null],
    ] as const) {
      await anyDb
        .insertInto('delivery_representatives')
        .values({
          id,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: `Rep ${id}`,
          phone,
          permissions,
          van_location_id: 20,
          is_van_rep: true,
          is_active: true,
        })
        .execute();
    }

    // One open trip per case (distinct trips dodge the collection
    // dedup backstops, which key on trip + rep).
    const trips: Array<[number, number]> = [
      [1, REP_GPS_ON],
      [2, REP_GPS_ON],
      [3, REP_GPS_ON],
      [4, REP_GPS_OFF],
      [5, REP_LEGACY],
      [6, REP_GPS_ON],
      [7, REP_GPS_ON],
    ];
    for (const [id, repId] of trips) {
      await anyDb
        .insertInto('van_sales_trips')
        .values({
          id,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: repId,
          van_location_id: 20,
          status: 'open',
          settlement_status: 'open',
        })
        .execute();
    }

    for (const [id, repId] of [
      [CUST_ON, REP_GPS_ON],
      [CUST_OFF, REP_GPS_OFF],
      [CUST_LEGACY, REP_LEGACY],
    ] as const) {
      await anyDb
        .insertInto('customers')
        .values({
          id,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: `Debt Customer ${id}`,
          phone: `011${id}`,
          balance: 100,
          credit_limit: 0,
          customer_type: 'cash',
          is_active: true,
          metadata: JSON.stringify({ assigned_rep_ids: [repId] }),
        })
        .execute();
    }

    const isCode = (code: string, status: number) => (err: any) =>
      err && err.code === code && err.statusCode === status;
    const customerBalance = async (id: number): Promise<number> => {
      const row = await anyDb
        .selectFrom('customers')
        .select(['balance'])
        .where('id', '=', id)
        .where('tenant_id', '=', TENANT)
        .executeTakeFirst();
      return Number(row?.balance || 0);
    };
    const paymentRows = async (): Promise<any[]> =>
      anyDb.selectFrom('customer_payments').selectAll().where('tenant_id', '=', TENANT).execute();
    const ledgerRows = async (): Promise<any[]> =>
      anyDb.selectFrom('customer_ledger').selectAll().where('tenant_id', '=', TENANT).execute();

    // 1. A collection WITH GPS stores the coordinates on the payment
    // row (the voucher) as well as on the ledger row, verbatim.
    const withGps = await service.recordFieldCollection(REP_GPS_ON, TENANT, ACCOUNT, {
      tripId: 1,
      customerId: CUST_ON,
      amount: 40,
      paymentMethod: 'cash',
      gpsLat: GPS_LAT,
      gpsLng: GPS_LNG,
    });
    assert.equal(withGps.ok, true);
    assert.equal(await customerBalance(CUST_ON), 60);
    const paymentsAfter1 = await paymentRows();
    assert.equal(paymentsAfter1.length, 1, 'one payment row must be written');
    assert.equal(Number(paymentsAfter1[0].gps_lat), GPS_LAT);
    assert.equal(Number(paymentsAfter1[0].gps_lng), GPS_LNG);
    const ledgerAfter1 = await ledgerRows();
    assert.equal(ledgerAfter1.length, 1, 'one ledger row must be written');
    assert.equal(Number(ledgerAfter1[0].gps_lat), GPS_LAT);
    assert.equal(Number(ledgerAfter1[0].gps_lng), GPS_LNG);

    // 2. A collection WITHOUT GPS is refused when the rep's flag is
    // on — no payment row, no ledger row, balance untouched.
    await assert.rejects(
      service.recordFieldCollection(REP_GPS_ON, TENANT, ACCOUNT, {
        tripId: 2,
        customerId: CUST_ON,
        amount: 10,
        paymentMethod: 'cash',
      }),
      isCode('REP_COLLECTION_GPS_REQUIRED', 403),
    );
    assert.equal((await paymentRows()).length, 1, 'refused collection must not write a payment row');
    assert.equal((await ledgerRows()).length, 1, 'refused collection must not write a ledger row');
    assert.equal(await customerBalance(CUST_ON), 60);

    // 3. The gate is channel-independent: a non-cash collection
    // without GPS is refused the same way, before the supervisor-PIN
    // evidence gate (so even a PIN + reference does not save it).
    await assert.rejects(
      service.recordFieldCollection(REP_GPS_ON, TENANT, ACCOUNT, {
        tripId: 3,
        customerId: CUST_ON,
        amount: 10,
        paymentMethod: 'instapay',
        transferReference: 'REF123',
        supervisorOverridePin: PIN,
      }),
      isCode('REP_COLLECTION_GPS_REQUIRED', 403),
    );
    assert.equal((await paymentRows()).length, 1);
    assert.equal(await customerBalance(CUST_ON), 60);

    // 4. A partial fix (latitude only) is still missing GPS.
    await assert.rejects(
      service.recordFieldCollection(REP_GPS_ON, TENANT, ACCOUNT, {
        tripId: 6,
        customerId: CUST_ON,
        amount: 10,
        paymentMethod: 'cash',
        gpsLat: GPS_LAT,
      }),
      isCode('REP_COLLECTION_GPS_REQUIRED', 403),
    );
    assert.equal((await paymentRows()).length, 1);
    assert.equal(await customerBalance(CUST_ON), 60);

    // 5. A rep whose flag is explicitly OFF collects without GPS,
    // and the payment row stores null coordinates honestly — never
    // a (0, 0) "no fix" pair.
    const flagOff = await service.recordFieldCollection(REP_GPS_OFF, TENANT, ACCOUNT, {
      tripId: 4,
      customerId: CUST_OFF,
      amount: 40,
      paymentMethod: 'cash',
    });
    assert.equal(flagOff.ok, true);
    assert.equal(await customerBalance(CUST_OFF), 60);
    const offPayment = (await paymentRows()).find((row: any) => Number(row.customer_id) === CUST_OFF);
    assert.ok(offPayment, 'flag-off collection must write a payment row');
    assert.equal(offPayment.gps_lat, null);
    assert.equal(offPayment.gps_lng, null);

    // 6. A legacy rep with NO permissions object at all keeps the
    // pre-flag behaviour and collects without GPS.
    const legacy = await service.recordFieldCollection(REP_LEGACY, TENANT, ACCOUNT, {
      tripId: 5,
      customerId: CUST_LEGACY,
      amount: 40,
      paymentMethod: 'cash',
    });
    assert.equal(legacy.ok, true);
    assert.equal(await customerBalance(CUST_LEGACY), 60);

    // 7. A non-cash collection WITH GPS and the PIN + reference
    // evidence still succeeds and stores the coordinates.
    const nonCash = await service.recordFieldCollection(REP_GPS_ON, TENANT, ACCOUNT, {
      tripId: 7,
      customerId: CUST_ON,
      amount: 10,
      paymentMethod: 'instapay',
      transferReference: 'REF456',
      supervisorOverridePin: PIN,
      gpsLat: GPS_LAT,
      gpsLng: GPS_LNG,
    });
    assert.equal(nonCash.ok, true);
    assert.equal(await customerBalance(CUST_ON), 50);
    const nonCashPayment = (await paymentRows()).find(
      (row: any) => Number(row.customer_id) === CUST_ON && Number(row.amount) === 10,
    );
    assert.ok(nonCashPayment, 'non-cash collection must write a payment row');
    assert.equal(Number(nonCashPayment.gps_lat), GPS_LAT);
    assert.equal(Number(nonCashPayment.gps_lng), GPS_LNG);

    console.log('van collection GPS checks passed (7 cases)');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
