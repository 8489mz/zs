/*
 * R8-A (INV-REST-FLAT-ADDON-COSTING): flat legacy addons are addons-table
 * rows, not products — they have a selling price and a purchase
 * cost_price but NO products row and NO stock anywhere. The POS sends
 * one as a modifier with no optionId and productId = the addons-row id
 * (PosItemModifiersModal handleToggleFlatAddon). Through createSale it
 * hit THREE successive gates, all in sales-write.service.ts:
 *
 * Gate 1 — lockSaleStockRows added every modifier productId to the
 *   product lock set, so lockStockProducts threw PRODUCT_NOT_FOUND 404
 *   for an id that was never a product.
 * Gate 2 — resolveSaleModifierCosts built its cost map from
 *   products.cost_price only, so the addon threw
 *   RESTAURANT_MODIFIER_STOCK_INVALID 422.
 * Gate 3 — the modifier stock-deduction loop tried to deduct stock
 *   for the addon (INSUFFICIENT_MODIFIER_STOCK 400 / PRODUCT_NOT_FOUND)
 *   and would have written stock_movements + allocations for a row
 *   with no stock.
 *
 * After the fix a flat addon is excluded from the lock set, costed at
 * addons.cost_price x qty (rate 1, no consumption_qty) folded into the
 * line cost, and skipped by the deduction loop — cost without stock.
 * The stored sale_items.cost_price is the COGS source, so the addon
 * cost lands in the sale's COGS as Dr 5110 / Cr 1140 through the
 * existing residual — no new journal line, no new account.
 *
 * Worked example pinned here: meal WAC 10, addon price 5 / cost 2,
 * addon qty 2 on one meal line (item qty 1) -> line cost_price 14,
 * revenue 110, COGS 14.
 *
 * M12 rides along in the same file (one case): on a fully-prepaid
 * online freelance-courier delivery sale the writer inserted the
 * treasury cash_out leg for the courier fee AND ran
 * `update cashier_shifts set expected_cash = greatest(0,
 * expected_cash - deliveryFee)`. The live recompute
 * (computeShiftCashDrawerMovements) already nets that leg, so the
 * stored column was double-subtracted — and hr.service reads the
 * STORED expected_cash as a fallback when the cash-drawer service is
 * absent. After the fix only the treasury leg is written; the stored
 * column is untouched.
 *
 * HOW THIS IS DRIVEN: the real createSale / updateSale on PGlite,
 * with the real authorization, finance, query, posting, idempotency
 * and audit services (same harness as
 * restaurant-paid-gates.spec.ts), restaurant feature ON — except the
 * non-restaurant boundary case, which builds the service with the
 * feature OFF. Teardown is db.destroy() only. No harness exists
 * that runs a full successful createSale on a live Postgres here, so
 * live-Postgres acceptance remains deferred by written decision.
 *
 * BASE-RED: cases 1, 2, 3, 4, 5, 7, 8 fail at base (the flat addon
 * is rejected PRODUCT_NOT_FOUND 404 at the stock lock); case 9 fails
 * at base (stored expected_cash 470, not 500). Case 6 passes at base
 * — it pins the fail-closed rejection that must survive the fix.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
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
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';
const MANAGER_PIN = '1234';
const SHIFT_OPENED_AT = '2026-01-01T00:00:00.000Z';
const MEAL_ID = 101;
const CHEESE_ID = 102;
const ADDON_ID = 9001;

const cashierAuth: AuthContext = {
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
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code varchar(32), settled_at timestamptz, settled_by bigint, delivery_signature text, delivery_photo_url text, delivery_notes text);
    CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, status text, updated_at timestamptz);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, account_id text, group_id bigint, name text, name_en text, price numeric DEFAULT 0, cost_price numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, display_order int DEFAULT 0, component_product_id bigint, consumption_qty numeric, unit_name text, portion_allowed text DEFAULT 'both', preparation_time_minutes int DEFAULT 0);
    CREATE TABLE pos_modifier_groups (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, selection_type text DEFAULT 'multiple', is_mandatory boolean DEFAULT false, min_selections int DEFAULT 0, max_selections int DEFAULT 10, display_order int DEFAULT 0, is_active boolean DEFAULT true, is_splittable_in_half boolean DEFAULT false);
    CREATE TABLE product_pos_modifiers (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, modifier_group_id bigint);
    CREATE TABLE addons (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, price numeric DEFAULT 0, cost_price numeric DEFAULT 0, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, rep_type text, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW(), branch_id bigint, phone text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz, terminal_code varchar(32), updated_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, exchange_tip_relief numeric(15, 3), exchange_courier_relief numeric(15, 3), branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
    CREATE TABLE held_sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, table_number text, order_type text, price_type text, branch_id bigint, location_id bigint, delivery_rep_id bigint, collection_status text, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), tip_amount numeric(15, 3) DEFAULT 0, loyalty_points_redeemed integer DEFAULT 0, pager_number text, delivery_fee_mode text, online_order_id bigint, dining_course text, guest_count integer, guest_check_printed_at timestamptz);
    CREATE TABLE held_sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, held_sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, unit_name text, unit_multiplier numeric, price_type text, notes text, modifiers jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT true, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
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
    [5110, '5110'],
  ];
  for (const [id, code] of accounts) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, is_active: true, is_tax: false })
      .execute();
  }
  // The freelance-courier fee credits 2115 on postSale (same seed as
  // restaurant-paid-gates.spec.ts).
  await anyDb
    .insertInto('accounting_accounts')
    .values({
      id: 2115,
      tenant_id: TENANT,
      code: '2115',
      name_ar: '2115',
      is_active: true,
      is_tax: false,
      account_type: 'liability',
      account_group: 'payable',
    })
    .execute();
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
      cogs_account_id: 5110,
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
  // Meal 101 (WAC 10, retail 100) + cheese component 102 (WAC 2, retail 5).
  await anyDb
    .insertInto('products')
    .values({
      id: MEAL_ID,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Meal 101',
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
    .insertInto('products')
    .values({
      id: CHEESE_ID,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Cheese 102',
      stock_qty: 100,
      cost_price: 2,
      retail_price: 5,
      wholesale_price: 5,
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
      product_id: MEAL_ID,
      branch_id: 1,
      location_id: 10,
      qty: 100,
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: CHEESE_ID,
      branch_id: 1,
      location_id: 10,
      qty: 100,
    })
    .execute();
  // Flat legacy addon 9001: selling price 5, purchase cost 2, no product row.
  await anyDb
    .insertInto('addons')
    .values({
      id: ADDON_ID,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Extra sauce',
      price: 5,
      cost_price: 2,
      is_active: true,
    })
    .execute();
  // Optional Extras group + extra-cheese option (component 102, price 20).
  await anyDb
    .insertInto('pos_modifier_groups')
    .values({
      id: 2,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Extras',
      selection_type: 'multiple',
      is_mandatory: false,
      min_selections: 0,
      max_selections: 10,
      display_order: 2,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('pos_modifier_options')
    .values({
      id: 13,
      tenant_id: TENANT,
      group_id: 2,
      name: 'Extra cheese',
      price: 20,
      cost_price: 2,
      is_active: true,
      display_order: 1,
      component_product_id: CHEESE_ID,
      consumption_qty: 1,
    })
    .execute();
  await anyDb
    .insertInto('product_pos_modifiers')
    .values({
      id: 2,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: MEAL_ID,
      modifier_group_id: 2,
    })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({
      id: 7,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Customer Seven',
      balance: 0,
      credit_limit: 0,
      is_credit_blocked: false,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep One',
      is_active: true,
    })
    .execute();
}

async function seedShift(db: Kysely<Database>, id: number, openedBy: number, expectedCash = 0): Promise<void> {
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
      opening_cash: expectedCash,
      expected_cash: expectedCash,
      created_at: SHIFT_OPENED_AT,
    })
    .execute();
}

function buildServices(db: Kysely<Database>, restaurantOn: boolean): { sales: SalesWriteService } {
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
    hasFeature: (_planId: any, _extra: any, feature: string) => restaurantOn && feature === 'restaurant',
    hasFeatureForAuth: (_auth: unknown, feature: string) => restaurantOn && feature === 'restaurant',
  };
  const returnsStub = {};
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
  );
  return { sales };
}

/** The POS shape for a flat addon: no optionId, productId = addons-row id. */
function flatAddonMod(qty: number, overrides: Record<string, unknown> = {}): any {
  return {
    productId: ADDON_ID,
    name: 'Extra sauce',
    qty,
    // Spoofed prices: the server must re-derive both from addons (5 / 2).
    price: 999,
    costPrice: 999,
    ...overrides,
  };
}

function cheeseOptionMod(qty: number): any {
  return {
    optionId: 13,
    productId: CHEESE_ID,
    groupId: 2,
    name: 'Extra cheese',
    qty,
    price: 999,
  };
}

/** One meal line carrying the given modifiers, fully paid in cash. */
function mealPayload(modifiers: any[], overrides: Record<string, unknown> = {}): any {
  return {
    items: [{ productId: MEAL_ID, qty: 1, price: 100, priceType: 'retail', unitMultiplier: 1, modifiers }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    payments: [{ paymentChannel: 'cash', amount: 110 }],
    tenderedAmount: 110,
    branchId: 1,
    locationId: 10,
    source: 'pos',
    ...overrides,
  };
}

/** Meal + flat addon qty 2: server total is 100 + 2 x 5 = 110. */
function addonPayload(addonQty: number, overrides: Record<string, unknown> = {}): any {
  const total = 100 + addonQty * 5;
  return mealPayload([flatAddonMod(addonQty)], {
    payments: [{ paymentChannel: 'cash', amount: total }],
    tenderedAmount: total,
    ...overrides,
  });
}

async function createAndGetId(service: SalesWriteService, payload: any, auth: AuthContext): Promise<number> {
  const created: any = await service.createSale(payload, auth);
  const id = Number(created?.sale?.id ?? created?.saleId ?? created?.id);
  assert.ok(
    Number.isInteger(id) && id > 0,
    `createSale must return a sale id, got ${JSON.stringify(created)?.slice(0, 120)}`,
  );
  return id;
}

function parseModifiers(raw: unknown): any[] {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw || '[]');
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? (raw as any[]) : [];
}

async function saleLine(db: Kysely<Database>, saleId: number): Promise<any> {
  const row: any = await (db as any)
    .selectFrom('sale_items')
    .select(['cost_price', 'line_total', 'modifiers'])
    .where('sale_id', '=', saleId)
    .executeTakeFirstOrThrow();
  return {
    costPrice: Number(row.cost_price),
    lineTotal: Number(row.line_total),
    modifiers: parseModifiers(row.modifiers),
  };
}

async function journalByCode(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Map<string, { debit: number; credit: number }>> {
  const entries = await (db as any)
    .selectFrom('journal_entries')
    .select('id')
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .execute();
  assert.equal(entries.length, 1, `expected exactly one ${sourceType} journal for ${sourceId}`);
  const rows = await (db as any)
    .selectFrom('journal_entry_lines as l')
    .innerJoin('accounting_accounts as a', 'a.id', 'l.account_id')
    .select(['a.code as code', 'l.debit as debit', 'l.credit as credit'])
    .where('l.journal_entry_id', '=', Number(entries[0].id))
    .execute();
  const byCode = new Map<string, { debit: number; credit: number }>();
  for (const row of rows) {
    const code = String((row as any).code);
    const prev = byCode.get(code) || { debit: 0, credit: 0 };
    byCode.set(code, {
      debit: prev.debit + Number((row as any).debit || 0),
      credit: prev.credit + Number((row as any).credit || 0),
    });
  }
  return byCode;
}

async function stockQty(db: Kysely<Database>, productId: number): Promise<number> {
  // Total across all location rows: applyStockDelta provisions an
  // unassigned (location null) pool row beside the sale location row,
  // so a bare takeFirst can return the pool's 0 instead of the
  // location balance.
  const rows = await (db as any)
    .selectFrom('product_location_stock')
    .select('qty')
    .where('product_id', '=', productId)
    .execute();
  return rows.reduce((sum: number, r: any) => sum + Number(r.qty || 0), 0);
}

async function movementProductIds(db: Kysely<Database>, saleId: number): Promise<number[]> {
  const rows = await (db as any)
    .selectFrom('stock_movements')
    .select('product_id')
    .where('reference_id', '=', saleId)
    .execute();
  return rows.map((r: any) => Number(r.product_id));
}

async function allocationProductIds(db: Kysely<Database>, saleId: number): Promise<number[]> {
  const rows = await (db as any)
    .selectFrom('sale_line_stock_allocations')
    .select('product_id')
    .where('sale_id', '=', saleId)
    .execute();
  return rows.map((r: any) => Number(r.product_id));
}

async function treasuryRows(db: Kysely<Database>): Promise<any[]> {
  return (db as any).selectFrom('treasury_transactions').select(['txn_type', 'amount']).execute();
}

async function shiftExpectedCash(db: Kysely<Database>, shiftId: number): Promise<number> {
  const row: any = await (db as any)
    .selectFrom('cashier_shifts')
    .select('expected_cash')
    .where('id', '=', shiftId)
    .executeTakeFirstOrThrow();
  return Number(row.expected_cash);
}

async function main(): Promise<void> {
  const failures: string[] = [];
  async function check(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      console.log(`  PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.log(`  FAIL ${name}: ${String((error as Error)?.message || error).split('\n')[0]}`);
    }
  }

  // 1. The pin: meal + flat addon (price 5, cost 2, qty 2) posts.
  // At base this throws PRODUCT_NOT_FOUND 404 at the stock lock.
  // Stored line cost is the parent WAC + addon cost x qty = 14, and
  // the stored modifier costPrice is the server cost 2, not the
  // spoofed client 999.
  await check('flat addon sale posts with the server-derived line cost', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      const saleId = await createAndGetId(sales, addonPayload(2), cashierAuth);
      const line = await saleLine(db, saleId);
      assert.equal(line.costPrice, 14, 'line cost_price is meal WAC 10 + addon 2 x 2');
      assert.equal(line.lineTotal, 110, 'line total is meal 100 + addon 2 x 5');
      assert.equal(line.modifiers.length, 1, 'one modifier is stored');
      assert.equal(
        Number(line.modifiers[0].costPrice),
        2,
        'the stored modifier costPrice is the server addons.cost_price',
      );
      assert.equal(
        Number(line.modifiers[0].price),
        5,
        'the stored modifier price is the server addons.price, not the spoofed 999',
      );
    } finally {
      await db.destroy();
    }
  });

  // 2. Posted COGS carries the addon cost through the existing
  // residual: Dr 5110 14 / Cr 1140 14, revenue Cr 4100 110.
  await check('posted COGS includes the flat addon cost', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      const saleId = await createAndGetId(sales, addonPayload(2), cashierAuth);
      const journal = await journalByCode(db, 'sale', saleId);
      assert.equal(journal.get('5110')?.debit, 14, 'COGS debits the full line cost 14');
      assert.equal(journal.get('1140')?.credit, 14, 'inventory credits the full line cost 14');
      assert.equal(journal.get('4100')?.credit, 110, 'revenue credits meal 100 + addon 2 x 5');
      assert.equal(journal.get('1110')?.debit, 110, 'cash debits the full 110');
    } finally {
      await db.destroy();
    }
  });

  // 3. No stock side-effects for the addon: zero stock_movements and
  // zero sale_line_stock_allocations rows for the addon id, while the
  // parent meal still deducts normally (100 -> 99).
  await check('flat addon moves no stock; the meal still deducts', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      const saleId = await createAndGetId(sales, addonPayload(2), cashierAuth);
      assert.ok(
        !(await movementProductIds(db, saleId)).includes(ADDON_ID),
        'no stock_movement row exists for the addon id',
      );
      assert.ok(
        !(await allocationProductIds(db, saleId)).includes(ADDON_ID),
        'no stock allocation row exists for the addon id',
      );
      assert.ok((await movementProductIds(db, saleId)).includes(MEAL_ID), 'the meal still writes its stock movement');
      assert.equal(await stockQty(db, MEAL_ID), 99, 'meal stock drops 100 -> 99');
    } finally {
      await db.destroy();
    }
  });

  // 4. Edit path, discount-only: the frozen addon cost survives — the
  // stored line cost stays 14 and the reposted edit journal still
  // carries COGS 14 (no COGS movement on a price-only edit).
  await check('discount-only edit keeps the frozen addon cost', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      const saleId = await createAndGetId(sales, addonPayload(2), cashierAuth);
      await sales.updateSale(
        saleId,
        addonPayload(2, {
          discount: 5,
          payments: [{ paymentChannel: 'cash', amount: 105 }],
          tenderedAmount: 105,
          editReason: 'خصم ولاء بعد المراجعة',
          managerPin: MANAGER_PIN,
        }),
        cashierAuth,
      );
      const line = await saleLine(db, saleId);
      assert.equal(line.costPrice, 14, 'the edited line keeps the frozen cost 14');
      assert.equal(Number(line.modifiers[0].costPrice), 2, 'the frozen modifier costPrice stays 2');
      const journal = await journalByCode(db, 'sale_edit', saleId);
      assert.equal(journal.get('5110')?.debit, 14, 'the edit journal re-posts COGS 14, unchanged');
      assert.equal(journal.get('1140')?.credit, 14, 'the edit journal credits inventory 14, unchanged');
    } finally {
      await db.destroy();
    }
  });

  // 5. Edit path, addon qty 2 -> 3: the line is changed, so it
  // re-costs at the new qty — stored cost 16, edit journal COGS 16.
  await check('addon qty edit re-costs at the new qty', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      const saleId = await createAndGetId(sales, addonPayload(2), cashierAuth);
      await sales.updateSale(
        saleId,
        addonPayload(3, {
          editReason: 'زيادة الإضافة بطلب العميل',
          managerPin: MANAGER_PIN,
        }),
        cashierAuth,
      );
      const line = await saleLine(db, saleId);
      assert.equal(line.costPrice, 16, 'line cost_price is meal WAC 10 + addon 3 x 2');
      assert.equal(line.lineTotal, 115, 'line total is meal 100 + addon 3 x 5');
      assert.equal(Number(line.modifiers[0].costPrice), 2, 'the modifier unit cost stays 2');
      const journal = await journalByCode(db, 'sale_edit', saleId);
      assert.equal(journal.get('5110')?.debit, 16, 'the edit journal posts the re-costed COGS 16');
      assert.equal(journal.get('1140')?.credit, 16, 'the edit journal credits inventory 16');
    } finally {
      await db.destroy();
    }
  });

  // 6. Fail-closed kept: an addon productId with NO addons row still
  // rejects 422 RESTAURANT_MODIFIER_PRICE_UNVERIFIED (never 404,
  // never a silent 0-cost sale) and writes no sale. Passes at base.
  await check('ghost addon id still rejects 422, never posts', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      await assert.rejects(
        createAndGetId(
          sales,
          addonPayload(2, {
            items: [
              {
                productId: MEAL_ID,
                qty: 1,
                price: 100,
                priceType: 'retail',
                unitMultiplier: 1,
                modifiers: [flatAddonMod(2, { productId: 9999 })],
              },
            ],
          }),
          cashierAuth,
        ),
        (err: any) => err && err.code === 'RESTAURANT_MODIFIER_PRICE_UNVERIFIED' && err.statusCode === 422,
      );
      const count = await (db as any)
        .selectFrom('sales')
        .select(sql`count(*)`.as('n'))
        .executeTakeFirst();
      assert.equal(Number((count as any).n), 0, 'no sale is written');
    } finally {
      await db.destroy();
    }
  });

  // 7. Group-option regression guard: a group-option modifier on the
  // same sale still costs from its component WAC — line cost
  // 10 + addon 2 x 2 + cheese 1 x 2 = 16, COGS 16, revenue 130,
  // and the cheese component still deducts (100 -> 99).
  await check('group-option modifier still costs from its component WAC', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, true);
      const total = 100 + 2 * 5 + 1 * 20;
      const saleId = await createAndGetId(
        sales,
        mealPayload([flatAddonMod(2), cheeseOptionMod(1)], {
          payments: [{ paymentChannel: 'cash', amount: total }],
          tenderedAmount: total,
        }),
        cashierAuth,
      );
      const line = await saleLine(db, saleId);
      assert.equal(line.costPrice, 16, 'line cost is meal 10 + addon 4 + cheese 2');
      assert.equal(line.lineTotal, 130, 'line total is meal 100 + addon 10 + cheese 20');
      const journal = await journalByCode(db, 'sale', saleId);
      assert.equal(journal.get('5110')?.debit, 16, 'COGS is the combined line cost 16');
      assert.equal(journal.get('4100')?.credit, 130, 'revenue is the combined 130');
      assert.equal(await stockQty(db, CHEESE_ID), 99, 'cheese stock drops 100 -> 99');
      assert.ok(
        (await movementProductIds(db, saleId)).includes(CHEESE_ID),
        'the cheese component still writes its stock movement',
      );
    } finally {
      await db.destroy();
    }
  });

  // 8. Scope boundary (R4-C): with the restaurant feature OFF the
  // resolver still returns costPrice 0 for every modifier — the sale
  // posts, the line costs the parent WAC only (10), and the addon
  // moves no stock. The client addon price is kept as sent (no
  // server re-pricing when the feature is off).
  await check('non-restaurant tenant still costs flat addons at 0', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales } = buildServices(db, false);
      // The addon price is sent at its real 5 here: with the feature
      // off there is no server re-pricing, so a spoofed 999 would
      // inflate the total. The costPrice stays spoofed — the resolver
      // must still ignore it and return 0.
      const saleId = await createAndGetId(
        sales,
        addonPayload(2, {
          items: [
            {
              productId: MEAL_ID,
              qty: 1,
              price: 100,
              priceType: 'retail',
              unitMultiplier: 1,
              modifiers: [flatAddonMod(2, { price: 5 })],
            },
          ],
        }),
        cashierAuth,
      );
      const line = await saleLine(db, saleId);
      assert.equal(line.costPrice, 10, 'line cost_price is the parent WAC only');
      assert.equal(Number(line.modifiers[0].costPrice), 0, 'the modifier costPrice is 0 with the feature off');
      assert.equal(line.lineTotal, 110, 'revenue still charges the addon price as sent');
      assert.ok(!(await movementProductIds(db, saleId)).includes(ADDON_ID), 'no stock movement for the addon id');
      assert.equal(await stockQty(db, MEAL_ID), 99, 'meal stock still drops 100 -> 99');
    } finally {
      await db.destroy();
    }
  });

  // 9. M12 ride-along: a fully-prepaid-online freelance-courier
  // delivery sale (goods 100 + fee 30, wallet 130) writes the
  // treasury cash_out leg for the courier fee and leaves the STORED
  // expected_cash untouched (500). At base the stored column drops
  // to 470 — the leg was subtracted twice (once in the column, once
  // by the live recompute that already nets the leg).
  await check('M12 prepaid delivery keeps stored expected_cash, leg present', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2, 500);
      const { sales } = buildServices(db, true);
      const saleId = await createAndGetId(
        sales,
        {
          items: [{ productId: MEAL_ID, qty: 1, price: 100, priceType: 'retail', unitMultiplier: 1 }],
          discount: 0,
          taxRate: 0,
          paymentType: 'cash',
          paymentChannel: 'wallet',
          payments: [{ paymentChannel: 'wallet', amount: 130 }],
          tenderedAmount: 0,
          branchId: 1,
          locationId: 10,
          source: 'pos',
          customerId: 7,
          orderType: 'delivery',
          collectionStatus: 'prepaid_online',
          deliveryRepId: 1,
          deliveryFee: 30,
          deliveryFeeMode: 'freelance_courier',
        },
        cashierAuth,
      );
      assert.ok(saleId > 0, 'the prepaid delivery sale posts');
      assert.equal(
        await shiftExpectedCash(db, 1),
        500,
        'stored expected_cash is unchanged — the recompute nets the leg',
      );
      const treasury = await treasuryRows(db);
      assert.equal(treasury.length, 1, 'exactly one treasury row exists');
      assert.equal(treasury[0].txn_type, 'cash_out', 'the courier fee is a cash_out leg');
      assert.equal(Number(treasury[0].amount), -30, 'the leg is the 30 courier fee');
    } finally {
      await db.destroy();
    }
  });

  if (failures.length) throw new Error(`${failures.length} flat-addon case(s) failed: ${failures.join(', ')}`);
  console.log('restaurant-flat-addon-costing.spec: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
