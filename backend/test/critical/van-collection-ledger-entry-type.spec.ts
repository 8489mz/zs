/*
New file: backend/test/critical/van-collection-ledger-entry-type.spec.ts
Pins INV-VAN-COLLECTION-LEDGER-CUSTOMER-COLLECTION, driving the REAL
VanSalesService recordFieldCollection on PGlite.

WHAT THE SUPERVISOR SWEEP FOUND (live, Round 9 P2 #16iii): a van
collection is a payment FROM a customer, but the backend writes it
into customer_ledger with the generic entry_type 'payment' — and the
ledger mapper's customer branch never sees that type, so it falls
into the supplier branch and the customer statement shows the
collection as "سداد للمورد" (payment TO a supplier).

WHAT THIS PINS:
1. LIVE (writer): a cash field collection writes its customer_ledger
   row with entry_type 'customer_collection' (not the generic
   'payment'), reference_type 'van_collection', amount -40 and
   balance_after 60 — and the customer balance moves 100 -> 60.
2. SOURCE PIN (readers): the three backend readers that filter
   customer_ledger by entry_type 'payment' — the active-trip
   collections list, the trip-admin collections list, and the
   customer recent-collections list — include 'customer_collection'
   in the filter, so new collections keep showing up there (the
   legacy 'payment' rows stay in the filter too: prospective only).
3. SOURCE PIN (mapper): the ledger mapper's defensive branch —
   a generic 'payment' on a customer ledger, or with
   reference_type 'van_collection', renders "سداد عميل", never
   "سداد للمورد". The mapper itself is a pure frontend module
   (frontend "type": "module"), which ts-node's CJS loader refuses
   to import — the same split as the pos-price-check and
   internal-code-labels specs — so the branch is pinned by its
   exact source text here and its behaviour runs under CI.
4. SOURCE PIN (wiring): the shared LedgerPanel passes the entry's
   reference_type into the mapper, and the accounts workspace
   threads ledgerKind 'customer' / 'supplier' into the panel and
   its export/copy/print actions — so the defensive branch has
   its context on every surface that renders the label.

HARNESS: the real VanSalesService with a no-op posting stub
(postVanFieldCollection) and a no-op fraud radar, exactly as the
van-collection-gps spec stubs them. resolveSystemAuthContext is
shadowed the way that spec does it, because on PGlite's
single-connection dialect a pool read inside the collection
transaction would deadlock. The rep collects with the GPS flag
off, so no coordinates are involved at all.

It is not in the test:critical chain in package.json:
wiring is a separate later step, like the other unwired van specs.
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
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { hashManagerPin } from '../../src/common/utils/manager-approval';

const TENANT = 't-van-collection-ledger-type';
const ACCOUNT = 'a-van-collection-ledger-type';
const PIN = '4321';

const REP = 21;
const TRIP = 1;
const CUST = 200;

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const MAPPER = path.join(REPO_ROOT, 'frontend/src/features/accounts/utils/ledger-format.utils.ts');
const LEDGER_PANEL = path.join(REPO_ROOT, 'frontend/src/features/accounts/components/LedgerPanel.tsx');
const WORKSPACE = path.join(REPO_ROOT, 'frontend/src/features/accounts/components/AccountsWorkspace.tsx');
const ACTIVE_TRIP = path.join(
  REPO_ROOT,
  'backend/src/modules/delivery-reps/services/van-trip-lifecycle/get-active-trip.service.ts',
);
const TRIP_ADMIN = path.join(
  REPO_ROOT,
  'backend/src/modules/delivery-reps/services/van-trip-lifecycle/trip-admin-reads.service.ts',
);
const RECENT_COLLECTIONS = path.join(
  REPO_ROOT,
  'backend/src/modules/delivery-reps/services/van-expenses-packaging-customers.service.ts',
);

function flags(over: Record<string, unknown>): string {
  return JSON.stringify({
    can_edit_routes: false,
    can_add_customers: true,
    require_gps_on_visit: false,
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
      CREATE TABLE IF NOT EXISTS return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_type text, invoice_id bigint, doc_no text, total numeric DEFAULT 0, total_amount numeric DEFAULT 0, settlement_mode text, refund_method text, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), exchange_tip_relief numeric DEFAULT 0, exchange_courier_relief numeric DEFAULT 0);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, negative_reason text, postponed_to_date date, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, customer_name text, check_in_at timestamptz, check_out_at timestamptz, dwell_time_seconds integer DEFAULT 0, check_in_lat numeric, check_in_lng numeric, is_geofence_valid boolean, geofence_distance_meters numeric, has_sale boolean DEFAULT false, sale_id bigint, sale_amount numeric DEFAULT 0, has_collection boolean DEFAULT false, collection_amount numeric DEFAULT 0, no_sale_reason text, no_sale_notes text, is_unmapped_customer boolean DEFAULT false, store_inventory text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, doc_no text, total_amount numeric DEFAULT 0, return_reason text, refund_method text, status text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT now());
      CREATE TABLE customer_payments (id bigserial PRIMARY KEY, customer_id bigint, amount numeric, note text, transfer_reference text, transfer_receipt_url text, tenant_id text, account_id text, van_trip_id bigint, rep_id bigint, payment_channel text, client_tx_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW());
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
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: REP,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: `Rep ${REP}`,
        phone: '01000000021',
        permissions: flags({}),
        van_location_id: 20,
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('van_sales_trips')
      .values({
        id: TRIP,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        rep_id: REP,
        van_location_id: 20,
        status: 'open',
        settlement_status: 'open',
      })
      .execute();
    await anyDb
      .insertInto('customers')
      .values({
        id: CUST,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: `Debt Customer ${CUST}`,
        phone: `011${CUST}`,
        balance: 100,
        credit_limit: 0,
        customer_type: 'cash',
        is_active: true,
        metadata: JSON.stringify({ assigned_rep_ids: [REP] }),
      })
      .execute();

    // 1. LIVE (writer): a cash field collection writes its
    // customer_ledger row as a customer collection, not a generic
    // payment — so the mapper's customer branch claims it.
    const collected = await service.recordFieldCollection(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      amount: 40,
      paymentMethod: 'cash',
    });
    assert.equal(collected.ok, true);
    const customer = await anyDb
      .selectFrom('customers')
      .select(['balance'])
      .where('id', '=', CUST)
      .where('tenant_id', '=', TENANT)
      .executeTakeFirst();
    assert.equal(Number(customer?.balance || 0), 60, 'collection must move the customer balance 100 -> 60');
    const ledgerRows = await anyDb.selectFrom('customer_ledger').selectAll().where('tenant_id', '=', TENANT).execute();
    assert.equal(ledgerRows.length, 1, 'one ledger row must be written');
    assert.equal(
      ledgerRows[0].entry_type,
      'customer_collection',
      'van collection ledger row must be customer_collection, never the generic payment',
    );
    /* INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS: the ledger row
     * references the payment itself, trip stays on van_trip_id. */
    assert.equal(ledgerRows[0].reference_type, 'customer_payment');
    assert.equal(Number(ledgerRows[0].amount), -40);
    assert.equal(Number(ledgerRows[0].balance_after), 60);
    const paymentRows = await anyDb
      .selectFrom('customer_payments')
      .selectAll()
      .where('tenant_id', '=', TENANT)
      .execute();
    assert.equal(paymentRows.length, 1, 'one payment row must be written');
    assert.equal(
      Number(ledgerRows[0].reference_id),
      Number(paymentRows[0].id),
      'ledger reference_id is the payment id, never the trip id',
    );

    // 2. SOURCE PIN (readers): the three backend lists that filter
    // customer_ledger by entry_type 'payment' must include the new
    // type, or new collections vanish from the trip and customer
    // views while legacy 'payment' rows still match.
    const activeTrip = fs.readFileSync(ACTIVE_TRIP, 'utf8');
    assert.ok(
      activeTrip.includes(".where('cl.entry_type', 'in', ['payment', 'customer_collection'])"),
      'get-active-trip collections filter must include customer_collection',
    );
    const tripAdmin = fs.readFileSync(TRIP_ADMIN, 'utf8');
    assert.ok(
      tripAdmin.includes(".where('cl.entry_type', 'in', ['payment', 'customer_collection'])"),
      'trip-admin collections filter must include customer_collection',
    );
    const recent = fs.readFileSync(RECENT_COLLECTIONS, 'utf8');
    assert.ok(
      recent.includes(".where('entry_type', 'in', ['payment', 'customer_payment', 'customer_collection'])"),
      'customer recent-collections filter must include customer_collection',
    );

    // 3. SOURCE PIN (mapper): the defensive branch — a generic
    // 'payment' on a customer ledger, or with a van_collection
    // reference, renders as a customer payment, never as a
    // supplier payment.
    const mapper = fs.readFileSync(MAPPER, 'utf8');
    assert.ok(
      mapper.includes(
        "if (type === 'payment' && (referenceType === 'van_collection' || ledgerKind === 'customer')) return 'سداد عميل';",
      ),
      'ledger mapper must render a generic payment as a customer payment in customer context',
    );

    // 4. SOURCE PIN (wiring): the shared LedgerPanel passes the
    // entry's reference_type into the mapper, and the accounts
    // workspace threads the ledger kind into the panel and its
    // export/copy/print actions.
    const panel = fs.readFileSync(LEDGER_PANEL, 'utf8');
    assert.ok(
      panel.includes("referenceType: readEntryText(entry, ['reference_type', 'referenceType'])"),
      'LedgerPanel must pass the entry reference_type into the ledger mapper',
    );
    const workspace = fs.readFileSync(WORKSPACE, 'utf8');
    assert.ok(
      workspace.includes('ledgerKind="customer"'),
      'accounts workspace must mark the customer panel as customer',
    );
    assert.ok(
      workspace.includes('ledgerKind="supplier"'),
      'accounts workspace must mark the supplier panel as supplier',
    );

    console.log('van collection ledger entry type checks passed (4 sections)');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
