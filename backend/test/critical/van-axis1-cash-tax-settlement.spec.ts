/*
 * Van P0 cash/tax integration (Axis 1).
 *
 * Case 1 — open-trip cash sale, ordinary (/returns) return,
 * settlement exact: 2 x 100 cash collected in rep custody, one
 * unit returned through the ordinary returns path while the trip
 * is still open. The refund is sourced from trip custody exactly
 * once: allocation [{cash 100}], NO treasury/drawer deduction,
 * trip cash_collected 200 -> 100 with cash_refunds 100 and
 * returns_amount 100, return journal Cr 1130 pooled custody 100
 * with no 1110 leg, customer balance unchanged. Settlement then
 * expects exactly the 100 the rep still holds: counted 100,
 * variance 0, no shortage leg. Before the fix the field-cash leg
 * read as unpaid debt (receivable allocation + customer credit
 * while the rep remitted in full), and a drawer cash refund
 * deducted the same money a second time.
 *
 * Case 2 — exclusive tax, no phantom shortage: 1 x 100 at 15%
 * exclusive tax. Declaring the pre-tax 100 is refused
 * (VAN_CASH_PAID_AMOUNT_MISMATCH, nothing written); declaring
 * the 115 actually paid books total 115 / tax 15 / cashPaid 115,
 * trip cash_collected 115, and settlement counted 115 is exact
 * (expected 115, variance 0, no 1160 shortage leg). Before the
 * fix the declaration gated pre-tax and cashPaid was topped up
 * to 115, so settlement expected 115 against 100 collected and
 * charged the rep a phantom shortage of exactly the tax.
 *
 * Case 3 — inclusive tax, same exactness: shelf price 115 at
 * 15% inclusive tax strips tax 15 inside the same 115 total;
 * declaring 100 is refused, declaring 115 books and settles
 * exact with shortage 0.00.
 *
 * Harness: the real VanSalesService (field sale + settleTrip),
 * the real ReturnsService and the real AccountingPostingService
 * on PGlite, merging the van-cash-paid-amount, sale-return
 * cash-only and van-settle-journal-legs harness shapes (same
 * stubs: system-auth shadowed, fraud radar no-op, supervisor PIN
 * stubbed approved — pool reads inside open transactions
 * deadlock on PGlite's single connection).
 */

import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { ReturnsService } from '../../src/modules/returns/returns.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't-van-axis1';
const ACCOUNT = 'a-van-axis1';

const ADMIN = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: ['deliveryReps', 'accounting'],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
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
      CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, gps_missing_reason text, received_at timestamptz, created_at timestamptz DEFAULT NOW(), pos_terminal_code text);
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
      CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric DEFAULT 0, payment_channel text, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, van_trip_id bigint, rep_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, gps_lat numeric, gps_lng numeric);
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
      CREATE TABLE tenants (id text PRIMARY KEY);
      CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
      CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, note text, branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT NOW(), exchange_return_id bigint, exchange_sale_id bigint, exchange_tip_relief numeric(15,3), exchange_courier_relief numeric(15,3), tip_relief numeric(15,3), courier_relief numeric(15,3), forfeited_header_discount numeric(15,3), goodwill_amount numeric(15,3), goodwill_reason text, header_discount_mode text);
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint, product_id bigint, product_name text, qty numeric, unit_total numeric, line_total numeric, allocated_tax numeric, cost_price numeric, sale_item_id bigint, purchase_item_id bigint);
      CREATE TABLE suppliers (id bigint, tenant_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, status text, updated_at timestamptz);
      CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_serials (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
      CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
      CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
      CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
      CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric);
      CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
      CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());

      ALTER TABLE customers ADD COLUMN store_credit_balance numeric DEFAULT 0;
      ALTER TABLE customer_ledger ADD COLUMN return_document_id bigint;
      ALTER TABLE customer_ledger ADD COLUMN branch_id bigint;
      ALTER TABLE customer_ledger ADD COLUMN location_id bigint;
      ALTER TABLE customer_ledger ADD COLUMN created_by bigint;
      ALTER TABLE customers ADD COLUMN loyalty_points numeric DEFAULT 0;
      ALTER TABLE products ADD COLUMN item_type text;
      ALTER TABLE sales ADD COLUMN customer_name text;
      ALTER TABLE sales ADD COLUMN customer_phone text;
      ALTER TABLE sales ADD COLUMN customer_address text;
      ALTER TABLE sales ADD COLUMN applied_amount numeric DEFAULT 0;
      ALTER TABLE sales ADD COLUMN tendered_amount numeric DEFAULT 0;
      ALTER TABLE sales ADD COLUMN change_amount numeric DEFAULT 0;
      ALTER TABLE sales ADD COLUMN updated_at timestamptz;
      ALTER TABLE sales ADD COLUMN delivery_status text;
      ALTER TABLE sales ADD COLUMN table_number text;
      ALTER TABLE sales ADD COLUMN order_type text;
      ALTER TABLE sales ADD COLUMN guest_count int;
      ALTER TABLE sales ADD COLUMN driver_cash_settled boolean DEFAULT false;
      ALTER TABLE sales ADD COLUMN settled_at timestamptz;
      ALTER TABLE sales ADD COLUMN settled_by bigint;
      ALTER TABLE sale_items ADD COLUMN serials jsonb;
      ALTER TABLE sale_items ADD COLUMN product_name_en text;
`);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  const accounts: Array<[number, string, string]> = [
    [1110, '1110', 'asset'],
    [1120, '1120', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [1160, '1160', 'asset'],
    [2120, '2120', 'liability'],
    [2150, '2150', 'liability'],
    [4100, '4100', 'revenue'],
    [4300, '4300', 'revenue'],
    [4400, '4400', 'revenue'],
    [5100, '5100', 'expense'],
    [6400, '6400', 'expense'],
    [7100, '7100', 'revenue'],
    [7200, '7200', 'expense'],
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
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main', default_stock_location_id: 10, is_active: true })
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
    .insertInto('stock_locations')
    .values({
      id: 20,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Van',
      location_type: 'van',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep 1',
      van_location_id: 20,
      is_van_rep: true,
      branch_id: 1,
    })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: 1,
      van_location_id: 20,
      source_warehouse_id: 10,
      status: 'open',
      settlement_status: 'open',
      sales_amount: 0,
      cash_collected: 0,
      credit_sales: 0,
      returns_amount: 0,
      cash_refunds: 0,
      opened_at: new Date(),
    })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({
      id: 7,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Cash Customer',
      balance: 0,
      credit_limit: 1000,
      customer_type: 'credit',
      metadata: '{}',
      is_active: true,
    })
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
      location_id: 10,
      opening_cash: 0,
      expected_cash: 0,
    })
    .execute();
}

async function seedSetting(db: Kysely<Database>, key: string, value: string): Promise<void> {
  await (db as any).insertInto('settings').values({ tenant_id: TENANT, key, value }).execute();
}

async function seedProduct(db: Kysely<Database>, retail: number): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('products')
    .values({
      id: 101,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Product 101',
      stock_qty: 10,
      cost_price: 50,
      retail_price: retail,
      credit_price: retail,
      wholesale_price: retail,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 101, branch_id: 1, location_id: 20, qty: 10 })
    .execute();
}

function buildServices(db: Kysely<Database>): { van: VanSalesService; returns: ReturnsService } {
  const posting = new AccountingPostingService({
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as never);
  const fraudStub = { recordSuspicionEvent: async () => {}, getSummary: async () => ({}), getEvents: async () => [] };
  const van = new VanSalesService(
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
  (van as any).resolveSystemAuthContext = async () => ({
    userId: 1,
    sessionId: 'spec',
    username: 'admin',
    role: 'admin',
    permissions: ['accounting'],
    tenantId: TENANT,
    accountId: ACCOUNT,
  });
  (van as any).verifySupervisorPin = async () => ({
    approved: true,
    supervisorId: 2,
    supervisorName: 'Supervisor',
  });
  const returns = new ReturnsService(
    db as any,
    new TransactionHelper(),
    { log: async () => undefined, logWithExecutor: async () => undefined } as any,
    posting as any,
    { check: async () => null, commitOperation: async () => undefined } as any,
  );
  return { van, returns };
}

async function tripRow(db: Kysely<Database>): Promise<any> {
  return (db as any).selectFrom('van_sales_trips').selectAll().where('id', '=', 1).executeTakeFirstOrThrow();
}

async function treasuryRefundSum(db: Kysely<Database>): Promise<number> {
  const row = await sql<{ s: string }>`
    SELECT COALESCE(SUM(amount), 0) AS s FROM treasury_transactions
    WHERE tenant_id = ${TENANT} AND txn_type = 'sale_return_refund'`.execute(db);
  return Number(row.rows[0].s);
}

async function journalLegs(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Map<number, { debit: number; credit: number }>> {
  const entries = (await (db as any)
    .selectFrom('journal_entries')
    .select('id')
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .where('tenant_id', '=', TENANT)
    .execute()) as Array<{ id: number }>;
  assert.equal(entries.length, 1, `exactly one ${sourceType} journal for ${sourceId}`);
  const rows = (await (db as any)
    .selectFrom('journal_entry_lines')
    .select(['account_id', 'debit', 'credit'])
    .where('journal_entry_id', '=', Number(entries[0].id))
    .execute()) as Array<Record<string, unknown>>;
  const byAccount = new Map<number, { debit: number; credit: number }>();
  for (const row of rows) {
    const id = Number(row.account_id);
    const acc = byAccount.get(id) || { debit: 0, credit: 0 };
    acc.debit += Number(row.debit || 0);
    acc.credit += Number(row.credit || 0);
    byAccount.set(id, acc);
  }
  return byAccount;
}

function parseAllocations(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function settleExact(
  van: VanSalesService,
  db: Kysely<Database>,
  countedCash: number,
  countedQty: number,
): Promise<void> {
  const result = await van.settleTrip(
    1,
    TENANT,
    ACCOUNT,
    {
      tripId: 1,
      countedCash,
      countedStock: [{ productId: 101, countedQty }],
      unloadRemainingToWarehouse: false,
      nightStockApproved: true,
      nightStockNotes: 'axis1 spec night stock',
      endOdometer: 120,
    } as never,
    ADMIN,
  );
  assert.equal(result.status, 'settled');
  assert.equal(result.expectedCash, countedCash, 'expected cash equals the total actually paid and still held');
  assert.equal(result.countedCash, countedCash);
  assert.equal(result.variance, 0, 'shortage exactly 0.00');
  const legs = await journalLegs(db, 'van_trip_settlement', 1);
  assert.equal(legs.get(1110)?.debit, countedCash);
  assert.equal(legs.get(1130)?.credit, countedCash, 'custody clears in full');
  assert.equal(legs.get(1160), undefined, 'no shortage custody leg');
}

async function main(): Promise<void> {
  // Case 1 — open-trip cash sale + ordinary return + settlement.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedProduct(db, 100);
      const { van, returns } = buildServices(db);
      const sale = await van.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 200,
        customerId: 7,
        items: [{ productId: 101, qty: 2 }],
      });
      assert.equal(sale.total, 200);
      assert.equal(sale.cashPaid, 200);
      let trip = await tripRow(db);
      assert.equal(Number(trip.cash_collected), 200);
      const saleItem = (await (db as any)
        .selectFrom('sale_items')
        .select('id')
        .where('sale_id', '=', Number(sale.saleId))
        .executeTakeFirstOrThrow()) as any;

      const result = (await returns.createReturn(
        {
          type: 'sale',
          invoiceId: Number(sale.saleId),
          items: [{ productId: 101, productName: 'Product 101', qty: 1, saleItemId: Number(saleItem.id), serials: [] }],
          settlementMode: 'refund',
          refundMethod: 'cash',
          note: 'axis1 ordinary return on open trip',
        } as never,
        ADMIN,
      )) as unknown as Record<string, unknown>;
      assert.equal(result.ok, true);
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 100 }]);
      assert.equal(await treasuryRefundSum(db), 0, 'no drawer deduction for a custody-sourced refund');
      trip = await tripRow(db);
      assert.equal(Number(trip.cash_collected), 100, 'custody deducted exactly once');
      assert.equal(Number(trip.cash_refunds), 100);
      assert.equal(Number(trip.returns_amount), 100);
      const journal = await journalLegs(db, 'sales_return', Number(result.id));
      assert.equal(journal.get(4400)?.debit, 100);
      assert.equal(journal.get(1130)?.credit, 100, 'refund credits pooled rep custody');
      assert.equal(journal.get(1110), undefined, 'no drawer-cash leg');
      const cust = (await (db as any)
        .selectFrom('customers')
        .select('balance')
        .where('id', '=', 7)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(cust.balance), 0, 'customer balance unchanged by a cash refund');

      await settleExact(van, db, 100, 9);
    } finally {
      await db.destroy();
    }
  }

  // Case 2 — exclusive tax: expected cash = total paid.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedSetting(db, 'taxRate', '15');
      await seedProduct(db, 100);
      const { van } = buildServices(db);
      await assert.rejects(
        van.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 100,
          customerId: 7,
          items: [{ productId: 101, qty: 1 }],
        }),
        (err: any) => err?.code === 'VAN_CASH_PAID_AMOUNT_MISMATCH' && err?.statusCode === 400,
      );
      const salesAfterRefusal = await sql<{ c: string }>`SELECT COUNT(*) AS c FROM sales`.execute(db);
      assert.equal(Number(salesAfterRefusal.rows[0].c), 0, 'pre-tax declaration writes nothing');

      const sale = await van.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 115,
        customerId: 7,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(sale.total, 115);
      assert.equal(sale.cashPaid, 115, 'cashPaid is the amount actually paid, never topped up');
      const row = (await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', Number(sale.saleId))
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(row.tax_amount), 15);
      assert.equal(row.prices_include_tax, false);
      const trip = await tripRow(db);
      assert.equal(Number(trip.cash_collected), 115, 'expected cash equals total paid');

      await settleExact(van, db, 115, 9);
    } finally {
      await db.destroy();
    }
  }

  // Case 3 — inclusive tax: expected cash = total paid.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedSetting(db, 'taxRate', '15');
      await seedSetting(db, 'taxMode', '"inclusive"');
      await seedProduct(db, 115);
      const { van } = buildServices(db);
      await assert.rejects(
        van.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 100,
          customerId: 7,
          items: [{ productId: 101, qty: 1 }],
        }),
        (err: any) => err?.code === 'VAN_CASH_PAID_AMOUNT_MISMATCH' && err?.statusCode === 400,
      );

      const sale = await van.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 115,
        customerId: 7,
        items: [{ productId: 101, qty: 1 }],
      });
      assert.equal(sale.total, 115, 'inclusive total is the shelf price, tax stripped inside');
      assert.equal(sale.cashPaid, 115);
      const row = (await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', Number(sale.saleId))
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(row.tax_amount), 15);
      assert.equal(row.prices_include_tax, true);
      const trip = await tripRow(db);
      assert.equal(Number(trip.cash_collected), 115, 'expected cash equals total paid');

      await settleExact(van, db, 115, 9);
    } finally {
      await db.destroy();
    }
  }

  console.log('van-axis1-cash-tax-settlement: all cases passed');
}

main()
  .then(async () => {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
