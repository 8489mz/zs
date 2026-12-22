/*
 * Van checkout cash paidAmount, server-enforced (INV-VAN-CASH-PAID-AMOUNT).
 *
 * THE GAP: in the field (van) checkout the server ignored paidAmount
 * for a cash sale entirely — cashPaid was set to the computed total
 * unconditionally — so a direct-API or offline-synced call could send
 * paidAmount 0 or -100 and still book a fully-paid cash sale. For a
 * split sale a negative paidAmount was silently clamped to 0, so cash
 * actually collected could be hidden from the books as full credit.
 * The 15:24 live test that showed "zero/negative rejected" was the
 * UI refusing; the server hole stood behind it.
 *
 * THE RULE: the rep's paidAmount declaration is cross-checked
 * server-side, in the sale transaction, against the server-computed
 * amount — never trusted, never ignored:
 * - cash: paidAmount must be present and finite, at least 0, and
 *   equal to the final cash due — the tax-inclusive total after
 *   the rep invoice discount, the system cash discount and
 *   tenant tax — within the
 *   codebase's 0.05 money-equality band (the same band the price
 *   integrity guard and the overdue gate use). A missing declaration
 *   is refused, a negative one is refused, and any other value
 *   (under or over) is refused with 400. The band exists because the
 *   driver checkout rounds to 2dp while the server rounds at book
 *   digits: a 3dp total of 30.375 arrives declared as 30.37, a 0.005
 *   gap that must not refuse a real sale, while a 0.075 gap still
 *   refuses.
 * - split: a negative paidAmount is refused with 400; a missing or
 *   zero split declaration keeps the previous behaviour (full
 *   credit) and is not re-decided here.
 * - credit / card / wallet: unchanged — no paidAmount is required
 *   of them, and the card evidence gate is untouched.
 * - the DTO carries Min(0) on paidAmount as defence in depth at the
 *   controller edge; the service stays the backstop for every
 *   cross-field rule, including direct service callers and the
 *   offline sync replay, which passes through this same path.
 *
 * WHY TAX-INCLUSIVE: tax is resolved before the payment split, so
 * the declaration is the total the customer actually pays. The old
 * pre-tax comparison plus the cashPaid top-up to the tax-inclusive
 * total invented custody cash the rep never collected and charged
 * him a phantom shortage of exactly the tax at settlement; the
 * checkout must now charge and declare the tax-inclusive total.
 *
 * HARNESS: the real VanSalesService + the real
 * AccountingPostingService on PGlite, following the tax-optional
 * field-sale spec (same foundation, same stubs:
 * resolveSystemAuthContext shadowed and the fraud radar stubbed
 * no-op, because a pool read inside the open sale transaction
 * deadlocks on PGlite's single connection; verifySupervisorPin
 * stubbed approved because this spec's users DDL has no pin
 * columns for the real verifier).
 *
 * LIMITS (recorded, not fixed here): the offline queue recomputes a
 * cash paidAmount as its own gross total (before the system cash
 * discount), so an offline cash sale synced on a tenant with a
 * nonzero system cash discount declares the gross, not the net due,
 * and this gate refuses it at sync. The offline record must send
 * the checkout's net declaration instead (one line in the offline
 * outbox writer). Tenants with the discount at 0 are unaffected.
 */

import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';

const TENANT = 't-van-cash-paid';
const ACCOUNT = 'a-van-cash-paid';
const NEW_INV = 'INV-VAN-CASH-PAID-AMOUNT';

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), permissions jsonb, branch_id bigint, rep_type text, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric, plate_number text, model_name text, vehicle_type text, fuel_type text, license_expires_at timestamptz, status text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true, phone text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, half_wholesale_price numeric, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz, metadata text);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, shift_name text, end_odometer numeric, distance_km numeric, cash_refunds numeric DEFAULT 0, stock_variance_amount numeric, stock_variance_details jsonb, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, business_day date, submitted_per_day_cash jsonb, submitted_at timestamptz, settled_by bigint, supervisor_id bigint, closed_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, gps_missing_reason text, received_at timestamptz, created_at timestamptz DEFAULT NOW(), pos_terminal_code text);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, line_discount numeric DEFAULT 0, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz, address text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE cost_centers (id bigserial PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
      CREATE TABLE hr_employees (id bigserial PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric DEFAULT 0, payment_channel text, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, van_trip_id bigint, rep_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, gps_lat numeric, gps_lng numeric);
      CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric DEFAULT 0, items_json jsonb, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), received_at timestamptz, updated_at timestamptz DEFAULT NOW());
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric DEFAULT 0, request_key text, payment_channel text, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, opening_cash numeric DEFAULT 0, opening_note text, status text, terminal_code text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE van_rep_financial_settlements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric DEFAULT 0, status text, settled_at timestamptz, settled_by bigint, settlement_method text, notes text, receipt_voucher_no text, payroll_run_id bigint, business_day date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE settlement_allocations (id bigserial PRIMARY KEY, tenant_id text, settlement_id bigint, sale_id bigint, customer_payment_id bigint, amount numeric DEFAULT 0, business_day date, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, expense_type text, amount numeric DEFAULT 0, notes text, receipt_photo_url text, created_by_user_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, period_month text, target_amount numeric DEFAULT 0, collection_target numeric, visits_target numeric);
      CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, customer_id bigint, damaged_product_id bigint, damaged_qty numeric, damage_reason text, replacement_product_id bigint, replacement_qty numeric, price_difference numeric, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_holidays (id bigserial PRIMARY KEY, tenant_id text, start_date date, end_date date);
      CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, event_code text, idempotency_key text, details text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT true, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>, currency: string): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: currency }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: currency, exchange_rate: 1, is_base: true })
    .execute();
  await anyDb.insertInto('users').values({ id: 1, tenant_id: TENANT, username: 'sys', is_active: true }).execute();
  const accounts: Array<[number, string, string]> = [
    [1110, '1110', 'asset'],
    [1120, '1120', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [2120, '2120', 'liability'],
    [4100, '4100', 'revenue'],
    [4300, '4300', 'revenue'],
    [5100, '5100', 'expense'],
  ];
  for (const [id, code, type] of accounts) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, account_type: type, is_active: true, is_tax: false })
      .execute();
  }
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      cash_account_id: 1110,
      bank_account_id: 1120,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      sales_discount_account_id: 4300,
      cogs_account_id: 5100,
      sales_tax_account_id: 2120,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 10,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Main warehouse',
      location_type: 'internal_warehouse',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({ id: 20, tenant_id: TENANT, account_id: ACCOUNT, name: 'Van', location_type: 'van', is_active: true })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep 1', van_location_id: 20, is_van_rep: true })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, rep_id: 1, van_location_id: 20, status: 'open' })
    .execute();
}

async function seedSetting(db: Kysely<Database>, key: string, value: string): Promise<void> {
  await (db as any).insertInto('settings').values({ tenant_id: TENANT, key, value }).execute();
}

async function seedProduct(
  db: Kysely<Database>,
  id: number,
  retail: number,
  cost: number,
  vanQty: number,
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('products')
    .values({
      id,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: `Product ${id}`,
      stock_qty: vanQty,
      cost_price: cost,
      retail_price: retail,
      credit_price: 0,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: id, location_id: 20, qty: vanQty })
    .execute();
}

async function seedCustomer(db: Kysely<Database>): Promise<void> {
  await (db as any)
    .insertInto('customers')
    .values({
      id: 7,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Credit Customer',
      balance: 0,
      credit_limit: 1000,
      customer_type: 'credit',
      metadata: '{}',
      is_active: true,
    })
    .execute();
}

function buildService(db: Kysely<Database>): VanSalesService {
  const posting = new AccountingPostingService({
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as never);
  const fraudStub = { recordSuspicionEvent: async () => {}, getSummary: async () => ({}), getEvents: async () => [] };
  const service = new VanSalesService(
    db,
    {} as never,
    {} as never,
    posting as never,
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
  (service as any).verifySupervisorPin = async () => ({
    approved: true,
    supervisorId: 2,
    supervisorName: 'Supervisor',
  });
  return service;
}

async function salesCount(db: Kysely<Database>): Promise<number> {
  const row = (await (db as any)
    .selectFrom('sales')
    .select(sql`count(*)`.as('c'))
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow()) as any;
  return Number(row.c);
}

function isCode(code: string, status?: number): (err: any) => boolean {
  return (err: any) =>
    (String(err?.message || err).includes(code) || String(err?.code || '').includes(code)) &&
    (status === undefined || Number(err?.statusCode) === status);
}

async function main(): Promise<void> {
  // 1. Cash with the exact declaration succeeds: 100 declared, 100 due.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 100,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(res.total, 100);
      assert.equal(res.cashPaid, 100);
      assert.equal(res.creditOwed, 0);
      assert.equal(await salesCount(db), 1);
    } finally {
      await db.destroy();
    }
  }

  // 2. Cash with NO paidAmount is refused (400), nothing written.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_REQUIRED', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 3. Cash with paidAmount 0 is refused (400), nothing written.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 0,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_MISMATCH', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 4. Cash with paidAmount -100 is refused (400), nothing written.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: -100,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_NEGATIVE', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 5. Cash underpaying (90 of 100) is refused (400), nothing written.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 90,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_MISMATCH', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 6. Cash overpaying (110 of 100) is refused (400), nothing written.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 110,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_MISMATCH', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 7. Split with a negative paidAmount is refused (400), nothing written.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      await seedCustomer(db);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'split',
          paidAmount: -100,
          customerId: 7,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_SPLIT_PAID_AMOUNT_NEGATIVE', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 8. Split with a valid partial declaration succeeds: 40 cash, 60 credit.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      await seedCustomer(db);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'split',
        paidAmount: 40,
        customerId: 7,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(res.total, 100);
      assert.equal(res.cashPaid, 40);
      assert.equal(res.creditOwed, 60);
      const cust = (await (db as any)
        .selectFrom('customers')
        .select('balance')
        .where('id', '=', 7)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(cust.balance), 60);
    } finally {
      await db.destroy();
    }
  }

  // 9. Credit without any paidAmount still succeeds (no regression).
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 101, 100, 50, 10);
      await seedCustomer(db);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'credit',
        customerId: 7,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(res.total, 100);
      assert.equal(res.cashPaid, 0);
      assert.equal(res.creditOwed, 100);
    } finally {
      await db.destroy();
    }
  }

  // 10a. System cash discount 10%: the net due is 90, declared 90 succeeds.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedSetting(db, 'cashDiscountPercent', '10');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 90,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(res.total, 90);
      assert.equal(res.cashPaid, 90);
      assert.equal(res.systemCashDiscountAmount, 10);
    } finally {
      await db.destroy();
    }
  }

  // 10b. System cash discount 10%: declaring the gross 100 is refused.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedSetting(db, 'cashDiscountPercent', '10');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 100,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_MISMATCH', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 11. Tax 15%: the declaration is the tax-inclusive total (115)
  // the customer actually pays, and the sale succeeds with
  // cashPaid exactly the amount paid — no top-up.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedSetting(db, 'taxRate', '15');
      await seedProduct(db, 101, 100, 50, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 115,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(res.total, 115);
      assert.equal(res.cashPaid, 115);
      const sale = (await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', res.saleId)
        .where('tenant_id', '=', TENANT)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(sale.tax_rate), 15);
      assert.equal(Number(sale.tax_amount), 15);
    } finally {
      await db.destroy();
    }
  }

  // 12. KWD 3dp band: a 30.375 total declared as the client's 2dp
  // 30.37 succeeds — the 0.005 gap is inside the 0.05 band.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await seedProduct(db, 101, 10.125, 4.005, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 30.37,
        items: [{ productId: 101, qty: 3 }],
      });
      assert.equal(res.total, 30.375);
      assert.equal(res.cashPaid, 30.375);
    } finally {
      await db.destroy();
    }
  }

  // 13. KWD band edge: declaring 30.30 for a 30.375 total is refused
  // (a 0.075 gap is outside the 0.05 band).
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await seedProduct(db, 101, 10.125, 4.005, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 30.3,
          items: [{ productId: 101, qty: 3 }],
        }),
        isCode('VAN_CASH_PAID_AMOUNT_MISMATCH', 400),
      );
      assert.equal(await salesCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 14. Source pins: the DTO carries Min(0) on paidAmount, the slice
  // carries the three guard codes, and the invariant is pinned once
  // in the invariants file. (The guard tail is NOT pinned here: the
  // tail moves with every later package, so a guard pin would break
  // on the next merge; the tail itself is covered by
  // architecture-guard.spec.ts, F12 §3 and the 54-spec sweep.)
  {
    const dto = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/dto/van-driver-orders.dto.ts'),
      'utf8',
    );
    const paidIdx = dto.indexOf('paidAmount?: number');
    assert.ok(paidIdx > 0, 'DTO must declare paidAmount');
    assert.ok(dto.slice(Math.max(0, paidIdx - 120), paidIdx).includes('@Min(0)'), 'DTO paidAmount must carry @Min(0)');
    const slice = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
      'utf8',
    );
    for (const code of [
      'VAN_CASH_PAID_AMOUNT_REQUIRED',
      'VAN_CASH_PAID_AMOUNT_NEGATIVE',
      'VAN_CASH_PAID_AMOUNT_MISMATCH',
      'VAN_SPLIT_PAID_AMOUNT_NEGATIVE',
    ]) {
      assert.ok(slice.includes(code), `slice must carry ${code}`);
    }
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-cash-paid-amount: all cases passed');
}

main()
  .then(async () => {
    console.log('van-cash-paid-amount: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
