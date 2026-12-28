/*
 * Van invoice edit while its trip is still open (new guard): a field
 * sale belongs to no cashier shift — its creator is the rep's linked
 * login, which has no cashier_shifts row — so the open-shift block
 * never fires for it, and the fail-closed missing-shift check only
 * runs for POS source while a van edit arrives as dashboard source.
 * The edit therefore applied its delta to the open trip counters,
 * stock and journal (a 770 invoice edited to 1,540 on the live
 * trial). The rule: an edit of a sale whose trip is still open is
 * refused with 422 before any stock, journal or counter work, and
 * correction is by return only. P0-09 (Package 2) supersedes the
 * earlier settled-edit-allowed decision: a settled trip's invoice
 * is immutable too, because settlement already closed the rep's
 * custody on those figures — case 2 below now asserts refusal.
 * The POS other-cashier open-shift block is unchanged.
 *
 * HOW THIS IS DRIVEN: the real SalesWriteService.updateSale on
 * PGlite, reusing the post-close harness (schema + service
 * builders); the van sale and trip are seeded directly, and the
 * edit payload is the dashboard shape the sales UI sends (no
 * source field, so it normalises to dashboard).
 */

import 'reflect-metadata';
import { GUARD_TAIL_INV } from '../pins';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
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
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

const TENANT = 't1';
const ACCOUNT = 'a1';
const MANAGER_PIN = '1234';
const CASHIER_PASSWORD = 'cashier-secret-1';
const SHIFT_OPENED_AT = '2026-01-01T00:00:00.000Z';

const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['sales', 'canEditPrice'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const cashierAAuth: AuthContext = {
  userId: 2,
  sessionId: 'spec-a',
  username: 'cashier-a',
  role: 'cashier',
  permissions: ['sales'],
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
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric(14, 3), credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE inventory_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    ALTER TABLE customers ADD COLUMN price_list_id bigint;
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, name text, type text, is_default boolean DEFAULT false, is_active boolean DEFAULT true, default_discount_percent numeric DEFAULT 0);
    CREATE TABLE price_list_items (id bigint PRIMARY KEY, tenant_id text, price_list_id bigint, product_id bigint, category_id bigint, min_quantity numeric DEFAULT 0, fixed_price numeric, discount_percent numeric);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT NOW());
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
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, terminal_code text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), cancelled_at timestamptz, branch_id bigint, location_id bigint, amount numeric, title text, note text);
    CREATE TABLE held_sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, price_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, collection_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT false, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'managerPin', value: '"1234"' }).execute();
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
    .values({ id: 2, tenant_id: TENANT, username: 'cashier-a', role: 'cashier', is_active: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 3, tenant_id: TENANT, username: 'cashier-b', role: 'cashier', is_active: true })
    .execute();
  const accounts: Array<[number, string]> = [
    [1110, '1110'],
    [1120, '1120'],
    [1130, '1130'],
    [1140, '1140'],
    [2120, '2120'],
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
}

async function seedShift(db: Kysely<Database>, id: number, openedBy: number): Promise<void> {
  await (db as any)
    .insertInto('cashier_shifts')
    .values({
      id,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: `SHIFT-${id}`,
      opened_by: openedBy,
      status: 'open',
      branch_id: 1,
      location_id: 10,
      opening_cash: 0,
      expected_cash: 0,
      created_at: SHIFT_OPENED_AT,
    })
    .execute();
}

async function seedVanTrip(db: Kysely<Database>, status: string): Promise<void> {
  await (db as any)
    .insertInto('van_sales_trips')
    .values({
      id: 11,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: 4,
      status,
      settlement_status: status === 'settled' ? 'settled' : 'open',
      loaded_amount: 0,
      sales_amount: 700,
      cash_collected: 700,
      credit_sales: 0,
      total_instapay_sales: 0,
      returns_amount: 0,
      variance: 0,
      opened_at: SHIFT_OPENED_AT,
    })
    .execute();
}

// A field sale as the van flow leaves it: created by the rep's
// linked login (user 99, who has no cashier shift), on trip 11,
// 7 pieces at 100, cash 700, one stored cash leg, carried by a
// walk-in wholesale customer (credit limit 0 = no cap) so the
// underpaid edited total has a debtor, exactly like the live
// 770 -> 1,540 case.
async function seedVanSale(db: Kysely<Database>): Promise<number> {
  await (db as any)
    .insertInto('customers')
    .values({
      id: 501,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Van Customer',
      balance: 0,
      credit_limit: 0,
      is_credit_blocked: false,
      store_credit_balance: 0,
      loyalty_points: 0,
      is_active: true,
    })
    .execute();
  await (db as any)
    .insertInto('sales')
    .values({
      id: 201,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: 'VAN-201',
      customer_id: 501,
      payment_type: 'cash',
      payment_channel: 'cash',
      subtotal: 700,
      discount: 0,
      tax_rate: 0,
      tax_amount: 0,
      total: 700,
      paid_amount: 700,
      tendered_amount: 700,
      change_amount: 0,
      store_credit_used: 0,
      status: 'posted',
      collection_status: 'prepaid_by_rep',
      branch_id: 1,
      location_id: 10,
      created_by: 99,
      created_at: SHIFT_OPENED_AT,
      sale_origin: 'van_sale',
      van_trip_id: 11,
      delivery_rep_id: 4,
    })
    .execute();
  await (db as any)
    .insertInto('sale_items')
    .values({
      id: 301,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      sale_id: 201,
      product_id: 101,
      product_name: 'Widget 101',
      qty: 7,
      unit_price: 100,
      line_total: 700,
      line_discount: 0,
      cost_price: 10,
      unit_multiplier: 1,
      price_type: 'retail',
    })
    .execute();
  await (db as any)
    .insertInto('sale_payments')
    .values({
      id: 401,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      sale_id: 201,
      payment_channel: 'cash',
      amount: 700,
      tendered_amount: 700,
      change_amount: 0,
    })
    .execute();
  return 201;
}

// The dashboard edit shape: no source field, so the payload
// normaliser defaults it to dashboard — exactly the path that
// bypassed both shift checks before the fix.
function dashboardEditPayload(qty: number): any {
  return {
    customerId: 501,
    paymentType: 'cash',
    paymentChannel: 'cash',
    discount: 0,
    note: '',
    editReason: 'تصحيح الكمية',
    managerPin: MANAGER_PIN,
    storeCreditUsed: 0,
    taxRate: 0,
    pricesIncludeTax: false,
    branchId: 1,
    locationId: 10,
    items: [{ productId: 101, qty, unitName: 'قطعة', unitMultiplier: 1, price: 100, priceType: 'retail' }],
  };
}

async function expectCodeAndStatus(promise: Promise<unknown>, code: string, status: number): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    assert.equal(err?.statusCode, status, `expected HTTP ${status}, got ${err?.statusCode}`);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function readTrip(db: Kysely<Database>): Promise<Record<string, any>> {
  const row: any = await (db as any).selectFrom('van_sales_trips').selectAll().where('id', '=', 11).executeTakeFirst();
  return row;
}

async function readSale(db: Kysely<Database>, saleId: number): Promise<Record<string, any>> {
  const row: any = await (db as any).selectFrom('sales').selectAll().where('id', '=', saleId).executeTakeFirst();
  return row;
}

async function countRows(db: Kysely<Database>, table: string, where?: (eb: any) => any): Promise<number> {
  let qb: any = (db as any).selectFrom(table).select((eb: any) => eb.fn.countAll().as('count'));
  if (where) qb = qb.where(where);
  const row: any = await qb.executeTakeFirst();
  return Number(row?.count || 0);
}

function buildServices(db: Kysely<Database>): {
  sales: SalesWriteService;
  drawer: CashDrawerService;
  posting: AccountingPostingService;
} {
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
  // The POS createSale gate (source-scoped 'pos' feature) needs a
  // true answer for 'pos'; restaurant stays off, as the harness
  // never seeds it.
  const planFeatures = {
    hasFeature: (_planId: any, _extra: any, feature: string) => feature === 'pos',
    hasFeatureForAuth: (_auth: any, feature: string) => feature === 'pos',
  };
  const returnsStub = {};
  const drawer = new CashDrawerService(db, new TransactionHelper(), posting);
  const sales = new SalesWriteService(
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
    undefined,
    undefined,
    drawer,
  );
  return { sales, drawer, posting };
}

async function setCashierPassword(db: Kysely<Database>): Promise<void> {
  const record = await createPasswordRecord(CASHIER_PASSWORD);
  await (db as any)
    .updateTable('users')
    .set({ password_hash: record.hash, password_salt: record.salt })
    .where('id', '=', 2)
    .execute();
  await (db as any).insertInto('user_branches').values({ tenant_id: TENANT, user_id: 2, branch_id: 1 }).execute();
}

function posPayload(total: number, qty = 1): any {
  return {
    items: [{ productId: 101, qty, price: total, priceType: 'retail', unitMultiplier: 1 }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    payments: [{ paymentChannel: 'cash', amount: total * qty }],
    tenderedAmount: total * qty,
    branchId: 1,
    locationId: 10,
    source: 'pos',
  };
}

async function createPosSale(sales: SalesWriteService, total: number): Promise<number> {
  const created: any = await sales.createSale(posPayload(total), cashierAAuth);
  const id = Number(created?.sale?.id ?? created?.saleId ?? created?.id);
  assert.ok(
    Number.isInteger(id) && id > 0,
    `createSale must return a sale id, got ${JSON.stringify(created)?.slice(0, 120)}`,
  );
  return id;
}

async function openCashierShift(drawer: CashDrawerService): Promise<number> {
  const opened: any = await drawer.openCashierShift({ openingCash: 0, branchId: 1, locationId: 10 }, cashierAAuth);
  const shift =
    (opened.cashierShifts as any[]).find((row) => Number(row.openedBy) === 2 && String(row.status) === 'open') ||
    (opened.cashierShifts as any[])[0];
  const shiftId = Number(shift.id);
  assert.ok(shiftId > 0, 'cashier shift must open');
  return shiftId;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function main(): Promise<void> {
  // 0. The new guard entry is pinned exactly once in both places.
  {
    const repoRoot = path.join(__dirname, '..', '..', '..');
    const invariants = fs.readFileSync(path.join(repoRoot, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(/INV-VAN-SALE-EDIT-OPEN-TRIP/g) || []).length;
    assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the new INV exactly once');
    const guard = fs.readFileSync(
      path.join(repoRoot, 'backend', 'test', 'critical', 'architecture-guard.spec.ts'),
      'utf8',
    );
    // The guard tail holds ONLY the newest id: packages stacked after
    // C26 re-pin this spec's guard assertion to the newest tail INV; the
    // invariants-file assertion above still pins C26 (its line stays in
    // ARCHITECTURE_INVARIANTS.md exactly once).
    const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
    assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');
    console.log('  INV pin exactly-once passed');
  }

  // 1. Open-trip van edit is refused with 422 and changes nothing:
  // no stock, no journal, no trip counters, no payment legs.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedVanTrip(db, 'open');
      const saleId = await seedVanSale(db);
      const { sales } = buildServices(db);
      await expectCodeAndStatus(
        sales.updateSale(saleId, dashboardEditPayload(14), adminAuth),
        'SALE_EDIT_VAN_TRIP_OPEN',
        422,
      );
      const sale = await readSale(db, saleId);
      assert.equal(Number(sale.total), 700, 'open-trip edit must not change the total');
      const items: any[] = await (db as any)
        .selectFrom('sale_items')
        .selectAll()
        .where('sale_id', '=', saleId)
        .execute();
      assert.equal(items.length, 1, 'open-trip edit must not rebuild the lines');
      assert.equal(Number(items[0].qty), 7, 'open-trip edit must not change the line qty');
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 700, 'open-trip edit must not move sales_amount');
      assert.equal(Number(trip.cash_collected), 700, 'open-trip edit must not move cash_collected');
      assert.equal(Number(trip.credit_sales), 0, 'open-trip edit must not move credit_sales');
      const product: any = await (db as any)
        .selectFrom('products')
        .selectAll()
        .where('id', '=', 101)
        .executeTakeFirst();
      assert.equal(Number(product.stock_qty), 100, 'open-trip edit must not move product stock');
      const locStock: any = await (db as any)
        .selectFrom('product_location_stock')
        .selectAll()
        .where('product_id', '=', 101)
        .executeTakeFirst();
      assert.equal(Number(locStock.qty), 100, 'open-trip edit must not move location stock');
      assert.equal(await countRows(db, 'journal_entries'), 0, 'open-trip edit must post no journal');
      assert.equal(await countRows(db, 'stock_movements'), 0, 'open-trip edit must write no stock movement');
      const legs: any[] = await (db as any)
        .selectFrom('sale_payments')
        .selectAll()
        .where('sale_id', '=', saleId)
        .execute();
      assert.equal(legs.length, 1, 'open-trip edit must not touch the payment legs');
      assert.equal(Number(legs[0].amount), 700, 'open-trip edit must not change the payment leg');
    } finally {
      await db.destroy();
    }
    console.log('  open-trip van edit refused with 422 and no mutation passed');
  }

  // 2. P0-09: settled-trip van edit is REFUSED (this rewrites the
  // earlier settled-edit-succeeds case — the ordered behaviour
  // reversal, not a weakening: settlement closed the rep's custody
  // on these figures, so correction is by return only, in both trip
  // states). Nothing mutates: total, lines, counters, stock, legs,
  // and no sale_edit journal. The seeded sale carries no
  // delivery_status='settled' stamp, proving the lock reads the
  // trip row itself, not the prospective stamp.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedVanTrip(db, 'settled');
      const saleId = await seedVanSale(db);
      const { sales } = buildServices(db);
      await expectCodeAndStatus(
        sales.updateSale(saleId, dashboardEditPayload(8), adminAuth),
        'VAN_TRIP_SETTLED_INVOICE_LOCKED',
        409,
      );
      const sale = await readSale(db, saleId);
      assert.equal(Number(sale.total), 700, 'settled-trip edit must not change the total');
      assert.equal(sale.delivery_status ?? null, null, 'seeded sale is unstamped (historical shape)');
      const items: any[] = await (db as any)
        .selectFrom('sale_items')
        .selectAll()
        .where('sale_id', '=', saleId)
        .execute();
      assert.equal(items.length, 1, 'settled-trip edit must not rebuild the lines');
      assert.equal(Number(items[0].qty), 7, 'settled-trip edit must not change the line qty');
      const trip = await readTrip(db);
      assert.equal(String(trip.status), 'settled', 'trip must stay settled');
      assert.equal(Number(trip.sales_amount), 700, 'settled-trip counters must not move');
      assert.equal(Number(trip.cash_collected), 700, 'settled-trip cash counter must not move');
      assert.equal(Number(trip.credit_sales), 0, 'settled-trip credit counter must not move');
      const product: any = await (db as any)
        .selectFrom('products')
        .selectAll()
        .where('id', '=', 101)
        .executeTakeFirst();
      assert.equal(Number(product.stock_qty), 100, 'settled-trip edit must not move product stock');
      const locStock: any = await (db as any)
        .selectFrom('product_location_stock')
        .selectAll()
        .where('product_id', '=', 101)
        .executeTakeFirst();
      assert.equal(Number(locStock.qty), 100, 'settled-trip edit must not move location stock');
      assert.equal(await countRows(db, 'journal_entries'), 0, 'settled-trip edit must post no journal');
      assert.equal(await countRows(db, 'stock_movements'), 0, 'settled-trip edit must write no stock movement');
      const legs: any[] = await (db as any)
        .selectFrom('sale_payments')
        .selectAll()
        .where('sale_id', '=', saleId)
        .execute();
      assert.equal(legs.length, 1, 'settled-trip edit must not touch the payment legs');
      assert.equal(Number(legs[0].amount), 700, 'settled-trip edit must not change the payment leg');
    } finally {
      await db.destroy();
    }
    console.log('  settled-trip van edit refused with 409 and no mutation passed');
  }

  // 3. Regression: a POS sale on another cashier's open shift is
  // still blocked by the original-shift lock, not by the trip guard.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await setCashierPassword(db);
      const { sales, drawer } = buildServices(db);
      await openCashierShift(drawer);
      const saleId = await createPosSale(sales, 100);
      await seedShift(db, 99, 1);
      await expectCode(
        sales.updateSale(
          saleId,
          { ...posPayload(100, 2), editReason: 'try during open shift', managerPin: MANAGER_PIN },
          adminAuth,
        ),
        'SALE_EDIT_ORIGINAL_SHIFT_LOCKED',
      );
    } finally {
      await db.destroy();
    }
    console.log('  open other-cashier shift still blocks the edit passed');
  }

  // 4. Claude PR94: cancel / payment-adjust of a sale carrying a
  // supervisor late discount refuse (gross cancel drove counters
  // negative); updateSale already refuses the open trip.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedVanTrip(db, 'open');
      const saleId = await seedVanSale(db);
      await pg.exec(
        `CREATE TABLE van_late_discounts (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, amount numeric, cash_amount numeric, credit_amount numeric, electronic_amount numeric)`,
      );
      await sql`INSERT INTO van_late_discounts (tenant_id, sale_id, amount, cash_amount, credit_amount, electronic_amount) VALUES ('t1', ${saleId}, 400, 400, 0, 0)`.execute(
        db,
      );
      await sql`UPDATE van_sales_trips SET sales_amount = 300, cash_collected = 300 WHERE id = 11`.execute(db);
      const { sales } = buildServices(db);
      await expectCodeAndStatus(
        sales.cancelSale(saleId, 'إلغاء', MANAGER_PIN, adminAuth),
        'SALE_CANCEL_HAS_LATE_DISCOUNT',
        409,
      );
      await expectCodeAndStatus(
        sales.adjustSalePayments(
          saleId,
          { payments: [{ paymentChannel: 'cash', amount: 300 }], reason: 'تصحيح', managerPin: MANAGER_PIN } as never,
          adminAuth,
        ),
        'SALE_EDIT_HAS_LATE_DISCOUNT',
        409,
      );
      const sale = await readSale(db, saleId);
      assert.equal(sale.status, 'posted', 'refused cancel leaves sale posted');
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 300, 'counters stay net, never negative');
      assert.equal(Number(trip.cash_collected), 300);
      assert.equal(await countRows(db, 'journal_entries'), 0, 'no reversal journal on refusal');
    } finally {
      await db.destroy();
    }
    console.log('  late-discount cancel/adjust refused passed');
  }

  console.log('sale-edit-van-trip-open: OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
