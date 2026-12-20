/*
 * Sale-return legacy reconciliation (INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT).
 *
 * THE DEFECT (live trial, tenant emad, 2026-12-03): a SECOND return on any
 * van invoice line is permanently blocked. Van field sales never write
 * net_line_total / allocated_* on sale_items, so every van line is
 * "legacy priced" by the guard in returns-sale-return.service.ts:280
 * (RETURN_LEGACY_RECONCILIATION_REQUIRED, 409). The backfill at lines
 * 239-258 runs, but legacyPricedLineIds was snapshotted at line 236
 * BEFORE it, so the guard still fires — and the throw rolls the
 * backfill back, so net_line_total stays NULL forever and every retry
 * fails identically. NO reconcile / backfill endpoint exists anywhere;
 * the "settlement" the error demands cannot be performed in-product
 * (only a raw-DB fix). First returns succeed (no prior qty); second
 * returns on the same line always fail.
 *
 * THE TRIGGER (why the first return does not heal the line): the first
 * return usually goes through the VAN PORTAL (van field return), which
 * records returned qty without ever writing net pricing on sale_items
 * — the van-return path only READS net_line_total (refund-legs-cluster
 * slice). The second return then comes through /returns, where the
 * cross-workflow guard counts the van return as prior qty on a line
 * that is still legacy-priced. This spec seeds that exact state
 * directly (a prior return_document + return_items row with the sale
 * line still NULL-priced) instead of driving the whole van-return
 * approval flow, and drives the real ReturnsService + the real
 * VanSalesService on PGlite.
 *
 * THE FIX (three parts, all pinned here):
 * - returns-sale-return.service.ts: the legacy set is recomputed AFTER
 *   the backfill, and the guard blocks only when unreconciled invoice
 *   discount/tax money is actually at stake (the purchase-guard
 *   precedent: PURCHASE_RETURN_TAX_RECONCILIATION_REQUIRED fires only
 *   when originalTaxCents > 0).
 * - execute-field-sale-internal.ts: net pricing is written at van-sale
 *   creation, with exactly the backfill's inputs, so a van line is
 *   never legacy-priced in the first place.
 * - POST /api/returns/sale/:invoiceId/reconcile-legacy (admin-only):
 *   heals already-poisoned rows — backfills NULL net pricing on the
 *   sale lines and fills NULL allocated_tax on prior return rows
 *   pro-rata — so the settlement the error demands exists in-product.
 *   A prior return with NO sale_item_id link stays unhealable and is
 *   reported, not silently fixed: the guard for it stays.
 *
 * WHAT THIS PINS (fresh database per case; audit + idempotency stubbed;
 * the van harness is the WC2b van-cash-paid-amount harness merged with
 * the sale-return-cash-only return tables):
 * - Case 1 (RED before the fix): a second return on a legacy-priced
 *   van line with a prior return recorded succeeds (409 before).
 * - Case 2: the first return on a legacy-priced line succeeds AND the
 *   backfill persists exact net pricing (discount + tax allocation
 *   sums equal the invoice discount and tax).
 * - Case 3: a prior return row with allocated_tax NULL still blocks
 *   the second return with 409 — the genuine-unreconciled-money
 *   guard is preserved.
 * - Case 4: the admin-only reconcile endpoint fills the NULL
 *   allocated_tax and backfills the lines, and the second return
 *   then succeeds; a non-admin gets 403.
 * - Case 5: van field-sale creation writes net pricing (tax sale and
 *   system-cash-discount sale), and the pure pricing helper falls
 *   back to identity pricing when the header discount exceeds the
 *   line subtotal (bonus/offer shape) instead of refusing the sale.
 * - Case 6: a prior return with no sale_item_id link still blocks
 *   with 409 even after reconcile — and reconcile reports it as
 *   unresolved instead of pretending it healed.
 *
 * NOTE on the refund tender: a cash van sale books paid_amount 0
 * (the cash sits with the rep until settlement), and the ordinary
 * return recognizes that field-cash leg as paid cash — refund
 * allocations [{cash <amount>}] sourced from trip custody on an
 * open trip, never a receivable reversal and never the drawer.
 * The cases pin refundTotal and the allocation as observed.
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
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { ReturnsService } from '../../src/modules/returns/returns.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { allocateVanSaleLinePricing } from '../../src/modules/sales/engines/invoice-discount.engine';

const TENANT = 't-return-legacy';
const ACCOUNT = 'a-return-legacy';
const NEW_INV = 'INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT';

const ADMIN = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: [],
} as unknown as AuthContext;

const CASHIER = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'cashier',
  userId: 2,
  username: 'cashier',
  permissions: [],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE tenants (id text PRIMARY KEY);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text,
        name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT '', account_group text DEFAULT '',
        normal_balance text DEFAULT '', is_active boolean DEFAULT true, is_system boolean DEFAULT false,
        allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false,
        is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false,
        is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false,
        created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
        CONSTRAINT uq_acct_tenant_code UNIQUE (tenant_id, code));
      CREATE TABLE accounting_settings (id bigint, tenant_id text, account_id text, cash_account_id bigint,
        bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
        inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
        cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
        purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
        lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text,
        period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint,
        status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint,
        posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint,
        reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text,
        dedup_key text, cash_flow_category text);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint,
        tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
        partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
      CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text,
        barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0,
        retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0,
        consumer_price numeric DEFAULT 0, half_wholesale_price numeric,
        is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz);
      CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric,
        reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL,
        unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150),
        status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL,
        updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, gps_missing_reason text, received_at timestamptz, created_at timestamptz DEFAULT NOW(), delivery_status text, delivery_signature text, delivery_photo_url text, delivery_notes text, settled_at timestamptz, settled_by bigint, updated_at timestamptz, order_type text);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, line_discount numeric DEFAULT 0, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, notes text, serials text, modifiers jsonb, tenant_id text, account_id text);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, batch_id bigint, quantity numeric, qty numeric);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        sale_line_id bigint, product_id bigint, quantity numeric, allocation_order int, location_id bigint);
      CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        sale_id bigint, sale_item_id bigint, product_id bigint, quantity numeric, allocation_type text,
        reversal_of_allocation_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, status text,
        remaining_quantity numeric, location_id bigint, receipt_date date, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz, address text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, supplier_id bigint,
        entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
        return_document_id bigint, van_trip_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
        points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE suppliers (id bigint, tenant_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, entry_type text,
        amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
        return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, doc_no text, supplier_id bigint);
      CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, serial_number text,
        imei_2 text, status text, product_id bigint, purchase_id bigint, purchase_item_id bigint, sale_id bigint,
        sale_item_id bigint, location_id bigint, branch_id bigint, cost_price numeric, warranty_end_date date, notes text, updated_at timestamptz);
      CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text,
        invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, note text,
        branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-02',
        exchange_return_id bigint, exchange_sale_id bigint,
        exchange_tip_relief numeric(15, 3), exchange_courier_relief numeric(15, 3),
        tip_relief numeric(15, 3), courier_relief numeric(15, 3),
        forfeited_header_discount numeric(15, 3), goodwill_amount numeric(15, 3), goodwill_reason text, header_discount_mode text);
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint,
        product_id bigint, product_name text, qty numeric, unit_total numeric, line_total numeric,
        allocated_tax numeric, cost_price numeric, sale_item_id bigint, purchase_item_id bigint);
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text,
        amount numeric, note text, reference_type text, reference_id bigint, return_document_id bigint,
        branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
        opened_by bigint, status text, branch_id bigint, location_id bigint, expected_cash numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, status text, updated_at timestamptz);
    `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await sql`INSERT INTO settings VALUES (${TENANT}, 'currency', 'EGP')`.execute(db);
  await sql`INSERT INTO settings VALUES (${TENANT}, 'managerPin', '"2468"')`.execute(db);
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main', is_active: true, default_stock_location_id: 1 })
    .execute();
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      cash_account_id: 1110,
      bank_account_id: 1120,
      customer_receivable_account_id: 1130,
      supplier_payable_account_id: 2110,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      sales_discount_account_id: 4300,
      cogs_account_id: 5100,
      sales_tax_account_id: 2120,
      purchase_tax_account_id: 1150,
    })
    .execute();
  for (const code of [1110, 1120, 1130, 1140, 1150, 2110, 2120, 4100, 4200, 4300, 4400, 5100, 2150]) {
    await (db as any)
      .insertInto('accounting_accounts')
      .values({ id: code, tenant_id: TENANT, account_id: ACCOUNT, code: String(code) })
      .execute();
  }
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
  const adminRecord = await createPasswordRecord('admin-pass');
  await sql`INSERT INTO users VALUES (1, ${TENANT}, 'admin', 1, 'admin', ${adminRecord.hash}, ${adminRecord.salt}, true)`.execute(
    db,
  );
  await sql`INSERT INTO users VALUES (2, ${TENANT}, 'cashier', 1, 'cashier', '', '', true)`.execute(db);
  await anyDb
    .insertInto('customers')
    .values({
      id: 7,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Van Customer',
      balance: 0,
      credit_limit: 100000,
      customer_type: 'credit',
      metadata: '{}',
      is_active: true,
    })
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

function buildVanService(db: Kysely<Database>): VanSalesService {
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

function buildReturnsService(db: Kysely<Database>): ReturnsService {
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const auditStub = { log: async () => undefined, logWithExecutor: async () => undefined };
  const idempotencyStub = { check: async () => null, commitOperation: async () => undefined };
  return new ReturnsService(
    db as any,
    new TransactionHelper(),
    auditStub as any,
    posting as any,
    idempotencyStub as any,
  );
}

/* A real cash van sale to a customer (2 units of product 101), then the
 * net-pricing columns are nulled to reproduce a pre-fix van sale: the
 * old writer never wrote them. */
async function seedVanSale(
  db: Kysely<Database>,
  van: VanSalesService,
  paidAmount: number,
): Promise<{ saleId: number; lineId: number }> {
  const res = await van.executeFieldSale(1, TENANT, ACCOUNT, {
    tripId: 1,
    paymentMethod: 'cash',
    paidAmount,
    customerId: 7,
    items: [{ productId: 101, qty: 2 }],
  });
  const line = (await (db as any)
    .selectFrom('sale_items')
    .select('id')
    .where('sale_id', '=', Number((res as { saleId: number }).saleId))
    .executeTakeFirstOrThrow()) as any;
  await sql`UPDATE sale_items SET net_unit_price = NULL, net_line_total = NULL,
    allocated_discount = NULL, allocated_tax = NULL WHERE sale_id = ${Number((res as { saleId: number }).saleId)}`.execute(
    db,
  );
  return { saleId: Number((res as { saleId: number }).saleId), lineId: Number(line.id) };
}

async function saleLine(db: Kysely<Database>, lineId: number): Promise<any> {
  return (db as any).selectFrom('sale_items').selectAll().where('id', '=', lineId).executeTakeFirstOrThrow();
}

/* A prior return recorded OUTSIDE createSaleReturn (the van-portal first
 * return): the document + item rows exist, the sale line is still
 * NULL-priced. allocatedTax null = the poisoned shape for case 3/4;
 * a number = the reconciled shape for case 1. */
async function seedPriorReturn(
  pg: PGlite,
  saleId: number,
  lineId: number,
  opts: { lineTotal: number; allocatedTax: number | null; saleItemId: number | null; cashRefund: number },
): Promise<number> {
  const doc = await pg.query<{ id: string }>(
    `INSERT INTO return_documents (tenant_id, account_id, doc_no, return_type, invoice_id, settlement_mode,
      refund_method, refund_allocations, total, created_by)
    VALUES ($1, $2, 'ZR-SEED', 'sale', $3, 'refund', 'cash', $4::jsonb, $5, 1)
    RETURNING id`,
    [TENANT, ACCOUNT, saleId, JSON.stringify([{ tender: 'cash', amount: opts.cashRefund }]), opts.lineTotal],
  );
  const docId = Number(doc.rows[0].id);
  await pg.query(
    `INSERT INTO return_items (tenant_id, account_id, return_document_id, product_id, product_name,
      qty, unit_total, line_total, allocated_tax, cost_price, sale_item_id)
    VALUES ($1, $2, $3, 101, 'Product 101', 1, $4, $4, $5, 0, $6)`,
    [TENANT, ACCOUNT, docId, opts.lineTotal, opts.allocatedTax, opts.saleItemId],
  );
  return docId;
}

async function createReturn(
  returns: ReturnsService,
  saleId: number,
  lineId: number,
  qty: number,
): Promise<Record<string, unknown>> {
  const result = (await returns.createReturn(
    {
      type: 'sale',
      invoiceId: saleId,
      note: 'spec return',
      items: [{ productId: 101, productName: 'Product 101', qty, saleItemId: lineId }],
      settlementMode: 'refund',
      refundMethod: 'cash',
    } as never,
    ADMIN,
  )) as unknown as Record<string, unknown>;
  assert.equal(result.ok, true);
  return result;
}

function isCode(code: string, status?: number): (err: any) => boolean {
  return (err: any) =>
    (String(err?.message || err).includes(code) || String(err?.code || '').includes(code)) &&
    (status === undefined || Number(err?.statusCode) === status);
}

function parseAllocations(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function main(): Promise<void> {
  // Case 1 — THE DEADLOCK (RED before the fix): a van sale (2 x 860,
  // cash, with a customer) whose first return was recorded outside
  // /returns (seeded here, as the van portal records it), with the
  // sale line still NULL-priced. The second return must succeed.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedProduct(db, 101, 860, 50, 10);
      const van = buildVanService(db);
      const returns = buildReturnsService(db);
      const { saleId, lineId } = await seedVanSale(db, van, 1720);
      await seedPriorReturn(pg, saleId, lineId, {
        lineTotal: 860,
        allocatedTax: 0,
        saleItemId: lineId,
        cashRefund: 860,
      });
      const result = await createReturn(returns, saleId, lineId, 1);
      assert.equal(result.refundTotal, 860);
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 860 }]);
      const line = await saleLine(db, lineId);
      assert.equal(Number(line.net_line_total), 1720, 'the second return must leave the line backfilled, not NULL');
    } finally {
      await db.destroy();
    }
  }

  // Case 2 — first return on a legacy-priced line succeeds AND the
  // backfill persists exact net pricing: discount + tax sale
  // (2 x 100, 10% system cash discount, 15% tax: total 207, paid
  // tax-inclusive 207). The backfilled allocation must sum to the invoice
  // discount (20) and tax (27), and the refund must be 103.50.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedSetting(db, 'taxRate', '15');
      await seedSetting(db, 'cashDiscountPercent', '10');
      await seedProduct(db, 101, 100, 50, 10);
      const van = buildVanService(db);
      const returns = buildReturnsService(db);
      const { saleId, lineId } = await seedVanSale(db, van, 207);
      const saleBefore = (await (db as any)
        .selectFrom('sales')
        .select(['discount', 'tax_amount', 'total'])
        .where('id', '=', saleId)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(saleBefore.discount), 20);
      assert.equal(Number(saleBefore.tax_amount), 27);
      assert.equal(Number(saleBefore.total), 207);
      const result = await createReturn(returns, saleId, lineId, 1);
      assert.equal(result.refundTotal, 103.5);
      const line = await saleLine(db, lineId);
      assert.equal(Number(line.net_line_total), 180);
      assert.equal(Number(line.net_unit_price), 90);
      assert.equal(Number(line.allocated_discount), 20);
      assert.equal(Number(line.allocated_tax), 27);
      assert.equal(
        Number(line.allocated_discount),
        Number(saleBefore.discount),
        'allocated discount must sum to the invoice discount',
      );
      assert.equal(
        Number(line.allocated_tax),
        Number(saleBefore.tax_amount),
        'allocated tax must sum to the invoice tax',
      );
    } finally {
      await db.destroy();
    }
  }

  // Case 3 — the genuine-money guard is PRESERVED: a prior return row
  // with allocated_tax NULL still blocks the second return with 409,
  // before and after the fix.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedProduct(db, 101, 860, 50, 10);
      const van = buildVanService(db);
      const returns = buildReturnsService(db);
      const { saleId, lineId } = await seedVanSale(db, van, 1720);
      await seedPriorReturn(pg, saleId, lineId, {
        lineTotal: 860,
        allocatedTax: null,
        saleItemId: lineId,
        cashRefund: 860,
      });
      await assert.rejects(
        createReturn(returns, saleId, lineId, 1),
        isCode('RETURN_LEGACY_RECONCILIATION_REQUIRED', 409),
      );
      const line = await saleLine(db, lineId);
      assert.equal(line.net_line_total, null, 'a blocked return must not half-heal the line');
    } finally {
      await db.destroy();
    }
  }

  // Case 4 — the reconcile endpoint heals the poisoned invoice: tax
  // sale (2 x 860, 15% tax: total 1978), prior return of 989 with
  // allocated_tax NULL. A non-admin gets 403; the admin reconcile
  // fills 129 of tax on the prior row and backfills the line; the
  // second return then succeeds with a 989 refund.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedSetting(db, 'taxRate', '15');
      await seedProduct(db, 101, 860, 50, 10);
      const van = buildVanService(db);
      const returns = buildReturnsService(db);
      const { saleId, lineId } = await seedVanSale(db, van, 1978);
      await seedPriorReturn(pg, saleId, lineId, {
        lineTotal: 989,
        allocatedTax: null,
        saleItemId: lineId,
        cashRefund: 989,
      });
      await assert.rejects(
        createReturn(returns, saleId, lineId, 1),
        isCode('RETURN_LEGACY_RECONCILIATION_REQUIRED', 409),
      );
      const reconcile = (
        returns as unknown as {
          reconcileLegacySaleReturn: (id: number, auth: AuthContext) => Promise<Record<string, unknown>>;
        }
      ).reconcileLegacySaleReturn.bind(returns);
      await assert.rejects(reconcile(saleId, CASHIER), isCode('FORBIDDEN', 403));
      const healed = await reconcile(saleId, ADMIN);
      assert.equal(healed.saleLinesBackfilled, 1);
      assert.equal(healed.returnItemsReconciled, 1);
      assert.deepEqual(healed.unresolvedLegacyProducts, []);
      const priorRow = (await (db as any)
        .selectFrom('return_items')
        .select('allocated_tax')
        .where('sale_item_id', '=', lineId)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(priorRow.allocated_tax), 129, 'prior tax fills pro-rata: 258 x 1/2');
      const line = await saleLine(db, lineId);
      assert.equal(Number(line.net_line_total), 1720);
      assert.equal(Number(line.allocated_tax), 258);
      const result = await createReturn(returns, saleId, lineId, 1);
      assert.equal(result.refundTotal, 989);
    } finally {
      await db.destroy();
    }
  }

  // Case 5 — van creation writes net pricing, and the pricing helper
  // is exact for normal inputs and identity-falls-back when the
  // header discount exceeds the line subtotal (bonus/offer shape).
  {
    // 5a. Tax sale: 1 x 100 at 15% tax — net 100, tax 15.
    {
      const { pg, db } = await makeDb();
      try {
        await seedFoundation(db);
        await seedSetting(db, 'taxRate', '15');
        await seedProduct(db, 101, 100, 50, 10);
        const van = buildVanService(db);
        const res = (await van.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 115,
          items: [{ productId: 101, qty: 1 }],
        })) as { saleId: number; total: number };
        assert.equal(res.total, 115);
        const line = (await (db as any)
          .selectFrom('sale_items')
          .selectAll()
          .where('sale_id', '=', Number(res.saleId))
          .executeTakeFirstOrThrow()) as any;
        assert.equal(Number(line.net_line_total), 100);
        assert.equal(Number(line.net_unit_price), 100);
        assert.equal(Number(line.allocated_discount), 0);
        assert.equal(Number(line.allocated_tax), 15);
      } finally {
        await db.destroy();
      }
    }
    // 5b. System cash-discount sale: 1 x 100 at 10% — net 90,
    // discount 10.
    {
      const { pg, db } = await makeDb();
      try {
        await seedFoundation(db);
        await seedSetting(db, 'cashDiscountPercent', '10');
        await seedProduct(db, 101, 100, 50, 10);
        const van = buildVanService(db);
        const res = (await van.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 90,
          items: [{ productId: 101, qty: 1 }],
        })) as { saleId: number; total: number; systemCashDiscountAmount: number };
        assert.equal(res.total, 90);
        assert.equal(res.systemCashDiscountAmount, 10);
        const line = (await (db as any)
          .selectFrom('sale_items')
          .selectAll()
          .where('sale_id', '=', Number(res.saleId))
          .executeTakeFirstOrThrow()) as any;
        assert.equal(Number(line.net_line_total), 90);
        assert.equal(Number(line.net_unit_price), 90);
        assert.equal(Number(line.allocated_discount), 10);
        assert.equal(Number(line.allocated_tax), 0);
      } finally {
        await db.destroy();
      }
    }
    // 5c. Pure helper: normal inputs match the engine exactly, and
    // a header discount larger than the line subtotal falls back to
    // identity pricing instead of refusing the sale.
    {
      const normal = allocateVanSaleLinePricing({
        lines: [
          { lineTotal: 100, qty: 1 },
          { lineTotal: 100, qty: 1 },
        ],
        invoiceDiscount: 10,
        invoiceTax: 0,
        pricesIncludeTax: false,
        digits: 2,
      });
      assert.equal(
        normal.reduce((sum, entry) => sum + entry.allocatedDiscount, 0),
        10,
      );
      assert.equal(
        normal.reduce((sum, entry) => sum + entry.netLineTotal, 0),
        190,
      );
      const identity = allocateVanSaleLinePricing({
        lines: [{ lineTotal: 0, qty: 1 }],
        invoiceDiscount: 50,
        invoiceTax: 0,
        pricesIncludeTax: false,
        digits: 2,
      });
      assert.deepEqual(identity, [{ allocatedDiscount: 0, allocatedTax: 0, netLineTotal: 0, netUnitPrice: 0 }]);
    }
  }

  // Case 6 — the unlinked guard is PRESERVED: a prior return with NO
  // sale_item_id link still blocks with 409, and reconcile reports
  // it as unresolved instead of pretending it healed.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedProduct(db, 101, 860, 50, 10);
      const van = buildVanService(db);
      const returns = buildReturnsService(db);
      const { saleId, lineId } = await seedVanSale(db, van, 1720);
      await seedPriorReturn(pg, saleId, lineId, { lineTotal: 860, allocatedTax: 0, saleItemId: null, cashRefund: 860 });
      await assert.rejects(
        createReturn(returns, saleId, lineId, 1),
        isCode('RETURN_LEGACY_RECONCILIATION_REQUIRED', 409),
      );
      const healed = await (
        returns as unknown as {
          reconcileLegacySaleReturn: (id: number, auth: AuthContext) => Promise<Record<string, unknown>>;
        }
      ).reconcileLegacySaleReturn(saleId, ADMIN);
      assert.equal(healed.saleLinesBackfilled, 1, 'the lines still backfill');
      assert.equal(healed.returnItemsReconciled, 0, 'an unlinked row has no line to attribute tax to');
      assert.deepEqual(healed.unresolvedLegacyProducts, [101]);
      await assert.rejects(
        createReturn(returns, saleId, lineId, 1),
        isCode('RETURN_LEGACY_RECONCILIATION_REQUIRED', 409),
      );
    } finally {
      await db.destroy();
    }
  }

  // Source pins (not a behavior case): the INV appears exactly once
  // in the invariants file, and the three fix sites carry the work.
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
    const saleReturn = readFileSync(
      resolve(__dirname, '../../src/modules/returns/returns-sale-return.service.ts'),
      'utf8',
    );
    assert.ok(saleReturn.includes(NEW_INV), 'the sale-return service must carry the INV');
    assert.ok(
      saleReturn.includes('legacyPricedLineIds = new Set(saleItems.filter'),
      'the legacy set must be recomputed after the backfill',
    );
    const writer = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
      'utf8',
    );
    assert.ok(writer.includes('allocateVanSaleLinePricing'), 'the van writer must price lines net at creation');
    const controller = readFileSync(resolve(__dirname, '../../src/modules/returns/returns.controller.ts'), 'utf8');
    assert.ok(controller.includes('reconcile-legacy'), 'the returns controller must expose the reconcile endpoint');
  }

  console.log('sale-return-legacy-reconciliation: all cases passed');
}

main()
  .then(async () => {
    console.log('sale-return-legacy-reconciliation: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
