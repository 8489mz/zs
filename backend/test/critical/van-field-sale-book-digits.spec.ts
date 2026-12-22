/*
 * Field-sale pricing at book digits (INV-VAN-FIELD-SALE-BOOK-DIGITS).
 *
 * THE GAP: executeFieldSaleInternal derived the authorized price, the
 * offer savings, the line totals, the sale totals and the cash/credit
 * split with hardcoded two-decimal rounding (Number(x.toFixed(2))) at
 * every step, then postSale re-rounded the already-2dp stored values at
 * book digits — so a 3dp loss survived into the stored sale and the
 * journal. A KWD unit price of 10.125 sold 3 units stored 30.38
 * instead of 30.375.
 *
 * THE RULE: the derivation rounds ONCE with roundMoney at the tenant's
 * book digits, resolved once on the transaction handle (P2 pattern:
 * tenantBaseCurrency + currencyMoneyDigits, fail closed on a
 * base-currency/rate mismatch). postSale already re-rounds at book
 * digits, so it is idempotent over the stored values and unchanged.
 * The return echo reports the stored book-digits values exactly.
 *
 * DECISION, grounded in existing codebase patterns (flagged loudly):
 * the +/-0.05 client-price tolerance STAYS ABSOLUTE. It is a
 * fraud-policy allowance for human price deviation (the Price
 * Integrity Guard), not a rounding artifact: the boundary's
 * one-minor-unit rule (P0-3) governs POSTED imbalance, while this
 * band governs a pre-posting human deviation. Shrinking it to one
 * minor unit at 3dp would demand a supervisor PIN for a 2-fils
 * deviation. The same absolute 0.05 is recorded for the return
 * guards, whose behavior is deliberately unchanged. Client prices
 * themselves ARE rounded at book digits, so a 3dp client price
 * survives and is compared against the 0.05 band at full precision.
 *
 * DELIBERATELY UNCHANGED (LEAVE, with reasons): the fraud
 * attemptedAmount values (audit-log shaping only); the overdue
 * SQL gate (> 0.05) and the overdueAmount sum (they feed only a >0
 * check already covered by oldestOverdueDays and a display string,
 * so the 2dp sum cannot flip the decision — the P1-21 rider is
 * therefore NOT included); the return guards in
 * van-returns.service.ts / van-trip-reconciliation.engine.ts; the
 * van offer-preview derivation (:917-940, executeFieldSale
 * re-derives); sale_items.cost_price (WAC input; postSale rounds
 * the COGS sum at book digits); the credit-check engine's internal
 * 2dp input rounding (separate engine, separate package); the
 * shop-sale analogue calculateAllowedSaleUnitPrice
 * (sales/helpers/sales-write.helper.ts:349, digits UNVERIFIED —
 * follow-up, not touched here).
 *
 * HARNESS: the real VanSalesService + the real
 * AccountingPostingService on PGlite. The tenant foundation is
 * stubbed no-op (documented in the P0-1/P0-2/P0-3 specs);
 * resolveSystemAuthContext is shadowed to the same shape the real
 * method returns, because on PGlite's single-connection dialect a
 * pool read inside the sale transaction would deadlock. The fraud
 * radar is likewise stubbed no-op: recordSuspicionEvent writes on
 * the pool handle, which deadlocks inside the open sale
 * transaction on PGlite (on production Postgres it uses a separate
 * connection, so the behavior is unchanged there). The spec pins
 * the guard's throw, not the audit write.
 *
 * FLOAT ORDER: roundMoney rounds the binary float product; cases
 * pin identity with the canonical engine, not decimal-half behavior.
 *
 * STORAGE GATE (programme-wide, open — flagged loudly, not this
 * package): the spec DDL below declares bare numeric (unbounded),
 * like every other book-digits spec, so its journal assertions prove
 * the COMPUTED journal lines agree exactly at book digits; they
 * cannot see column scales. On real Postgres the sale-side columns
 * this package writes were widened to scale 3 by migration 0258
 * (sales totals, sale_items unit_price/line_total,
 * customer_ledger, sale_payments, customers.balance) and
 * products.cost_price is NUMERIC(20,6) by migration 0252, so the
 * stored-sale agreement is real there — but
 * journal_entry_lines.debit/credit are still NUMERIC(14,2) with no
 * widening migration, so a computed 30.375 stores as 30.38 until a
 * 0258-pattern widening migration lands (the same blind spot as
 * P0-4's spec). sale_items.cost_price is likewise still scale 2, a
 * pre-existing storage fact this package does not touch. The
 * journal widening is a programme-level decision (it gates every
 * landed book-digits package identically) and must not be bundled
 * into this pricing package unilaterally.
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

const TENANT = 't-van-sale';
const ACCOUNT = 'a-van-sale';

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, permissions jsonb, updated_at timestamptz DEFAULT NOW(), is_active boolean DEFAULT true, rep_type text, pin_hash text, pin_salt text, metadata jsonb, branch_id bigint);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric, plate_number text, model_name text, vehicle_type text, fuel_type text, license_expires_at timestamptz, status text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true, phone text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz, metadata text, min_selling_price numeric DEFAULT 0, item_type text);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, shift_name text, end_odometer numeric, distance_km numeric, cash_refunds numeric DEFAULT 0, stock_variance_amount numeric, stock_variance_details jsonb, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, business_day date, submitted_per_day_cash jsonb, submitted_at timestamptz, settled_by bigint, supervisor_id bigint, closed_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, gps_missing_reason text, received_at timestamptz, created_at timestamptz DEFAULT NOW(), customer_name text, customer_phone text, customer_address text, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, updated_at timestamptz, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code varchar(32), settled_at timestamptz, settled_by bigint, delivery_signature text, delivery_photo_url text, delivery_notes text, dispatched_at timestamptz);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, line_discount numeric DEFAULT 0, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb, product_name_en text, price_type text, notes text, serials jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz, address text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW(), created_by bigint);
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE cost_centers (id bigserial PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, code text);
      CREATE TABLE hr_employees (id bigserial PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric DEFAULT 0, payment_channel text, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, van_trip_id bigint, rep_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, gps_lat numeric, gps_lng numeric);
      CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric DEFAULT 0, items_json jsonb, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), received_at timestamptz, updated_at timestamptz DEFAULT NOW());
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric DEFAULT 0, request_key text, payment_channel text, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, opening_cash numeric DEFAULT 0, opening_note text, status text, terminal_code text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), closed_at timestamptz);
      CREATE TABLE van_rep_financial_settlements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric DEFAULT 0, status text, settled_at timestamptz, settled_by bigint, settlement_method text, notes text, receipt_voucher_no text, payroll_run_id bigint, business_day date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE settlement_allocations (id bigserial PRIMARY KEY, tenant_id text, settlement_id bigint, sale_id bigint, customer_payment_id bigint, amount numeric DEFAULT 0, business_day date, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, expense_type text, amount numeric DEFAULT 0, notes text, receipt_photo_url text, created_by_user_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, period_month text, target_amount numeric DEFAULT 0, collection_target numeric, visits_target numeric);
      CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, customer_id bigint, damaged_product_id bigint, damaged_qty numeric, damage_reason text, replacement_product_id bigint, replacement_qty numeric, price_difference numeric, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_holidays (id bigserial PRIMARY KEY, tenant_id text, start_date date, end_date date);
      CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, event_code text, idempotency_key text, details text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE tenants (id text PRIMARY KEY);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_serials (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
      CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
      CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
      CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT false, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
      CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
      CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL, idempotency_key text NOT NULL, operation_type text NOT NULL, status text NOT NULL, request_hash text NOT NULL, document_id text, response_payload text, error_code text, created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW(), completed_at timestamptz);
      CREATE TABLE online_orders (id bigint PRIMARY KEY, tenant_id text, account_id text, order_number text, customer_name text, customer_phone text, customer_address text, customer_notes text, items_json text, subtotal numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, total_amount numeric DEFAULT 0, status text, payment_method text, payment_status text, gateway_provider text, gateway_transaction_id text, gateway_order_id text, gateway_response_json text, paid_at timestamptz, pager_number text, coupon_code text, discount_amount numeric DEFAULT 0, delivery_zone_id bigint, delivery_zone_name text, branch_id bigint, sale_id bigint, shipping_carrier text, fulfillment_type text, country_code text, pickup_branch_id bigint, access_token_hash text, kitchen_draft_sale_id bigint, order_type text, table_number text, stock_reserved boolean DEFAULT false, reserved_branch_id bigint, reserved_location_id bigint, stock_reserved_at timestamptz, idempotency_key text, dispatched_at timestamptz, delivered_at timestamptz, driver_cash_settled boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, tip_relief numeric, courier_relief numeric, exchange_tip_relief numeric(15, 3), exchange_courier_relief numeric(15, 3), branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint, product_id bigint, product_name text, sale_item_id bigint, purchase_item_id bigint, qty numeric, unit_total numeric, line_total numeric, cost_price numeric, allocated_tax numeric);
      CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
      CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
      CREATE TABLE held_sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, table_number text, order_type text, price_type text, branch_id bigint, location_id bigint, delivery_rep_id bigint, collection_status text, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), tip_amount numeric(15, 3) DEFAULT 0, loyalty_points_redeemed integer DEFAULT 0, pager_number text, delivery_fee_mode text, online_order_id bigint, dining_course text, guest_count integer, guest_check_printed_at timestamptz);
      CREATE TABLE held_sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, held_sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, unit_name text, unit_multiplier numeric, price_type text, notes text, modifiers jsonb, created_at timestamptz DEFAULT NOW());
    `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>, currency: string): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: currency }).execute();
  // Book-digits spec, not a cap spec: lift the tenant rep-discount cap
  // so case 6's 5.005 invoice discount (16.5%) is not refused by the
  // 5% default cap; the invoice-discount permission itself is granted
  // on the rep row below.
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'vanRepDiscountCapPercent', value: '100' })
    .execute();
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
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep 1',
      van_location_id: 20,
      is_van_rep: true,
      permissions: JSON.stringify({
        can_give_discount: true,
        can_give_invoice_discount: true,
        max_discount_percent: 0,
        can_collect_cash: true,
      }),
    })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, rep_id: 1, van_location_id: 20, status: 'open' })
    .execute();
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
  return service;
}

async function saleRow(db: Kysely<Database>, id: number): Promise<any> {
  return (db as any)
    .selectFrom('sales')
    .selectAll()
    .where('id', '=', id)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow();
}

async function saleItems(db: Kysely<Database>, saleId: number): Promise<any[]> {
  return (db as any)
    .selectFrom('sale_items')
    .selectAll()
    .where('sale_id', '=', saleId)
    .where('tenant_id', '=', TENANT)
    .execute();
}

async function journalLines(
  db: Kysely<Database>,
  saleId: number,
): Promise<Array<{ accountId: number; debit: number; credit: number }>> {
  const rows = (await (db as any)
    .selectFrom('journal_entry_lines')
    .innerJoin('journal_entries', 'journal_entries.id', 'journal_entry_lines.journal_entry_id')
    .select(['journal_entry_lines.account_id', 'journal_entry_lines.debit', 'journal_entry_lines.credit'])
    .where('journal_entries.source_type', '=', 'sale')
    .where('journal_entries.source_id', '=', saleId)
    .where('journal_entries.tenant_id', '=', TENANT)
    .execute()) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({ accountId: Number(r.account_id), debit: Number(r.debit), credit: Number(r.credit) }));
}

function lineFor(
  lines: Array<{ accountId: number; debit: number; credit: number }>,
  accountId: number,
): { debit: number; credit: number } {
  const found = lines
    .filter((l) => l.accountId === accountId)
    .reduce((acc, l) => ({ debit: acc.debit + l.debit, credit: acc.credit + l.credit }), { debit: 0, credit: 0 });
  return found;
}

async function main(): Promise<void> {
  // 1. KWD 3dp no-offer cash sale: 10.125 x 3 posts exactly 30.375.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await seedProduct(db, 101, 10.125, 4.005, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 30.375,
        items: [{ productId: 101, qty: 3 }],
      });
      assert.equal(res.total, 30.375);
      assert.equal(res.subtotal, 30.375);
      assert.equal(res.discount, 0);
      const sale = await saleRow(db, res.saleId);
      assert.equal(Number(sale.total), 30.375);
      assert.equal(Number(sale.subtotal), 30.375);
      const items = await saleItems(db, res.saleId);
      assert.equal(items.length, 1);
      assert.equal(Number(items[0].unit_price), 10.125);
      assert.equal(Number(items[0].line_total), 30.375);
      const lines = await journalLines(db, res.saleId);
      assert.equal(lineFor(lines, 1130).debit, 30.375); // rep custody
      assert.equal(lineFor(lines, 4100).credit, 30.375); // revenue
      assert.equal(lineFor(lines, 5100).debit, 12.015); // COGS 3 x 4.005
      assert.equal(lineFor(lines, 1140).credit, 12.015); // inventory
      assert.equal(
        lines.reduce((s, l) => s + l.debit, 0),
        lines.reduce((s, l) => s + l.credit, 0),
      );
    } finally {
      await db.destroy();
    }
  }

  // 2. KWD percent offer: 20.25 -10% = 18.225, savings 2.025, qty 2.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await seedProduct(db, 102, 20.25, 5, 10);
      await (db as any)
        .insertInto('product_offers')
        .values({ product_id: 102, offer_type: 'percent', value: 10, min_qty: 1, tenant_id: TENANT, is_active: true })
        .execute();
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 36.45,
        items: [{ productId: 102, qty: 2 }],
      });
      assert.equal(res.total, 36.45);
      assert.equal(res.subtotal, 40.5);
      assert.equal(res.discount, 4.05);
      const items = await saleItems(db, res.saleId);
      assert.equal(Number(items[0].unit_price), 18.225);
      assert.equal(Number(items[0].line_total), 36.45);
      assert.equal(Number(items[0].unit_offer_savings), 2.025);
      assert.equal(items[0].pricing_tier_type, 'offer');
      const lines = await journalLines(db, res.saleId);
      assert.equal(lineFor(lines, 1130).debit, 36.45);
      assert.equal(lineFor(lines, 4300).debit, 4.05);
      assert.equal(lineFor(lines, 4100).credit, 40.5);
    } finally {
      await db.destroy();
    }
  }

  // 3. EGP 2dp identity + absolute 0.05 tolerance: client 100.15 accepted.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 103, 100.12, 50, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 100.15,
        items: [{ productId: 103, qty: 1, unitPrice: 100.15 }],
      });
      assert.equal(res.total, 100.15);
      const items = await saleItems(db, res.saleId);
      assert.equal(Number(items[0].unit_price), 100.15);
    } finally {
      await db.destroy();
    }
  }

  // 4. Absolute tolerance enforced: client 100.06 (0.06 below) needs a PIN.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'EGP');
      await seedProduct(db, 103, 100.12, 50, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          items: [{ productId: 103, qty: 1, unitPrice: 100.06 }],
        }),
        (err: any) =>
          String(err?.message || err).includes('PRICE_DISCOUNT_REQUIRES_SUPERVISOR_PIN') ||
          String(err?.code || '').includes('PRICE_DISCOUNT_REQUIRES_SUPERVISOR_PIN'),
      );
      const count = (await (db as any)
        .selectFrom('sales')
        .select(sql`count(*)`.as('c'))
        .where('tenant_id', '=', TENANT)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(count.c), 0);
    } finally {
      await db.destroy();
    }
  }

  // 5. KWD split: 30.375 split into cash 10.125 + credit 20.25 exactly.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await seedProduct(db, 101, 10.125, 4.005, 10);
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
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'split',
        paidAmount: 10.125,
        customerId: 7,
        items: [{ productId: 101, qty: 3 }],
      });
      assert.equal(res.cashPaid, 10.125);
      assert.equal(res.creditOwed, 20.25);
      assert.equal(Number((await saleRow(db, res.saleId)).total), 30.375);
      const cust = (await (db as any)
        .selectFrom('customers')
        .select('balance')
        .where('id', '=', 7)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(cust.balance), 20.25);
      const ledger = (await (db as any)
        .selectFrom('customer_ledger')
        .select(['amount', 'balance_after'])
        .where('reference_id', '=', res.saleId)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(ledger.amount), 20.25);
      assert.equal(Number(ledger.balance_after), 20.25);
      const lines = await journalLines(db, res.saleId);
      // Split journal: rep-cash portion 10.125 + customer receivable 20.25.
      assert.equal(lineFor(lines, 1130).debit, 30.375);
      assert.equal(lineFor(lines, 4100).credit, 30.375);
    } finally {
      await db.destroy();
    }
  }

  // 6. KWD cash discount at book digits: 5.005 off 30.375 leaves 25.37.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await seedProduct(db, 101, 10.125, 4.005, 10);
      const service = buildService(db);
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 25.37,
        cashDiscountAmount: 5.005,
        items: [{ productId: 101, qty: 3 }],
      });
      assert.equal(res.total, 25.37);
      assert.equal(res.discount, 5.005);
      const lines = await journalLines(db, res.saleId);
      assert.equal(lineFor(lines, 1130).debit, 25.37);
      assert.equal(lineFor(lines, 4300).debit, 5.005);
      assert.equal(lineFor(lines, 4100).credit, 30.375);
    } finally {
      await db.destroy();
    }
  }

  // 7. Fail closed on currency mismatch: settings KWD, base rate EGP.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db, 'KWD');
      await (db as any)
        .updateTable('currency_exchange_rates')
        .set({ currency_code: 'EGP' })
        .where('tenant_id', '=', TENANT)
        .execute();
      await seedProduct(db, 101, 10.125, 4.005, 10);
      const service = buildService(db);
      await assert.rejects(
        service.executeFieldSale(1, TENANT, ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          items: [{ productId: 101, qty: 1 }],
        }),
        (err: any) => String(err?.message || err).includes('عملة الأساس'),
      );
      const count = (await (db as any)
        .selectFrom('sales')
        .select(sql`count(*)`.as('c'))
        .where('tenant_id', '=', TENANT)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(count.c), 0);
    } finally {
      await db.destroy();
    }
  }

  // 8. Source pin: trx-handle digits + book-digits derivation in the
  // executeFieldSaleInternal slice; old 2dp pricing strings gone;
  // the absolute 0.05 tolerance and the fraud-audit shaping remain.
  {
    const source = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
      'utf8',
    );
    const start = source.indexOf('public async executeFieldSaleInternal(');
    const end = source.length;
    assert.ok(start > 0 && end > start);
    const body = source.slice(start, end);
    assert.ok(body.includes('tenantBaseCurrency(trx, tenantId)'), 'digits resolved on the transaction handle');
    assert.ok(body.includes('let toBookMoney'), 'single book-digits helper hoisted for the return echo');
    assert.ok(body.includes('toBookMoney = (value: unknown)'), 'helper assigned on the transaction handle');
    assert.ok(body.includes('baseUnitPrice'), 'single undiscounted baseline');
    assert.ok(body.includes('<= 0.05'), 'tolerance stays absolute 0.05');
    assert.ok(body.includes('systemAuthorizedPrice - 0.05'), 'PIN threshold stays absolute 0.05');
    assert.ok(body.includes('attemptedAmount: attemptedDiff'), 'fraud audit shaping deliberately left');
    for (const gone of [
      'defaultBasePrice * multiplier).toFixed(2)',
      '(unitPrice * inputQty).toFixed(2)',
      '(totalSale - cashDiscount).toFixed(2)',
      'rawPaid.toFixed(2)',
      'totalSale.toFixed(2)',
      'subtotalSale - totalSale).toFixed(2)',
    ]) {
      assert.ok(!body.includes(gone), `old 2dp derivation must be gone: ${gone}`);
    }
  }

  console.log('van-field-sale-book-digits: all cases passed');
}

main()
  .then(async () => {
    console.log('van-field-sale-book-digits: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
