/*
 * INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: counter POS overpayment
 * allocation driving the REAL SalesWriteService create/cancel/edit on
 * PGlite. The five Neon/Mahmoud cases (A-E), journal legs, retained
 * drawer cash, snapshot freeze for every customer case, explicit
 * electronic disposition, no-customer/mixed legs, idempotent replay,
 * custom-account cancel-keeps-payment, snapshot refresh on edit /
 * payment adjustment, and edit lock.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import { resolve } from 'node:path';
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
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { idempotencyStorage } from '../../src/core/idempotency/idempotency.context';

const TENANT = 't1';
const ACCOUNT = 'a1';
/** Loose Kysely handle for harness inserts/reads: the generated Database type
 *  requires full insert shapes, so the harness seeds and reads through this
 *  handle instead of an `any` cast (the repo pins zero new `any` casts). */
type LooseDb = Kysely<Record<string, Record<string, unknown>>>;
function loose(db: Kysely<Database>): LooseDb {
  return db as unknown as LooseDb;
}

/** One sale line as the harness builds it (price + optional modifier legs). */
interface SaleLineInput {
  productId: number;
  qty: number;
  price: number;
  priceType?: string;
  unitMultiplier?: number;
  modifiers?: Array<{ optionId: number; productId?: number; qty: number; price: number }>;
}

const MANAGER_PIN = '1234';

const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['sales', 'canEditPrice'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  SalesWriteService.invalidateSettingsCache(TENANT);
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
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
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, import_receipt_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    ALTER TABLE customers ADD COLUMN price_list_id bigint;
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, name text, type text, is_default boolean DEFAULT false, is_active boolean DEFAULT true, default_discount_percent numeric DEFAULT 0);
    CREATE TABLE price_list_items (id bigint PRIMARY KEY, tenant_id text, price_list_id bigint, product_id bigint, category_id bigint, min_quantity numeric DEFAULT 0, fixed_price numeric, discount_percent numeric);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, pos_terminal_code varchar(32), transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, customer_balance_snapshot jsonb, account_excess_amount numeric DEFAULT 0, prior_balance_applied_amount numeric DEFAULT 0, store_credit_granted_amount numeric DEFAULT 0);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, account_excess_amount numeric DEFAULT 0, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigint PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, account_id text, group_id bigint, name text, price numeric, cost_price numeric, component_product_id bigint, consumption_qty numeric, is_active boolean DEFAULT true, is_default boolean DEFAULT false, display_order int);
    CREATE TABLE pos_modifier_groups (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, selection_type text, is_mandatory boolean DEFAULT false, min_selections int DEFAULT 0, max_selections int DEFAULT 10, display_order int DEFAULT 0, is_active boolean DEFAULT true, is_splittable_in_half boolean DEFAULT false);
    CREATE TABLE product_pos_modifiers (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, modifier_group_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, opened_by bigint, status text, branch_id bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), completed_at timestamptz, request_hash text, created_by_user_id bigint, error_code text);
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT true, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE addons (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, price numeric, cost_price numeric, is_active boolean DEFAULT true, created_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
  `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = loose(db);
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'managerPin', value: '"1234"' }).execute();
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'requireCashierShiftForSales', value: 'false' })
    .execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 2, tenant_id: TENANT, username: 'cashier', role: 'cashier', is_active: true })
    .execute();
  // Credit customer for the edit blocks: an edit that raises the total
  // creates a new debt, and a debt requires a customer with headroom.
  await anyDb
    .insertInto('customers')
    .values({
      id: 201,
      tenant_id: TENANT,
      name: 'عميل آجل',
      balance: 0,
      credit_limit: 1000000,
      is_credit_blocked: false,
      is_active: true,
    })
    .execute();
  const accounts: Array<[number, string]> = [
    [1110, '1110'],
    [1120, '1120'],
    [1130, '1130'],
    [1140, '1140'],
    [2120, '2120'],
    [2150, '2150'],
    [4100, '4100'],
    [4300, '4300'],
    [5100, '5100'],
  ];
  for (const [id, code] of accounts) {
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
    .values({ id: 1, tenant_id: TENANT, name: 'Main', default_stock_location_id: 10 })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 10,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Main warehouse',
      location_type: 'internal_warehouse',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: 101,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Widget 101',
      stock_qty: 100,
      cost_price: 10,
      retail_price: 100,
      wholesale_price: 100,
      min_selling_price: 1,
      is_active: true,
      item_type: 'product',
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: 101,
      branch_id: 1,
      location_id: 10,
      qty: 100,
    })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: 102,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Component 102',
      stock_qty: 100,
      cost_price: 4,
      retail_price: 20,
      wholesale_price: 20,
      min_selling_price: 1,
      is_active: true,
      item_type: 'product',
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: 102,
      branch_id: 1,
      location_id: 10,
      qty: 100,
    })
    .execute();
  await anyDb
    .insertInto('pos_modifier_groups')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Extras',
      selection_type: 'multiple',
      is_mandatory: false,
      min_selections: 0,
      max_selections: 10,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('product_pos_modifiers')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 101, modifier_group_id: 1 })
    .execute();
  await anyDb
    .insertInto('pos_modifier_options')
    .values({
      id: 501,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      group_id: 1,
      name: 'Extra cheese',
      price: 5,
      cost_price: 0,
      component_product_id: 102,
      consumption_qty: 2,
      is_active: true,
    })
    .execute();
}

function buildService(db: Kysely<Database>): SalesWriteService {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const authz = new SalesAuthorizationService(db);
  const finance = new SalesFinanceService(db);
  const query = new SalesQueryService(db, authz);
  const idempotency = new IdempotencyService(db);
  const tx = new TransactionHelper();
  const audit = new AuditService(db);
  const planFeatures = {
    hasFeature: (_planId: unknown, _extra: unknown, feature: string) => feature === 'restaurant' || feature === 'pos',
    hasFeatureForAuth: (_auth: unknown, feature: string) => feature === 'restaurant' || feature === 'pos',
  };
  const returnsStub = {};
  return new SalesWriteService(
    db,
    tx,
    audit,
    authz,
    finance,
    query,
    posting,
    idempotency,
    planFeatures as never,
    returnsStub as never,
  );
}

function cardPayload(items: SaleLineInput[]): Record<string, unknown> {
  // The total must include the modifier option prices, or createSale
  // sees a remaining debt and refuses without a customer.
  const total = items.reduce((sum, item) => {
    const mods = (item.modifiers || []).reduce(
      (mSum: number, mod) => mSum + Number(mod.price || 0) * Number(mod.qty || 1),
      0,
    );
    return sum + (Number(item.price || 0) + mods) * Number(item.qty || 0);
  }, 0);
  return {
    items,
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'card',
    payments: [{ paymentChannel: 'card', amount: total }],
    tenderedAmount: 0,
    branchId: 1,
    locationId: 10,
    source: 'dashboard',
  };
}

function editPayload(items: SaleLineInput[]): Record<string, unknown> {
  return {
    ...cardPayload(items),
    customerId: 201,
    editReason: 'تصحيح الكمية بعد مراجعة العميل',
  };
}

function widgetItem(qty: number): SaleLineInput {
  return { productId: 101, qty, price: 100, priceType: 'retail', unitMultiplier: 1 };
}

function widgetModifierItem(qty: number): SaleLineInput {
  return {
    productId: 101,
    qty,
    price: 100,
    priceType: 'retail',
    unitMultiplier: 1,
    modifiers: [{ optionId: 501, productId: 102, qty: 1, price: 5 }],
  };
}

async function createAndGetId(
  service: SalesWriteService,
  payload: Record<string, unknown>,
  auth: AuthContext,
): Promise<number> {
  const created = (await service.createSale(payload as never, auth)) as unknown as {
    sale?: { id?: unknown };
    saleId?: unknown;
    id?: unknown;
  };
  const id = Number(created?.sale?.id ?? created?.saleId ?? created?.id);
  assert.ok(
    Number.isInteger(id) && id > 0,
    `createSale must return a sale id, got ${JSON.stringify(created)?.slice(0, 120)}`,
  );
  return id;
}

async function movementRows(db: Kysely<Database>, saleId: number): Promise<Array<Record<string, unknown>>> {
  return loose(db)
    .selectFrom('stock_movements')
    .selectAll()
    .where('reference_type', '=', 'sale')
    .where('reference_id', '=', saleId)
    .orderBy('id', 'asc')
    .execute();
}

async function locationQtyFor(db: Kysely<Database>, productId: number): Promise<number> {
  const row = await loose(db)
    .selectFrom('product_location_stock')
    .select('qty')
    .where('tenant_id', '=', TENANT)
    .where('product_id', '=', productId)
    .where('location_id', '=', 10)
    .executeTakeFirstOrThrow();
  return Number(row.qty);
}

interface PosCase {
  name: string;
  priorBalance: number;
  priorStore: number;
  invoice: number;
  payments: Array<{ paymentChannel: string; amount: number }>;
  storeCreditUsed?: number;
  excessDisposition?: 'change' | 'account';
  paymentType?: string;
  paymentChannel?: string;
  source?: string;
  orderType?: string;
  collectionStatus?: string;
  tenderedAmount?: number;
  retainedAmount?: number;
  treasuryAmount?: number;
  endingBalance: number;
  endingStore: number;
  appliedToPrior: number;
  newStore: number;
}

async function runCase(c: PosCase): Promise<void> {
  const { db } = await makeDb();
  try {
    await seedFoundation(db);
    const anyDb = loose(db);
    await anyDb
      .updateTable('customers')
      .set({ balance: c.priorBalance, store_credit_balance: c.priorStore })
      .where('id', '=', 201)
      .execute();
    await anyDb
      .updateTable('products')
      .set({ retail_price: c.invoice, wholesale_price: c.invoice })
      .where('id', '=', 101)
      .execute();
    const service = buildService(db);
    const paidNow = c.payments.reduce((sum, p) => sum + p.amount, 0);
    const saleId = await createAndGetId(
      service,
      {
        items: [{ productId: 101, qty: 1, price: c.invoice, priceType: 'retail', unitMultiplier: 1 }],
        discount: 0,
        taxRate: 0,
        customerId: 201,
        paymentType: c.paymentType || 'cash',
        paymentChannel: c.paymentChannel || c.payments[0]?.paymentChannel || 'credit',
        payments: c.payments,
        tenderedAmount: c.tenderedAmount || 0,
        storeCreditUsed: c.storeCreditUsed || 0,
        ...(c.excessDisposition ? { excessDisposition: c.excessDisposition } : {}),
        branchId: 1,
        locationId: 10,
        source: c.source || 'pos',
        orderType: c.orderType || 'takeaway',
        ...(c.collectionStatus ? { collectionStatus: c.collectionStatus } : {}),
      },
      adminAuth,
    );
    const customer = await anyDb
      .selectFrom('customers')
      .select(['balance', 'store_credit_balance'])
      .where('id', '=', 201)
      .executeTakeFirstOrThrow();
    assert.equal(Number(customer.balance), c.endingBalance, `${c.name}: ending balance`);
    assert.equal(Number(customer.store_credit_balance), c.endingStore, `${c.name}: ending store credit`);
    const sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirstOrThrow();
    const snapshot =
      typeof sale.customer_balance_snapshot === 'string'
        ? JSON.parse(sale.customer_balance_snapshot as string)
        : (sale.customer_balance_snapshot as Record<string, number>);
    assert.ok(snapshot, `${c.name}: snapshot frozen`);
    assert.equal(Number(snapshot.priorBalance), c.priorBalance, `${c.name}: snapshot prior`);
    assert.equal(Number(snapshot.invoiceTotal), c.invoice, `${c.name}: snapshot invoice`);
    assert.equal(Number(snapshot.paidNow), paidNow, `${c.name}: snapshot paid now`);
    assert.equal(Number(snapshot.appliedToPriorBalance), c.appliedToPrior, `${c.name}: snapshot applied prior`);
    assert.equal(Number(snapshot.newStoreCredit), c.newStore, `${c.name}: snapshot new store`);
    assert.equal(Number(snapshot.endingBalance), c.endingBalance, `${c.name}: snapshot ending`);
    assert.equal(Number(snapshot.endingStoreCredit), c.endingStore, `${c.name}: snapshot ending store`);
    // paid_amount is invoice-applied only; legs retain the money taken.
    const collectible = c.invoice - (c.storeCreditUsed || 0);
    assert.equal(Number(sale.paid_amount), Math.min(paidNow, collectible), `${c.name}: paid_amount applied only`);
    const legs = await anyDb.selectFrom('sale_payments').selectAll().where('sale_id', '=', saleId).execute();
    assert.equal(
      legs.reduce((sum, l) => sum + Number(l.amount), 0),
      c.retainedAmount ?? paidNow,
      `${c.name}: legs retain money taken`,
    );
    assert.equal(
      legs.reduce((sum, l) => sum + Number(l.applied_amount), 0),
      Math.min(paidNow, collectible),
      `${c.name}: legs applied split`,
    );
    assert.equal(
      legs.reduce((sum, l) => sum + Number(l.account_excess_amount || 0), 0),
      c.appliedToPrior + c.newStore,
      `${c.name}: legs excess split`,
    );
    // Journal balances and carries the account legs.
    const lines = await anyDb.selectFrom('journal_entry_lines').selectAll().execute();
    const debit = lines.reduce((sum, l) => sum + Number(l.debit || 0), 0);
    const credit = lines.reduce((sum, l) => sum + Number(l.credit || 0), 0);
    assert.equal(debit, credit, `${c.name}: journal balanced`);
    if (c.appliedToPrior > 0) {
      assert.ok(
        lines.some((l) => Number(l.account_id) === 1130 && Number(l.credit) === c.appliedToPrior),
        `${c.name}: Cr1130 prior applied`,
      );
    }
    if (c.newStore > 0) {
      assert.ok(
        lines.some((l) => Number(l.account_id) === 2150 && Number(l.credit) === c.newStore),
        `${c.name}: Cr2150 store granted`,
      );
    }
    if ((c.storeCreditUsed || 0) > 0) {
      assert.ok(
        lines.some((l) => Number(l.account_id) === 2150 && Number(l.debit) === c.storeCreditUsed),
        `${c.name}: Dr2150 store used`,
      );
    }
    // Drawer/treasury keeps retained cash.
    const cashRetained = c.payments.filter((p) => p.paymentChannel === 'cash').reduce((sum, p) => sum + p.amount, 0);
    const treasury = await anyDb
      .selectFrom('treasury_transactions')
      .selectAll()
      .where('reference_id', '=', saleId)
      .execute();
    assert.equal(
      treasury.reduce((sum, t) => sum + Number(t.amount), 0),
      c.treasuryAmount ?? cashRetained,
      `${c.name}: treasury retained cash`,
    );
  } finally {
    await db.destroy();
  }
  console.log(`  case ${c.name} passed`);
}

async function main(): Promise<void> {
  // The five binding cases.
  await runCase({
    name: 'A prior10000 inv2000 paid3000',
    priorBalance: 10000,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 3000 }],
    excessDisposition: 'account',
    endingBalance: 9000,
    endingStore: 0,
    appliedToPrior: 1000,
    newStore: 0,
  });
  await runCase({
    name: 'B prior10000 inv2000 paid1000 partial',
    priorBalance: 10000,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 1000 }],
    paymentType: 'credit',
    endingBalance: 11000,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'C prior0 inv5000 paid7000 store',
    priorBalance: 0,
    priorStore: 0,
    invoice: 5000,
    payments: [{ paymentChannel: 'cash', amount: 7000 }],
    excessDisposition: 'account',
    endingBalance: 0,
    endingStore: 2000,
    appliedToPrior: 0,
    newStore: 2000,
  });
  await runCase({
    name: 'D prior500 inv2000 paid3000 split',
    priorBalance: 500,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 3000 }],
    excessDisposition: 'account',
    endingBalance: 0,
    endingStore: 500,
    appliedToPrior: 500,
    newStore: 500,
  });
  await runCase({
    name: 'E store2000 inv3000 paid1000',
    priorBalance: 0,
    priorStore: 2000,
    invoice: 3000,
    payments: [{ paymentChannel: 'cash', amount: 1000 }],
    storeCreditUsed: 2000,
    endingBalance: 0,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  // Owner device case: cash preset, customer selected, 600 of 765 —
  // remainder 165 posts to the account without pressing آجل first.
  await runCase({
    name: 'partial cash preset 600 of 765 prior3180',
    priorBalance: 3180,
    priorStore: 0,
    invoice: 765,
    payments: [{ paymentChannel: 'cash', amount: 600 }],
    paymentType: 'cash',
    endingBalance: 3345,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  // Electronic excess goes to account only with explicit disposition.
  await runCase({
    name: 'electronic excess explicit account',
    priorBalance: 0,
    priorStore: 0,
    invoice: 5000,
    payments: [{ paymentChannel: 'card', amount: 7000 }],
    excessDisposition: 'account',
    endingBalance: 0,
    endingStore: 2000,
    appliedToPrior: 0,
    newStore: 2000,
  });
  // Mixed legs: cash + card excess retained together.
  await runCase({
    name: 'mixed legs excess',
    priorBalance: 1000,
    priorStore: 0,
    invoice: 2000,
    payments: [
      { paymentChannel: 'cash', amount: 1500 },
      { paymentChannel: 'card', amount: 1500 },
    ],
    excessDisposition: 'account',
    endingBalance: 0,
    endingStore: 0,
    appliedToPrior: 1000,
    newStore: 0,
  });

  // Snapshot freezes for EVERY customer case, not only excess.
  await runCase({
    name: 'snapshot exact prior0',
    priorBalance: 0,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 2000 }],
    endingBalance: 0,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'snapshot partial prior0',
    priorBalance: 0,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 1000 }],
    paymentType: 'credit',
    endingBalance: 1000,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'snapshot unpaid credit prior10000',
    priorBalance: 10000,
    priorStore: 0,
    invoice: 2000,
    payments: [],
    paymentType: 'credit',
    paymentChannel: 'credit',
    endingBalance: 12000,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'snapshot cash change prior500',
    priorBalance: 500,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 3000 }],
    tenderedAmount: 3000,
    excessDisposition: 'change',
    retainedAmount: 2000,
    treasuryAmount: 2000,
    endingBalance: 500,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'snapshot prior store partly used',
    priorBalance: 0,
    priorStore: 2000,
    invoice: 1000,
    payments: [],
    paymentType: 'cash',
    paymentChannel: 'cash',
    storeCreditUsed: 1000,
    endingBalance: 0,
    endingStore: 1000,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'snapshot delivery prepaid exact',
    priorBalance: 700,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'instapay', amount: 2000 }],
    orderType: 'delivery',
    collectionStatus: 'prepaid_online',
    endingBalance: 700,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });
  await runCase({
    name: 'snapshot dashboard exact',
    priorBalance: 700,
    priorStore: 0,
    invoice: 2000,
    payments: [{ paymentChannel: 'cash', amount: 2000 }],
    source: 'dashboard',
    endingBalance: 700,
    endingStore: 0,
    appliedToPrior: 0,
    newStore: 0,
  });

  // No customer: cash change only, electronic overpay refused.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = loose(db);
      await anyDb
        .updateTable('products')
        .set({ retail_price: 2000, wholesale_price: 2000 })
        .where('id', '=', 101)
        .execute();
      const service = buildService(db);
      await assert.rejects(
        service.createSale(
          {
            items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
            discount: 0,
            taxRate: 0,
            paymentType: 'cash',
            paymentChannel: 'card',
            payments: [{ paymentChannel: 'card', amount: 3000 }],
            tenderedAmount: 0,
            branchId: 1,
            locationId: 10,
            source: 'pos',
            orderType: 'takeaway',
          } as never,
          adminAuth,
        ),
        /عميل/,
        'electronic overpay without customer refused',
      );
      const saleId = await createAndGetId(
        service,
        {
          items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
          discount: 0,
          taxRate: 0,
          paymentType: 'cash',
          paymentChannel: 'cash',
          payments: [{ paymentChannel: 'cash', amount: 3000 }],
          tenderedAmount: 3000,
          branchId: 1,
          locationId: 10,
          source: 'pos',
          orderType: 'takeaway',
        },
        adminAuth,
      );
      const sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirstOrThrow();
      assert.equal(Number(sale.change_amount), 1000, 'cash change without customer');
      assert.equal(Number(sale.paid_amount), 2000, 'paid applied only');
      for (const disposition of [undefined, 'change'] as const) {
        await assert.rejects(
          service.createSale(
            {
              items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
              discount: 0,
              taxRate: 0,
              customerId: 201,
              paymentType: 'cash',
              paymentChannel: 'card',
              payments: [{ paymentChannel: 'card', amount: 3000 }],
              tenderedAmount: 0,
              ...(disposition ? { excessDisposition: disposition } : {}),
              branchId: 1,
              locationId: 10,
              source: 'pos',
              orderType: 'takeaway',
            } as never,
            adminAuth,
          ),
          /صراحةً/,
          `electronic excess disposition ${disposition || 'omitted'} refused`,
        );
      }
      // Delivery account excess refused with a specific error.
      await assert.rejects(
        service.createSale(
          {
            items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
            discount: 0,
            taxRate: 0,
            customerId: 201,
            paymentType: 'cash',
            paymentChannel: 'cash',
            payments: [{ paymentChannel: 'cash', amount: 3000 }],
            tenderedAmount: 0,
            excessDisposition: 'account',
            orderType: 'delivery',
            collectionStatus: 'prepaid_online',
            branchId: 1,
            locationId: 10,
            source: 'pos',
          } as never,
          adminAuth,
        ),
        /الكاشير|التوصيل/,
        'delivery account excess refused',
      );
    } finally {
      await db.destroy();
    }
    console.log('  no-customer + explicit electronic + delivery gates passed');
  }

  // Idempotent replay: same key posts once, balance moves once.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = loose(db);
      await anyDb.updateTable('customers').set({ balance: 500 }).where('id', '=', 201).execute();
      await anyDb
        .updateTable('products')
        .set({ retail_price: 2000, wholesale_price: 2000 })
        .where('id', '=', 101)
        .execute();
      const service = buildService(db);
      const payload = {
        items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
        discount: 0,
        taxRate: 0,
        customerId: 201,
        paymentType: 'cash',
        paymentChannel: 'cash',
        payments: [{ paymentChannel: 'cash', amount: 3000 }],
        tenderedAmount: 0,
        excessDisposition: 'account',
        branchId: 1,
        locationId: 10,
        source: 'pos',
        orderType: 'takeaway',
      };
      // Simulate the interceptor: reserve, create, finalize; the
      // replay then hits the service-level committed check.
      const idempotency = new IdempotencyService(db);
      const reservation = {
        tenantId: TENANT,
        accountId: ACCOUNT,
        idempotencyKey: 'pos-overpay-key-1',
        operationType: 'pos:create-sale',
        requestHash: 'spec-hash',
      };
      await idempotency.reserveOperation(reservation);
      const run = () =>
        idempotencyStorage.run({ idempotencyKey: 'pos-overpay-key-1', operationType: 'pos:create-sale' }, () =>
          service.createSale(payload as never, adminAuth),
        );
      const first = (await run()) as { saleId?: unknown; sale?: { id?: unknown } };
      await idempotency.finalizeIfStillProcessing(reservation, {
        ok: true,
        saleId: Number(first.saleId ?? first.sale?.id),
      });
      await run();
      const sales = await anyDb.selectFrom('sales').selectAll().execute();
      assert.equal(sales.length, 1, 'idempotent replay posts one sale');
      const customer = await anyDb
        .selectFrom('customers')
        .select(['balance', 'store_credit_balance'])
        .where('id', '=', 201)
        .executeTakeFirstOrThrow();
      assert.equal(Number(customer.balance), 0, 'prior applied once');
      assert.equal(Number(customer.store_credit_balance), 500, 'store granted once');
    } finally {
      await db.destroy();
    }
    console.log('  idempotent replay passed');
  }

  // Cancel keeps the payment: case D cancelled leaves the whole 3000
  // on the customer account (prior 500 stays settled, invoice-applied
  // 2000 reallocates: no prior debt left, so store 500 + 2000).
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = loose(db);
      await anyDb.updateTable('customers').set({ balance: 500 }).where('id', '=', 201).execute();
      await anyDb
        .updateTable('products')
        .set({ retail_price: 2000, wholesale_price: 2000 })
        .where('id', '=', 101)
        .execute();
      const service = buildService(db);
      const saleId = await createAndGetId(
        service,
        {
          items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
          discount: 0,
          taxRate: 0,
          customerId: 201,
          paymentType: 'cash',
          paymentChannel: 'cash',
          payments: [{ paymentChannel: 'cash', amount: 3000 }],
          tenderedAmount: 0,
          excessDisposition: 'account',
          branchId: 1,
          locationId: 10,
          source: 'pos',
          orderType: 'takeaway',
        },
        adminAuth,
      );
      // Edit + payment-adjust are locked with the specific Arabic error.
      await assert.rejects(
        service.updateSale(
          saleId,
          {
            items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
            discount: 0,
            taxRate: 0,
            customerId: 201,
            paymentType: 'cash',
            paymentChannel: 'cash',
            payments: [{ paymentChannel: 'cash', amount: 2000 }],
            tenderedAmount: 0,
            branchId: 1,
            locationId: 10,
            source: 'pos',
            orderType: 'takeaway',
            editReason: 'تصحيح',
            managerPin: MANAGER_PIN,
          } as never,
          adminAuth,
        ),
        /زيادة مرحّلة/,
        'edit of account-excess sale locked',
      );
      await service.cancelSale(saleId, 'إلغاء بطلب العميل', MANAGER_PIN, adminAuth);
      const customer = await anyDb
        .selectFrom('customers')
        .select(['balance', 'store_credit_balance'])
        .where('id', '=', 201)
        .executeTakeFirstOrThrow();
      assert.equal(Number(customer.balance), 0, 'cancel: prior stays settled');
      assert.equal(
        Number(customer.store_credit_balance),
        2500,
        'cancel: retained 3000 stays on account (500 prior + 2500 store)',
      );
      const treasury = await anyDb
        .selectFrom('treasury_transactions')
        .selectAll()
        .where('reference_id', '=', saleId)
        .execute();
      assert.equal(
        treasury.reduce((sum, t) => sum + Number(t.amount), 0),
        3000,
        'cancel: no cash refund leaves the drawer',
      );
      const sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirstOrThrow();
      assert.equal(String(sale.status), 'cancelled');
      const snapshot =
        typeof sale.customer_balance_snapshot === 'string'
          ? JSON.parse(sale.customer_balance_snapshot as string)
          : (sale.customer_balance_snapshot as Record<string, unknown>);
      assert.ok(snapshot.cancelledReallocation, 'cancel: snapshot records the reallocation');
      const lines = await anyDb.selectFrom('journal_entry_lines').selectAll().execute();
      const debit = lines.reduce((sum, l) => sum + Number(l.debit || 0), 0);
      const credit = lines.reduce((sum, l) => sum + Number(l.credit || 0), 0);
      assert.equal(debit, credit, 'cancel: journals balanced in total');
      // Retained cash debit survives: no reversal credit on 1110.
      assert.ok(
        !lines.some((l) => Number(l.account_id) === 1110 && Number(l.credit) > 0),
        'cancel: retained cash never credited back',
      );
    } finally {
      await db.destroy();
    }
    console.log('  cancel-keeps-payment + edit lock passed');
  }

  // Custom cash/bank/customer accounts: keep-payment cancel identifies
  // retained legs from the source journal, not defaults.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = loose(db);
      for (const [id, code] of [
        [9110, '1111'],
        [9120, '1121'],
        [9130, '1131'],
      ] as const) {
        await anyDb
          .insertInto('accounting_accounts')
          .values({ id, tenant_id: TENANT, code, name_ar: code, is_active: true, is_tax: false })
          .execute();
      }
      await anyDb
        .updateTable('accounting_settings')
        .set({ cash_account_id: 9110, bank_account_id: 9120, customer_receivable_account_id: 9130 })
        .where('tenant_id', '=', TENANT)
        .execute();
      await anyDb
        .updateTable('customers')
        .set({ balance: 500, store_credit_balance: 1000 })
        .where('id', '=', 201)
        .execute();
      await anyDb
        .updateTable('products')
        .set({ retail_price: 3000, wholesale_price: 3000 })
        .where('id', '=', 101)
        .execute();
      const service = buildService(db);
      const saleId = await createAndGetId(
        service,
        {
          items: [{ productId: 101, qty: 1, price: 3000, priceType: 'retail', unitMultiplier: 1 }],
          discount: 0,
          taxRate: 0,
          customerId: 201,
          paymentType: 'cash',
          paymentChannel: 'mixed',
          payments: [
            { paymentChannel: 'cash', amount: 1500 },
            { paymentChannel: 'card', amount: 1500 },
          ],
          tenderedAmount: 0,
          storeCreditUsed: 1000,
          excessDisposition: 'account',
          branchId: 1,
          locationId: 10,
          source: 'pos',
          orderType: 'takeaway',
        },
        adminAuth,
      );
      await service.cancelSale(saleId, 'إلغاء بطلب العميل', MANAGER_PIN, adminAuth);
      const customer = await anyDb
        .selectFrom('customers')
        .select(['balance', 'store_credit_balance'])
        .where('id', '=', 201)
        .executeTakeFirstOrThrow();
      assert.equal(Number(customer.balance), 0, 'custom cancel: prior stays settled');
      assert.equal(Number(customer.store_credit_balance), 3500, 'custom cancel: wallet restored once + kept tender');
      const lines = await anyDb.selectFrom('journal_entry_lines').selectAll().execute();
      assert.equal(
        lines.reduce((sum, l) => sum + Number(l.debit || 0), 0),
        lines.reduce((sum, l) => sum + Number(l.credit || 0), 0),
        'custom cancel: journals balanced',
      );
      assert.ok(
        !lines.some((l) => [9110, 9120].includes(Number(l.account_id)) && Number(l.credit) > 0),
        'custom cancel: retained cash/bank never credited back',
      );
      assert.ok(
        lines.some((l) => Number(l.account_id) === 9130 && Number(l.credit) === 500),
        'custom cancel: prior applied on custom customer account stays',
      );
      const sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirstOrThrow();
      const snapshot =
        typeof sale.customer_balance_snapshot === 'string'
          ? JSON.parse(sale.customer_balance_snapshot as string)
          : (sale.customer_balance_snapshot as Record<string, unknown>);
      const cancelled = snapshot.cancelled as Record<string, number>;
      assert.equal(Number(cancelled.keptOnAccountAmount), 3000, 'custom cancel: whole retained tender kept');
      assert.equal(Number(cancelled.endingStoreCredit), 3500, 'custom cancel: snapshot ending store');
    } finally {
      await db.destroy();
    }
    console.log('  custom cash/bank/customer cancel passed');
  }

  // Snapshot re-freezes on sale edit.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = loose(db);
      await anyDb.updateTable('customers').set({ balance: 500 }).where('id', '=', 201).execute();
      await anyDb
        .updateTable('products')
        .set({ retail_price: 2000, wholesale_price: 2000 })
        .where('id', '=', 101)
        .execute();
      const service = buildService(db);
      const payload = {
        items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
        discount: 0,
        taxRate: 0,
        customerId: 201,
        paymentType: 'cash',
        paymentChannel: 'cash',
        payments: [{ paymentChannel: 'cash', amount: 2000 }],
        tenderedAmount: 0,
        branchId: 1,
        locationId: 10,
        source: 'dashboard',
        orderType: 'takeaway',
      };
      const saleId = await createAndGetId(service, payload, adminAuth);
      await service.updateSale(
        saleId,
        {
          ...payload,
          items: [{ productId: 101, qty: 1, price: 2500, priceType: 'retail', unitMultiplier: 1 }],
          editReason: 'تصحيح السعر',
          managerPin: MANAGER_PIN,
        } as never,
        adminAuth,
      );
      const sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirstOrThrow();
      const snapshot =
        typeof sale.customer_balance_snapshot === 'string'
          ? JSON.parse(sale.customer_balance_snapshot as string)
          : (sale.customer_balance_snapshot as Record<string, number>);
      assert.equal(Number(snapshot.priorBalance), 500, 'edit snapshot prior preserved');
      assert.equal(Number(snapshot.invoiceTotal), 2500, 'edit snapshot invoice refreshed');
      assert.equal(Number(snapshot.paidNow), 2000, 'edit snapshot paid refreshed');
      assert.equal(Number(snapshot.endingBalance), 1000, 'edit snapshot ending refreshed');
    } finally {
      await db.destroy();
    }
    console.log('  edit snapshot refresh passed');
  }

  // Snapshot re-freezes on payment adjustment; ordinary cancel keeps 0.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = loose(db);
      await anyDb.updateTable('customers').set({ balance: 500 }).where('id', '=', 201).execute();
      await anyDb
        .updateTable('products')
        .set({ retail_price: 2000, wholesale_price: 2000 })
        .where('id', '=', 101)
        .execute();
      const service = buildService(db);
      const payload = {
        items: [{ productId: 101, qty: 1, price: 2000, priceType: 'retail', unitMultiplier: 1 }],
        discount: 0,
        taxRate: 0,
        customerId: 201,
        paymentType: 'cash',
        paymentChannel: 'cash',
        payments: [{ paymentChannel: 'cash', amount: 2000 }],
        tenderedAmount: 0,
        branchId: 1,
        locationId: 10,
        source: 'pos',
        orderType: 'takeaway',
      };
      const saleId = await createAndGetId(service, payload, adminAuth);
      await service.adjustSalePayments(
        saleId,
        {
          payments: [{ paymentChannel: 'cash', amount: 1000 }],
          reason: 'تصحيح المدفوع',
          managerPin: MANAGER_PIN,
        } as never,
        adminAuth,
      );
      let sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirstOrThrow();
      let snapshot =
        typeof sale.customer_balance_snapshot === 'string'
          ? JSON.parse(sale.customer_balance_snapshot as string)
          : (sale.customer_balance_snapshot as Record<string, number>);
      assert.equal(Number(snapshot.priorBalance), 500, 'adjust snapshot prior preserved');
      assert.equal(Number(snapshot.paidNow), 1000, 'adjust snapshot paid refreshed');
      assert.equal(Number(snapshot.endingBalance), 1500, 'adjust snapshot ending refreshed');
      // INV-SALE-EDIT-APPROVER-AUDIT: payment-edit audit names the
      // approving manager; the PIN itself never logs.
      const payAudit = await anyDb
        .selectFrom('audit_logs')
        .select(['details'])
        .where('action', '=', 'تعديل دفعات فاتورة بيع')
        .execute();
      assert.equal(payAudit.length, 1, 'one payment-edit audit row');
      assert.match(String(payAudit[0].details), /باعتماد المشرف/, 'approver named in payment audit');
      assert.ok(!String(payAudit[0].details).includes(MANAGER_PIN), 'manager PIN never in audit');

      const sale2 = await createAndGetId(service, payload, adminAuth);
      await service.cancelSale(sale2, 'إلغاء بطلب العميل', MANAGER_PIN, adminAuth);
      sale = await anyDb.selectFrom('sales').selectAll().where('id', '=', sale2).executeTakeFirstOrThrow();
      snapshot =
        typeof sale.customer_balance_snapshot === 'string'
          ? JSON.parse(sale.customer_balance_snapshot as string)
          : (sale.customer_balance_snapshot as Record<string, unknown>);
      const cancelled = (snapshot as Record<string, unknown>).cancelled as Record<string, number>;
      assert.equal(Number(cancelled.keptOnAccountAmount), 0, 'ordinary cancel keeps nothing');
      assert.equal(Number(cancelled.endingBalance), 1500, 'ordinary cancel ending prior restored');
    } finally {
      await db.destroy();
    }
    console.log('  payment-adjust + ordinary cancel snapshot passed');
  }
}

main().then(
  () => console.log('pos-overpayment-account-allocation: all cases passed'),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
