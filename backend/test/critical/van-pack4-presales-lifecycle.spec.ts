/*
 * Van Package 4 slice A: pre-sales lifecycle (P0-10..14 / P1-27..32).
 *
 * WHAT THIS PINS, driving the REAL services on PGlite:
 * - Case 1: server-only pricing — a client unitPrice is ignored,
 *   cash = retail x multiplier minus the server offer, the header
 *   discount is list-minus-net exactly once; qty <= 0 lines refuse
 *   explicitly; an explicit warehouse outside the rep's load scope
 *   refuses; a failed booking rolls its auto-created customer back.
 * - Case 2: the warehouse catalog carries retail only for staff AND
 *   driver reads (no cost/wholesale/credit/consumer keys at all).
 * - Case 3: approve/reject are conditional transitions — a second
 *   approve and a second reject fail with the real status, reject
 *   releases the reservation once and zeroes the line hold.
 * - Case 4: consolidation keeps the reservation, allocates per
 *   source warehouse with the unified {productId, qty,
 *   sourceWarehouseId} shape, refuses an inactive rep, and the real
 *   dispatch consumes the reservation, loads the van and marks the
 *   orders loaded.
 * - Case 5: conversion posts net lines with zero header discount and
 *   no second system cash discount; duplicate product lines at
 *   different frozen prices both post at their own price.
 * - Case 6: partial door delivery posts one sale from van stock at
 *   the frozen price with the actual tender, the rejected remainder
 *   stays in van stock with no warehouse release, trip counters
 *   land; a full door rejection posts no sale and moves no stock.
 *
 * HARNESS: schema adapted from pos-cash-discount.spec.ts (real
 * SalesWriteService.createSale) plus the pre-sales tables. Teardown
 * is db.destroy() only.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { VanPreSalesService } from '../../src/modules/delivery-reps/services/van-pre-sales.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { reserveLocationStock } from '../../src/common/utils/location-stock-ledger';

const TENANT = 't-pack4-presales';
const ACCOUNT = 'a-pack4-presales';
const WH_A = 10;
const WH_B = 11;
const VAN_LOC = 20;
const REP = 7;

const adminAuth: any = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['deliveryReps', 'accounting', 'sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
};

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  SalesWriteService.invalidateSettingsCache(TENANT);
  await pg.exec(`

    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, category_id bigint, supplier_id bigint, updated_at timestamptz);
    CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT false, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW(), import_receipt_id bigint);
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT now());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, rep_type text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, full_name text, branch_id bigint, updated_at timestamptz DEFAULT NOW(), permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, variance numeric DEFAULT 0, business_day text, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text DEFAULT 'EGP', type text DEFAULT 'percentage', default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric DEFAULT 0, location_id integer, supplier_name text, status text DEFAULT 'active', notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigint PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);

    CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE sales_orders (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, order_number text, customer_id bigint, customer_name text, customer_phone text, customer_address text, branch_id bigint, warehouse_location_id bigint, rep_id bigint, load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, order_source text, payment_terms text, subtotal numeric DEFAULT 0, discount_amount numeric DEFAULT 0, tax_amount numeric DEFAULT 0, total_amount numeric DEFAULT 0, status text, sale_id bigint, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text, notes text, delivery_date timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sales_order_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint, product_id bigint, product_name text, unit_name text, unit_multiplier numeric DEFAULT 1, quantity numeric, reserved_quantity numeric DEFAULT 0, delivered_quantity numeric DEFAULT 0, rejected_quantity numeric DEFAULT 0, unit_price numeric DEFAULT 0, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, discount numeric DEFAULT 0, total numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

function buildSales(db: Kysely<Database>): { sales: SalesWriteService; posting: AccountingPostingService } {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const authz = new SalesAuthorizationService(db);
  const sales = new SalesWriteService(
    db,
    new TransactionHelper(),
    new AuditService(db),
    authz,
    new SalesFinanceService(db),
    new SalesQueryService(db, authz),
    posting,
    new IdempotencyService(db),
    { hasFeature: () => false, hasFeatureForAuth: () => false } as never,
    {} as never,
  );
  return { sales, posting };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  // Week-1 feature lock defaults off; this spec drives the gated path, so enable explicitly.
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'vanPreSalesEnabled', value: 'true' }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'vanBogoEnabled', value: 'true' }).execute();
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'vanAutoCommissionEnabled', value: 'true' })
    .execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  for (const [id, code] of [
    [1110, '1110'],
    [1120, '1120'],
    [1130, '1130'],
    [1140, '1140'],
    [2120, '2120'],
    [4100, '4100'],
    [4300, '4300'],
    [5100, '5100'],
  ] as Array<[number, string]>) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, is_active: true, is_tax: false })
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
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main', default_stock_location_id: WH_A })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values([
      {
        id: WH_A,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Warehouse A',
        location_type: 'internal_warehouse',
        is_active: true,
      },
      {
        id: WH_B,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Warehouse B',
        location_type: 'internal_warehouse',
        is_active: true,
      },
      {
        id: VAN_LOC,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van 7',
        location_type: 'van_stock',
        is_active: true,
      },
    ])
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values([
      {
        id: REP,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Rep Seven',
        full_name: 'Rep Seven',
        phone: '01000000007',
        van_location_id: VAN_LOC,
        is_van_rep: true,
        is_active: true,
      },
      {
        id: 8,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Rep Eight',
        full_name: 'Rep Eight',
        phone: '01000000008',
        is_van_rep: true,
        is_active: false,
      },
    ])
    .execute();
  await anyDb
    .insertInto('customers')
    .values({
      id: 201,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Shop Customer',
      customer_type: 'retail',
      is_active: true,
      balance: 0,
      credit_limit: 0,
    })
    .execute();
  // Product 101: retail 100, credit/list 120. Product 102: retail 50.
  await anyDb
    .insertInto('products')
    .values([
      {
        id: 101,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Widget 101',
        stock_qty: 100,
        reserved_qty: 0,
        cost_price: 10,
        retail_price: 100,
        wholesale_price: 90,
        credit_price: 120,
        consumer_price: 130,
        min_selling_price: 1,
        is_active: true,
        item_type: 'product',
      },
      {
        id: 102,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Widget 102',
        stock_qty: 100,
        reserved_qty: 0,
        cost_price: 5,
        retail_price: 50,
        wholesale_price: 45,
        credit_price: 50,
        consumer_price: 55,
        min_selling_price: 1,
        is_active: true,
        item_type: 'product',
      },
    ])
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values([
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 101,
        branch_id: 1,
        location_id: WH_A,
        qty: 60,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 101,
        branch_id: 1,
        location_id: WH_B,
        qty: 40,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 102,
        branch_id: 1,
        location_id: WH_A,
        qty: 50,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 102,
        branch_id: 1,
        location_id: WH_B,
        qty: 50,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 101,
        branch_id: null,
        location_id: null,
        qty: 0,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 102,
        branch_id: null,
        location_id: null,
        qty: 0,
        reserved_qty: 0,
      },
    ])
    .execute();
}

async function orderRow(db: Kysely<Database>, id: number): Promise<any> {
  return (db as any).selectFrom('sales_orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}
async function orderItems(db: Kysely<Database>, orderId: number): Promise<any[]> {
  return (db as any)
    .selectFrom('sales_order_items')
    .selectAll()
    .where('sales_order_id', '=', orderId)
    .orderBy('id')
    .execute();
}
async function locStock(db: Kysely<Database>, productId: number, locationId: number): Promise<any> {
  return (db as any)
    .selectFrom('product_location_stock')
    .selectAll()
    .where('product_id', '=', productId)
    .where('location_id', '=', locationId)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirst();
}
async function expectCode(fn: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(fn, (err: any) => {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    return true;
  });
}

async function seedApprovedOrder(
  db: Kysely<Database>,
  opts: {
    orderNumber: string;
    warehouseId: number;
    status?: string;
    lines: Array<{ productId: number; qty: number; unitPrice: number; discount?: number }>;
    total?: number;
    discountAmount?: number;
    assignedRepId?: number | null;
    loadRequisitionId?: number | null;
    reserve?: boolean;
  },
): Promise<number> {
  const anyDb = db as any;
  const total = opts.total ?? opts.lines.reduce((s, l) => s + l.qty * l.unitPrice, 0);
  const [order] = await anyDb
    .insertInto('sales_orders')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      order_number: opts.orderNumber,
      customer_id: 201,
      customer_name: 'Shop Customer',
      branch_id: 1,
      warehouse_location_id: opts.warehouseId,
      rep_id: REP,
      assigned_rep_id: opts.assignedRepId ?? null,
      load_requisition_id: opts.loadRequisitionId ?? null,
      order_source: 'pre_sales_rep',
      payment_terms: 'cash',
      subtotal: total + (opts.discountAmount || 0),
      discount_amount: opts.discountAmount || 0,
      total_amount: total,
      status: opts.status || 'approved',
    })
    .returning('id')
    .execute();
  const orderId = Number(order.id);
  for (const line of opts.lines) {
    await anyDb
      .insertInto('sales_order_items')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        sales_order_id: orderId,
        product_id: line.productId,
        product_name: `Widget ${line.productId}`,
        unit_name: 'قطعة',
        unit_multiplier: 1,
        quantity: line.qty,
        reserved_quantity: opts.reserve === false ? 0 : line.qty,
        delivered_quantity: 0,
        rejected_quantity: 0,
        unit_price: line.unitPrice,
        discount: line.discount || 0,
        total: line.qty * line.unitPrice,
      })
      .execute();
  }
  if (opts.reserve !== false) {
    await reserveLocationStock(db as any, {
      tenantId: TENANT,
      accountId: ACCOUNT,
      locationId: opts.warehouseId,
      items: opts.lines.map((l) => ({ productId: l.productId, qty: l.qty })),
    });
  }
  return orderId;
}

async function main(): Promise<void> {
  // Case 1: server-only pricing, qty refusal, warehouse scope,
  // customer auto-create rollback.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await anyDb
        .insertInto('product_offers')
        .values({ tenant_id: TENANT, product_id: 101, offer_type: 'percent', value: 10, min_qty: 1, is_active: true })
        .execute();
      const service = new VanPreSalesService(db as any);
      // Client claims unitPrice 1; server: cash 100, offer 10% -> 90.
      const created = await service.createPreSalesOrder(REP, TENANT, ACCOUNT, {
        clientTxId: 'p7-van-pack4-presales-lifec-1',
        customerId: 201,
        paymentMethod: 'cash',
        warehouseLocationId: WH_A,
        items: [{ productId: 101, qty: 2, unitPrice: 1 } as any],
      });
      assert.equal(created.totalAmount, 180, 'total is server-priced 2 x 90, client price ignored');
      const row = await orderRow(db, created.orderId);
      assert.equal(Number(row.subtotal), 240, 'gross subtotal is list 120 x 2');
      assert.equal(Number(row.discount_amount), 60, 'header discount is list-minus-net once');
      const lines = await orderItems(db, created.orderId);
      assert.equal(Number(lines[0].unit_price), 90, 'line unit price is the server net price');
      assert.equal(Number(lines[0].reserved_quantity), 2, 'stock reserved at booking');

      await expectCode(
        () =>
          service.createPreSalesOrder(REP, TENANT, ACCOUNT, {
            clientTxId: 'p7-van-pack4-presales-lifec-2',
            customerId: 201,
            paymentMethod: 'cash',
            warehouseLocationId: WH_A,
            items: [
              { productId: 101, qty: 1 },
              { productId: 102, qty: 0 },
            ],
          }),
        'INVALID_PRESALE_QTY',
      );

      // Rep load history at WH_A closes his scope: WH_B refuses.
      await anyDb
        .insertInto('van_load_requisitions')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'VL-HIST',
          rep_id: REP,
          source_warehouse_id: WH_A,
          status: 'dispatched',
          requested_items: '[]',
        })
        .execute();
      await expectCode(
        () =>
          service.createPreSalesOrder(REP, TENANT, ACCOUNT, {
            clientTxId: 'p7-van-pack4-presales-lifec-3',
            customerId: 201,
            paymentMethod: 'cash',
            warehouseLocationId: WH_B,
            items: [{ productId: 101, qty: 1 }],
          }),
        'REP_WAREHOUSE_NOT_USABLE',
      );

      // Failed booking (insufficient stock) leaves no orphan customer.
      await assert.rejects(() =>
        service.createPreSalesOrder(REP, TENANT, ACCOUNT, {
          clientTxId: 'p7-van-pack4-presales-lifec-4',
          customerName: 'Orphan Shop',
          paymentMethod: 'cash',
          warehouseLocationId: WH_A,
          items: [{ productId: 101, qty: 9999 }],
        }),
      );
      const orphan = await anyDb
        .selectFrom('customers')
        .select('id')
        .where('name', '=', 'Orphan Shop')
        .where('tenant_id', '=', TENANT)
        .executeTakeFirst();
      assert.equal(orphan, undefined, 'auto-created customer rolled back with the failed order');
      console.log('case 1 passed: server pricing, qty/scope refusals, customer rollback');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: catalog retail only for staff and driver.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const service = new VanPreSalesService(db as any);
      for (const catalog of [
        await service.listWarehouseCatalog(TENANT, WH_A, {}),
        await service.listWarehouseCatalog(TENANT, WH_A, {}, REP),
      ]) {
        assert.ok(catalog.items.length >= 2, 'catalog lists products');
        for (const item of catalog.items) {
          for (const key of ['costPrice', 'wholesalePrice', 'creditPrice', 'consumerPrice']) {
            assert.ok(!(key in item), `${key} must never appear in the warehouse catalog`);
          }
          assert.ok(Number(item.retailPrice) > 0, 'retail price present');
        }
      }
      console.log('case 2 passed: catalog carries retail only for every caller');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: conditional approve/reject, single release.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const service = new VanPreSalesService(db as any);
      const created = await service.createPreSalesOrder(REP, TENANT, ACCOUNT, {
        clientTxId: 'p7-van-pack4-presales-lifec-5',
        customerId: 201,
        paymentMethod: 'cash',
        warehouseLocationId: WH_A,
        items: [{ productId: 102, qty: 3 }],
      });
      const approved = await service.approvePreSalesOrder(created.orderId, 1, TENANT, ACCOUNT);
      assert.equal(approved.status, 'approved');
      await expectCode(() => service.approvePreSalesOrder(created.orderId, 1, TENANT, ACCOUNT), 'INVALID_ORDER_STATUS');
      const before = await locStock(db, 102, WH_A);
      assert.equal(Number(before.reserved_qty), 3, 'reservation held after approve');
      const rejected = await service.rejectPreSalesOrder(created.orderId, 1, TENANT, ACCOUNT, 'spec');
      assert.equal(rejected.status, 'rejected');
      const after = await locStock(db, 102, WH_A);
      assert.equal(Number(after.reserved_qty), 0, 'reject released the reservation');
      const lines = await orderItems(db, created.orderId);
      assert.equal(Number(lines[0].reserved_quantity), 0, 'reject zeroed the line hold');
      await expectCode(
        () => service.rejectPreSalesOrder(created.orderId, 1, TENANT, ACCOUNT, 'again'),
        'INVALID_ORDER_STATUS',
      );
      const still = await locStock(db, 102, WH_A);
      assert.equal(Number(still.reserved_qty), 0, 'second reject released nothing more');
      console.log('case 3 passed: conditional transitions, single release');
    } finally {
      await db.destroy();
    }
  }

  // Case 4: consolidation keeps reservation, per-source permits,
  // dispatch loads the van and marks orders loaded.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const { posting } = buildSales(db);
      const service = new VanPreSalesService(db as any);
      const orderA = await seedApprovedOrder(db, {
        orderNumber: 'SO-P4-A',
        warehouseId: WH_A,
        lines: [{ productId: 101, qty: 2, unitPrice: 90 }],
      });
      const orderB = await seedApprovedOrder(db, {
        orderNumber: 'SO-P4-B',
        warehouseId: WH_B,
        lines: [{ productId: 102, qty: 3, unitPrice: 50 }],
      });
      await expectCode(
        () =>
          service.consolidatePreSalesOrdersToRequisition(TENANT, ACCOUNT, 1, { orderIds: [orderA], targetRepId: 8 }),
        'REP_INACTIVE',
      );
      const res = await service.consolidatePreSalesOrdersToRequisition(TENANT, ACCOUNT, 1, {
        orderIds: [orderA, orderB],
        targetRepId: REP,
      });
      assert.equal(res.requisitionIds.length, 2, 'one requisition per source warehouse');
      for (const [orderId, wh] of [
        [orderA, WH_A],
        [orderB, WH_B],
      ] as Array<[number, number]>) {
        const row = await orderRow(db, orderId);
        assert.equal(row.status, 'allocated_for_load', 'order allocated, not converted');
        assert.equal(Number(row.assigned_rep_id), REP, 'assigned rep recorded');
        assert.ok(Number(row.load_requisition_id) > 0, 'linked to its requisition');
        const lines = await orderItems(db, orderId);
        assert.ok(Number(lines[0].reserved_quantity) > 0, 'line reservation kept');
        const stock = await locStock(db, Number(lines[0].product_id), wh);
        assert.ok(Number(stock.reserved_qty) > 0, 'warehouse reservation kept after consolidation');
      }
      const reqs = await (db as any)
        .selectFrom('van_load_requisitions')
        .selectAll()
        .where('tenant_id', '=', TENANT)
        .orderBy('id')
        .execute();
      assert.equal(reqs.length, 2);
      for (const req of reqs) {
        const items = JSON.parse(req.requested_items);
        assert.equal(items.length, 1);
        assert.equal(Number(items[0].qty), Number(items[0].requestedQty), 'unified qty shape');
        assert.equal(
          Number(items[0].sourceWarehouseId),
          Number(req.source_warehouse_id),
          'item source = permit source',
        );
        assert.ok(Number(items[0].productId) > 0, 'item productId present');
      }

      // Real dispatch of the WH_A permit: reservation consumed, van
      // loaded, order loaded.
      const vanService = new VanSalesService(db as any, new AuditService(db), {} as never, posting);
      const reqA = reqs.find((r: any) => Number(r.source_warehouse_id) === WH_A);
      const dispatched = await vanService.approveAndDispatchRequisition(TENANT, ACCOUNT, Number(reqA.id), 1);
      assert.ok(dispatched.tripId > 0, 'dispatch opened a trip');
      const rowA = await orderRow(db, orderA);
      assert.equal(rowA.status, 'loaded', 'allocated order becomes loaded at dispatch');
      const whAStock = await locStock(db, 101, WH_A);
      assert.equal(Number(whAStock.qty), 58, 'warehouse stock moved out');
      assert.equal(Number(whAStock.reserved_qty), 0, 'reservation consumed at dispatch');
      const vanStock = await locStock(db, 101, VAN_LOC);
      assert.equal(Number(vanStock.qty), 2, 'goods are on the van');
      const rowB = await orderRow(db, orderB);
      assert.equal(rowB.status, 'allocated_for_load', 'other warehouse order still allocated');
      console.log('case 4 passed: consolidation keeps hold, dispatch loads + marks loaded');
    } finally {
      await db.destroy();
    }
  }

  // Case 5: conversion net total, no double discount, duplicate lines.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await anyDb
        .insertInto('settings')
        .values({ tenant_id: TENANT, key: 'cashDiscountPercent', value: '5' })
        .execute();
      await anyDb
        .insertInto('cashier_shifts')
        .values({
          id: 1,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'SHIFT-1',
          opened_by: 1,
          status: 'open',
          branch_id: 1,
          location_id: WH_A,
          opening_cash: 0,
          expected_cash: 0,
        })
        .execute();
      const { sales } = buildSales(db);
      const service = new VanPreSalesService(db as any, sales as never);
      // Net lines 2x90 + 1x80 (same product, different frozen price),
      // header discount 60 already inside the net prices.
      const orderId = await seedApprovedOrder(db, {
        orderNumber: 'SO-P4-CONV',
        warehouseId: WH_A,
        lines: [
          { productId: 101, qty: 2, unitPrice: 90, discount: 60 },
          { productId: 101, qty: 1, unitPrice: 80, discount: 40 },
        ],
        total: 260,
        discountAmount: 100,
      });
      const converted = await service.convertPreSalesOrderToInvoice(orderId, adminAuth, {
        paymentMethod: 'cash',
      } as any);
      assert.equal(converted.ok, true);
      const sale = await anyDb
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', converted.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(sale.total), 260, 'sale total equals the order net total, discount applied once');
      assert.equal(Number(sale.discount), 0, 'no header discount re-applied');
      assert.equal(Number(sale.system_cash_discount_amount || 0), 0, 'system cash discount suppressed');
      const saleItems = await anyDb
        .selectFrom('sale_items')
        .selectAll()
        .where('sale_id', '=', converted.saleId)
        .orderBy('unit_price', 'desc')
        .execute();
      assert.equal(saleItems.length, 2, 'both duplicate-product lines posted');
      assert.equal(Number(saleItems[0].unit_price), 90);
      assert.equal(Number(saleItems[1].unit_price), 80, 'second line kept its own frozen price');
      const row = await orderRow(db, orderId);
      assert.equal(row.status, 'converted');
      console.log('case 5 passed: conversion total exact, duplicate lines keep prices');
    } finally {
      await db.destroy();
    }
  }

  // Case 6: partial delivery + door rejection from van stock.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await anyDb
        .insertInto('settings')
        .values({ tenant_id: TENANT, key: 'cashDiscountPercent', value: '5' })
        .execute();
      const { sales } = buildSales(db);
      const service = new VanPreSalesService(db as any, sales as never);
      // Open trip with 5 x 101 on the van (loaded earlier).
      const [trip] = await anyDb
        .insertInto('van_sales_trips')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: REP,
          van_location_id: VAN_LOC,
          source_warehouse_id: WH_A,
          status: 'open',
          settlement_status: 'open',
          loaded_amount: 450,
          sales_amount: 0,
          cash_collected: 0,
          credit_sales: 0,
        })
        .returning('id')
        .execute();
      await anyDb
        .insertInto('product_location_stock')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: 101,
          branch_id: 1,
          location_id: VAN_LOC,
          qty: 5,
          reserved_qty: 0,
        })
        .execute();
      const whBefore = await locStock(db, 101, WH_A);

      const partialId = await seedApprovedOrder(db, {
        orderNumber: 'SO-P4-PART',
        warehouseId: WH_A,
        status: 'loaded',
        assignedRepId: REP,
        lines: [{ productId: 101, qty: 3, unitPrice: 90 }],
        reserve: false,
      });
      const partialItems = await orderItems(db, partialId);
      const delivered = await service.deliverPreSalesOrder(REP, TENANT, ACCOUNT, partialId, {
        tripId: Number(trip.id),
        paymentMethod: 'cash',
        items: [{ salesOrderItemId: Number(partialItems[0].id), deliveredQty: 2, rejectedQty: 1 }],
      });
      assert.equal(delivered.status, 'partially_delivered');
      assert.equal(delivered.deliveredTotal, 180, 'delivered total at frozen price');
      assert.equal(delivered.paidAmount, 180, 'actual paid recorded');
      const sale = await anyDb
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', delivered.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(sale.total), 180, 'sale total exact, no second cash discount');
      assert.equal(Number(sale.location_id), VAN_LOC, 'sale leaves van stock');
      assert.equal(Number(sale.delivery_rep_id), REP, 'sale attributed to assigned rep');
      assert.equal(Number(sale.van_trip_id), Number(trip.id), 'sale attributed to the open trip');
      const vanAfterPartial = await locStock(db, 101, VAN_LOC);
      assert.equal(Number(vanAfterPartial.qty), 3, 'rejected remainder stays in van stock');
      const whAfter = await locStock(db, 101, WH_A);
      assert.equal(Number(whAfter.qty), Number(whBefore.qty), 'warehouse qty untouched by door outcome');
      assert.equal(Number(whAfter.reserved_qty), Number(whBefore.reserved_qty), 'no warehouse reservation release');
      const partialRow = await orderRow(db, partialId);
      assert.equal(partialRow.status, 'partially_delivered');
      assert.equal(partialRow.actual_payment_method, 'cash');
      assert.ok(partialRow.delivered_at, 'delivered_at stamped');
      const partialLines = await orderItems(db, partialId);
      assert.equal(Number(partialLines[0].delivered_quantity), 2);
      assert.equal(Number(partialLines[0].rejected_quantity), 1);
      const tripRow = await anyDb
        .selectFrom('van_sales_trips')
        .selectAll()
        .where('id', '=', Number(trip.id))
        .executeTakeFirstOrThrow();
      assert.equal(Number(tripRow.sales_amount), 180, 'trip sales counter landed');
      assert.equal(Number(tripRow.cash_collected), 180, 'trip cash custody landed');

      // Full door rejection: no sale, no stock movement.
      const rejectId = await seedApprovedOrder(db, {
        orderNumber: 'SO-P4-DOOR',
        warehouseId: WH_A,
        status: 'loaded',
        assignedRepId: REP,
        lines: [{ productId: 101, qty: 2, unitPrice: 90 }],
        reserve: false,
      });
      const rejectItems = await orderItems(db, rejectId);
      const door = await service.deliverPreSalesOrder(REP, TENANT, ACCOUNT, rejectId, {
        tripId: Number(trip.id),
        paymentMethod: 'cash',
        paidAmount: 0,
        items: [{ salesOrderItemId: Number(rejectItems[0].id), deliveredQty: 0, rejectedQty: 2 }],
      });
      assert.equal(door.status, 'door_rejected');
      assert.equal(door.saleId, null, 'door rejection posts no sale');
      const vanFinal = await locStock(db, 101, VAN_LOC);
      assert.equal(Number(vanFinal.qty), 3, 'door-rejected goods stay on the van');
      const salesCount = await anyDb.selectFrom('sales').select('id').where('tenant_id', '=', TENANT).execute();
      assert.equal(salesCount.length, 1, 'exactly one sale across both door outcomes');
      console.log('case 6 passed: partial delivery + door rejection, remainder on van');
    } finally {
      await db.destroy();
    }
  }

  console.log('van-pack4-presales-lifecycle checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
