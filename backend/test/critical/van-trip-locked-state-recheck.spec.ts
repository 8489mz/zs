/*
 * New file: backend/test/critical/van-trip-locked-state-recheck.spec.ts
 *
 * WHAT THIS PINS (INV-VAN-TRIP-LOCKED-STATE-RECHECK): seven places read
 * the governing state on an unlocked handle and never re-checked it
 * under lock inside the write transaction, so a trip settled (or a
 * requisition dispatched, an order converted, a shortage pushed)
 * between the pre-check and the commit still went through. Every fix
 * below follows the one pattern settleTrip / settleRepFinancialItem
 * already use correctly: re-read the governing row FOR UPDATE as the
 * first statement of the transaction, and flip it with a status
 * predicate checked against the affected rows.
 *
 * WHAT IS DRIVEN (real PGlite, real service methods — no mocks except
 * the two seams the production code itself owns: a stubbed
 * postVanTripSettlement for the settle test, and a stubbed
 * SalesService.createSale for the conversion test):
 * (a) a field sale on a trip settled mid-flight is rejected INVALID_TRIP;
 * (b) a field collection on a trip settled mid-flight is rejected INVALID_TRIP;
 * (c) settleTrip re-reads expenses + collected cash inside the transaction
 *     (an expense posted mid-flight changes expectedCash);
 * (d) two open trips for one rep are impossible — migration 0314's partial
 *     unique index rejects the second insert, and openTripAndLoad refuses
 *     the second open;
 * (e) markRequisitionDispatched twice: the second call fails ALREADY_DISPATCHED;
 * (e2) review/delete/driver-cancel of a permit dispatched between
 *     the pre-read and the write all refuse, row and pre-sales
 *     allocations unchanged (INV-VAN-DISPATCHED-PERMIT-IMMUTABLE);
 * (f) convertPreSalesOrderToInvoice twice / on a 'converting' order / on a
 *     failed sale: one sale only, claim reverts on failure, in-progress
 *     fails closed;
 * (g) pushRepShortagesToPayroll twice: the second call reports failure and
 *     inserts no second payroll adjustment.
 *
 * The mid-flight races in (a)/(b)/(c) are driven with a transaction
 * proxy: the first in-transaction read of the governing table first
 * applies the concurrent change on the same transaction handle (a
 * second connection cannot exist on PGlite), then delegates to the
 * real read — so the pre-check sees 'open' and the locked re-read
 * sees the new state, exactly as a concurrent request would produce
 * it. Removing any locked re-read makes its test fail (proven by
 * temporary revert during development).
 *
 * NOT DRIVEN: true two-connection concurrency (needs live Postgres —
 * PGlite is single-connection, so the lock's serialization itself is
 * code-reviewed, not driven concurrently); a live Postgres run; the
 * frontend trip screens (untouched).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { VanRequisitionsService } from '../../src/modules/delivery-reps/services/van-requisitions.service';
import { VanPreSalesService } from '../../src/modules/delivery-reps/services/van-pre-sales.service';
import { up as openTripIndexUp } from '../../src/database/migrations/2040000000314_van_open_trip_unique_index';

const TENANT = 't1';
const ACCOUNT = 'a1';

const adminAuth: any = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['deliveryReps', 'accounting'],
  tenantId: TENANT,
  accountId: ACCOUNT,
};

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    INSERT INTO settings VALUES ('t1','vanPreSalesEnabled','true'),('t1','vanBogoEnabled','true'),('t1','vanAutoCommissionEnabled','true');
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, national_id text, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), permissions jsonb, is_active boolean DEFAULT true, rep_type text, pin_hash text, pin_salt text, metadata jsonb, branch_id bigint);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric, plate_number text, model_name text, vehicle_type text, fuel_type text, license_expires_at timestamptz, status text);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, business_day text, submitted_per_day_cash jsonb, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, updated_at timestamptz, shift_name text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), expense_type text, notes text, receipt_photo_url text, created_by_user_id bigint, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, stock_qty numeric DEFAULT 0, is_active boolean DEFAULT true, default_location_id bigint, updated_at timestamptz, style_code text, metadata text, reserved_qty numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, half_wholesale_price numeric, track_serials boolean DEFAULT false, min_selling_price numeric DEFAULT 0, item_type text);
    CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, metadata text, customer_type text, location_url text, is_active boolean DEFAULT true, updated_at timestamptz, address text, is_credit_blocked boolean DEFAULT false, credit_block_reason text, price_list_id bigint, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW(), created_by bigint);
    CREATE TABLE van_rep_financial_settlements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric DEFAULT 0, status text, notes text, settled_at timestamptz, settled_by bigint, settlement_method text, receipt_voucher_no text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), payroll_run_id bigint, business_day date);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sales_orders (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, order_number text, order_source text, status text, sale_id bigint, customer_id bigint, customer_name text, customer_phone text, rep_id bigint, branch_id bigint, warehouse_location_id bigint, payment_terms text, discount_amount numeric DEFAULT 0, total_amount numeric DEFAULT 0, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text, delivery_date timestamptz, customer_address text, tax_amount numeric DEFAULT 0);
    CREATE TABLE sales_order_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint, product_id bigint, quantity numeric, reserved_quantity numeric DEFAULT 0, delivered_quantity numeric DEFAULT 0, unit_price numeric DEFAULT 0, discount numeric DEFAULT 0, unit_name text, rejected_quantity numeric DEFAULT 0);
    CREATE TABLE sales (client_tx_id text, transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, van_trip_id bigint, status text, total numeric DEFAULT 0, payment_type text, payment_channel text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, delivery_status text, driver_cash_settled boolean DEFAULT false, settled_at timestamptz, settled_by bigint, delivery_rep_id bigint, doc_no text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, gps_missing_reason text, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, received_at timestamptz, customer_name text, customer_phone text, customer_address text, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, dining_course text, pager_number text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code varchar(32), delivery_signature text, delivery_photo_url text, delivery_notes text, dispatched_at timestamptz);
    CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigint PRIMARY KEY, tenant_id text, account_id text, van_trip_id bigint, amount numeric DEFAULT 0, payment_channel text, created_at timestamptz DEFAULT NOW(), customer_id bigint, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, rep_id bigint, client_tx_id text, received_at timestamptz, gps_lat numeric, gps_lng numeric);
    CREATE TABLE sale_payments (id bigint PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, amount numeric DEFAULT 0, payment_channel text, created_at timestamptz DEFAULT NOW(), applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, status text, refund_method text, total_amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), doc_no text, rep_id bigint, customer_id bigint, sale_id bigint, return_reason text, items_json jsonb, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, received_at timestamptz, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, location_id bigint, status text, opened_by bigint, created_at timestamptz DEFAULT NOW(), doc_no text, opening_cash numeric DEFAULT 0, opening_note text, terminal_code text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, updated_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigint PRIMARY KEY, tenant_id text, account_id text, request_key text, created_at timestamptz DEFAULT NOW(), txn_type text, amount numeric DEFAULT 0, payment_channel text, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE hr_payroll_runs (id bigint PRIMARY KEY, tenant_id text, account_id text, period_month text, start_date date, end_date date, created_at timestamptz DEFAULT NOW());
    CREATE TABLE hr_employees (id bigint PRIMARY KEY, tenant_id text, account_id text, display_name text, national_id text, status text, name text);
    CREATE TABLE hr_employee_adjustments (id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, adjustment_type text, amount_type text, amount numeric, date date, reason text, status text, source_type text, source_id text, created_by bigint, updated_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), accounting_category text);
      CREATE TABLE cost_centers (id bigserial PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, code text);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_account_id bigint);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb, product_name_en text, price_type text, notes text, serials jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE settlement_allocations (id bigserial PRIMARY KEY, tenant_id text, settlement_id bigint, sale_id bigint, customer_payment_id bigint, amount numeric DEFAULT 0, business_day date, created_at timestamptz DEFAULT NOW());
      CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, period_month text, target_amount numeric DEFAULT 0, collection_target numeric, visits_target numeric);
      CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, customer_id bigint, damaged_product_id bigint, damaged_qty numeric, damage_reason text, replacement_product_id bigint, replacement_qty numeric, price_difference numeric, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_holidays (id bigserial PRIMARY KEY, tenant_id text, start_date date, end_date date);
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

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb.insertInto('branches').values({ id: 1, tenant_id: TENANT, name: 'Main', is_active: true }).execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Warehouse',
      code: 'WH',
      is_active: true,
      location_type: 'branch_stock',
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 10,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Van',
      code: 'VAN_4',
      is_active: true,
      location_type: 'van_stock',
    })
    .execute();
}

async function seedRep(db: Kysely<Database>, repId: number, extra: Record<string, unknown> = {}): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: repId,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: `Rep ${repId}`,
      phone: null,
      vehicle_plate: null,
      van_location_id: 10,
      employee_id: null,
      national_id: null,
      ...extra,
    })
    .execute();
}

async function seedTrip(
  db: Kysely<Database>,
  tripId: number,
  repId: number,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: tripId,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: repId,
      vehicle_id: null,
      start_odometer: 100,
      end_odometer: null,
      van_location_id: 10,
      source_warehouse_id: 1,
      status: 'open',
      settlement_status: 'open',
      loaded_amount: 0,
      sales_amount: 0,
      cash_collected: 0,
      credit_sales: 0,
      returns_amount: 0,
      cash_refunds: 0,
      total_instapay_sales: 0,
      total_instapay_collections: 0,
      variance: 0,
      ...extra,
    })
    .execute();
}

async function tripRow(db: Kysely<Database>, tripId: number): Promise<any> {
  return (db as any).selectFrom('van_sales_trips').selectAll().where('id', '=', tripId).executeTakeFirst();
}

/**
 * A proxy around a Kysely query builder that runs `hook` once, just
 * before the FIRST terminal execution (execute / executeTakeFirst /
 * executeTakeFirstOrThrow) of that builder chain. Kysely builders are
 * immutable — every chained call returns a new builder — so wrapping
 * only the builder selectFrom returns would be dropped by the first
 * .where(); the proxy re-wraps every chained builder instead.
 */
function proxiedBuilder(builder: any, hook: (() => Promise<void>) | undefined, fired: Set<string>, key: string): any {
  if (!hook) return builder;
  return new Proxy(builder, {
    get(target: any, prop: string) {
      if (prop === 'executeTakeFirst' || prop === 'execute' || prop === 'executeTakeFirstOrThrow') {
        if (!fired.has(key)) {
          return async (...args: any[]) => {
            fired.add(key);
            await hook();
            return target[prop](...args);
          };
        }
        return target[prop].bind(target);
      }
      const value = target[prop];
      if (typeof value === 'function') {
        return (...args: any[]) => {
          const out = value.apply(target, args);
          // Re-wrap only chained builders (which carry a terminal
          // method); promises and plain nodes pass through untouched.
          if (
            out &&
            typeof out === 'object' &&
            (typeof out.executeTakeFirst === 'function' || typeof out.execute === 'function')
          ) {
            return proxiedBuilder(out, hook, fired, key);
          }
          return out;
        };
      }
      return value;
    },
  });
}

/**
 * Wraps a real Kysely db so the transaction handle intercepts the
 * FIRST in-transaction read of a governing table: the hook applies a
 * concurrent change on the same handle first, then the real read
 * runs — the pre-check saw the old state, the locked re-read sees
 * the new one. Outer (pre-check) reads are never intercepted.
 */
function proxyDb(
  realDb: Kysely<Database>,
  hooks: {
    tripSettled?: (trx: any, tripId: number) => Promise<void>;
    expenseAdded?: (trx: any, tripId: number) => Promise<void>;
    requisitionDispatched?: (trx: any) => Promise<void>;
  },
  tripId: number,
): any {
  const fired = new Set<string>();
  const interceptedTrx = (realTrx: any): any =>
    new Proxy(realTrx, {
      get(target: any, prop: string) {
        if (prop === 'selectFrom') {
          return (table: string, ...rest: any[]) => {
            const builder: any = target.selectFrom(table, ...rest);
            if (table === 'van_sales_trips' && hooks.tripSettled) {
              const hook = () => hooks.tripSettled!(realTrx, tripId);
              return proxiedBuilder(builder, hook, fired, 'van_sales_trips');
            }
            if (table === 'van_load_requisitions' && hooks.requisitionDispatched) {
              const hook = () => hooks.requisitionDispatched!(realTrx);
              return proxiedBuilder(builder, hook, fired, 'van_load_requisitions');
            }
            if (table === 'van_trip_expenses' && hooks.expenseAdded) {
              const hook = () => hooks.expenseAdded!(realTrx, tripId);
              return proxiedBuilder(builder, hook, fired, 'van_trip_expenses');
            }
            return builder;
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  return {
    getExecutor: () => (realDb as any).getExecutor(),
    selectFrom: (...args: any[]) => (realDb as any).selectFrom(...args),
    insertInto: (...args: any[]) => (realDb as any).insertInto(...args),
    updateTable: (...args: any[]) => (realDb as any).updateTable(...args),
    deleteFrom: (...args: any[]) => (realDb as any).deleteFrom(...args),
    transaction: () => ({
      execute: async (cb: any) =>
        (realDb as any).transaction().execute(async (realTrx: any) => cb(interceptedTrx(realTrx))),
    }),
  };
}

function buildVanService(db: any, extra: Record<string, any> = {}): any {
  const service = Object.create(VanSalesService.prototype);
  service.db = db;
  service.accountingPosting = {
    postVanTripSettlement: async () => 1,
    postVanStockTransfer: async () => 1,
    postSale: async () => 1,
    clearPostingFailure: async () => undefined,
  };
  service.recordSuspicionEvent = async () => undefined;
  service.resolveSystemAuthContext = async () => adminAuth;
  Object.assign(service, extra);
  return service;
}

async function main(): Promise<void> {
  // (a) Field sale on a trip settled mid-flight: rejected INVALID_TRIP.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRep(db, 4);
      await seedTrip(db, 11, 4);
      let hookFired = false;
      const service = buildVanService(
        proxyDb(
          db,
          {
            tripSettled: async (trx: any, tripId: number) => {
              hookFired = true;
              await trx.updateTable('van_sales_trips').set({ status: 'settled' }).where('id', '=', tripId).execute();
            },
          },
          11,
        ),
      );
      await assert.rejects(
        () =>
          service.executeFieldSaleInternal(4, TENANT, ACCOUNT, {
            tripId: 11,
            paymentMethod: 'cash',
            items: [{ productId: 1, qty: 1 }],
          }),
        /INVALID_TRIP/,
      );
      assert.equal(hookFired, true, 'the concurrent settle must land before the locked re-read');
      // The guard's rejection rolls the transaction back, so the
      // hook's simulated settle is rolled back with it — the trip is
      // 'open' again, and the sale never committed. The proof is the
      // rejection itself plus zero ledger rows below.
      assert.equal((await tripRow(db, 11)).status, 'open', 'the rejected transaction rolled back');
      assert.equal(
        await (db as any)
          .selectFrom('customer_ledger')
          .selectAll()
          .execute()
          .then((r: any[]) => r.length),
        0,
        'no collection/sale ledger row was written',
      );
    } finally {
      await db.destroy();
    }
    console.log('  (a) sale on mid-flight settled trip rejected passed');
  }

  // (a2) Field sale on a trip already settled at the pre-check: same rejection, no transaction.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRep(db, 4);
      await seedTrip(db, 11, 4, { status: 'settled', settlement_status: 'settled' });
      const service = buildVanService(db);
      await assert.rejects(
        () =>
          service.executeFieldSaleInternal(4, TENANT, ACCOUNT, {
            tripId: 11,
            paymentMethod: 'cash',
            items: [{ productId: 1, qty: 1 }],
          }),
        /INVALID_TRIP/,
      );
    } finally {
      await db.destroy();
    }
    console.log('  (a2) sale on already-settled trip rejected passed');
  }

  // (a3) INV-VAN-QUARANTINED-SALE-RESOLUTION: offline sale whose trip
  // closed before sync retargets to the rep's open trip (same van).
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRep(db, 4);
      await seedTrip(db, 11, 4, { status: 'settled', settlement_status: 'settled' });
      await seedTrip(db, 12, 4);
      const anyDb = db as any;
      await anyDb
        .insertInto('products')
        .values({
          id: 1,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'SKU 1',
          stock_qty: 50,
          cost_price: 40,
          retail_price: 100,
          wholesale_price: 100,
          min_selling_price: 0,
          is_active: true,
          item_type: 'product',
          default_location_id: 10,
        })
        .execute();
      await anyDb
        .insertInto('product_location_stock')
        .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 1, branch_id: 1, location_id: 10, qty: 50 })
        .execute();
      await anyDb
        .insertInto('customers')
        .values({
          id: 7,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'Shop 7',
          balance: 0,
          credit_limit: 50000,
          customer_type: 'retail',
          is_active: true,
        })
        .execute();
      const service = buildVanService(db);
      const res: any = await service.executeFieldSaleInternal(4, TENANT, ACCOUNT, {
        tripId: 11,
        customerId: 7,
        paymentMethod: 'credit',
        items: [{ productId: 1, qty: 1, unitPrice: 100 }],
        clientTxId: 'quarantined-sale-1',
        offlineCreatedAt: new Date(Date.now() - 3600_000).toISOString(),
      });
      assert.ok(res, 'offline sale on closed trip posts via retarget');
      const sales = await anyDb.selectFrom('sales').selectAll().execute();
      assert.equal(sales.length, 1, 'one sale row');
      assert.equal(Number(sales[0].van_trip_id), 12, 'posted on open trip, not closed one');
    } finally {
      await db.destroy();
    }
    console.log('  (a3) quarantined offline sale retargets to open trip passed');
  }

  // (b) Field collection on a trip settled mid-flight: rejected INVALID_TRIP.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRep(db, 4);
      await seedTrip(db, 11, 4);
      await (db as any)
        .insertInto('customers')
        .values({
          id: 21,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'Shop',
          phone: null,
          balance: 100,
          credit_limit: 0,
          metadata: null,
          customer_type: 'cash',
          is_active: true,
        })
        .execute();
      let hookFired = false;
      const service = buildVanService(
        proxyDb(
          db,
          {
            tripSettled: async (trx: any, tripId: number) => {
              hookFired = true;
              await trx.updateTable('van_sales_trips').set({ status: 'settled' }).where('id', '=', tripId).execute();
            },
          },
          11,
        ),
      );
      await assert.rejects(
        () =>
          service.recordFieldCollectionInternal(4, TENANT, ACCOUNT, {
            tripId: 11,
            customerId: 21,
            amount: 50,
          }),
        /INVALID_TRIP/,
      );
      assert.equal(hookFired, true, 'the concurrent settle must land before the locked re-read');
      assert.equal(
        await (db as any)
          .selectFrom('customer_ledger')
          .selectAll()
          .execute()
          .then((r: any[]) => r.length),
        0,
        'no collection ledger row was written',
      );
    } finally {
      await db.destroy();
    }
    console.log('  (b) collection on mid-flight settled trip rejected passed');
  }

  // (c) settleTrip re-reads the money inside the transaction: an
  // expense posted mid-flight (cash 100, expense 30) settles on
  // expectedCash 70, not the pre-transaction 100.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRep(db, 4);
      await seedTrip(db, 11, 4, { cash_collected: 100 });
      let hookFired = false;
      const service = buildVanService(
        proxyDb(
          db,
          {
            expenseAdded: async (trx: any, tripId: number) => {
              hookFired = true;
              await trx
                .insertInto('van_trip_expenses')
                .values({
                  tenant_id: TENANT,
                  account_id: ACCOUNT,
                  trip_id: tripId,
                  amount: 30,
                })
                .execute();
            },
          },
          11,
        ),
      );
      const result = await service.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 11,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
        },
        adminAuth,
      );
      assert.equal(hookFired, true, 'the mid-flight expense must land before the locked money re-read');
      assert.equal(result.expectedCash, 70, 'expected cash uses the in-transaction expense total');
      assert.equal(result.tripExpenses, 30, 'trip expenses are the in-transaction total');
      assert.equal(result.variance, -70, 'variance follows the re-read expected cash');
      assert.equal((await tripRow(db, 11)).status, 'settled', 'the trip is settled');
      assert.equal(Number((await tripRow(db, 11)).variance || 0), -70, 'the stored variance is the re-read one');
      const shortages = await (db as any).selectFrom('van_rep_financial_settlements').selectAll().execute();
      assert.equal(shortages.length, 1, 'exactly one shortage row');
      assert.equal(shortages[0].entry_type, 'cash_shortage', 'the shortage is a cash shortage');
      assert.equal(Number(shortages[0].amount || 0), 70, 'the shortage amount is the re-read variance');
    } finally {
      await db.destroy();
    }
    console.log('  (c) settleTrip money re-read inside the transaction passed');
  }

  // (d) Two open trips for one rep are impossible (migration 0314),
  // and openTripAndLoad refuses the second open.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await openTripIndexUp(db as any);
      await seedRep(db, 4);
      await seedRep(db, 5);
      await seedRep(db, 6);
      await seedTrip(db, 11, 4);
      await assert.rejects(
        () => seedTrip(db, 12, 4),
        /uq_van_trips_one_open_per_rep/,
        'the second open insert for the same rep must violate the index',
      );
      await seedTrip(db, 13, 4, { status: 'settled', settlement_status: 'settled' });
      await seedTrip(db, 14, 5);
      const service = buildVanService(db);
      await assert.rejects(
        () => service.openTripAndLoad(4, TENANT, ACCOUNT, { items: [] }),
        /TRIP_ALREADY_OPEN/,
        'openTripAndLoad refuses a second open trip for the same rep',
      );
      const opened = await service.openTripAndLoad(6, TENANT, ACCOUNT, { items: [] });
      assert.equal(opened.ok, true, 'a rep with no open trip opens one');
      assert.ok(Number(opened.tripId) > 0, 'the new trip has an id');
      await assert.rejects(
        () => service.openTripAndLoad(6, TENANT, ACCOUNT, { items: [] }),
        /TRIP_ALREADY_OPEN/,
        'the just-opened trip blocks a second open',
      );
    } finally {
      await db.destroy();
    }
    console.log('  (d) one open trip per rep (index + service) passed');
  }

  // (e) markRequisitionDispatched twice: the second call fails closed.
  {
    const { db } = await makeDb();
    try {
      await (db as any)
        .insertInto('van_load_requisitions')
        .values({
          id: 201,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'REQ-1',
          rep_id: 4,
          source_warehouse_id: 1,
          status: 'pending',
          requested_items: '[]',
          approved_items: '[]',
          notes: null,
          rejection_reason: null,
          trip_id: null,
          reviewed_by: null,
        })
        .execute();
      const service = Object.create(VanRequisitionsService.prototype);
      service.db = db;
      const first = await service.markRequisitionDispatched(TENANT, 201, 11, 99);
      assert.equal(first.ok, true, 'the first dispatch succeeds');
      const row = await (db as any)
        .selectFrom('van_load_requisitions')
        .selectAll()
        .where('id', '=', 201)
        .executeTakeFirst();
      assert.equal(row.status, 'dispatched', 'the row is dispatched');
      assert.equal(Number(row.trip_id), 11, 'the dispatch links the first trip');
      await assert.rejects(
        () => service.markRequisitionDispatched(TENANT, 201, 12, 99),
        /ALREADY_DISPATCHED/,
        'the second dispatch fails closed',
      );
      const rowAfter = await (db as any)
        .selectFrom('van_load_requisitions')
        .selectAll()
        .where('id', '=', 201)
        .executeTakeFirst();
      assert.equal(Number(rowAfter.trip_id), 11, 'the second dispatch did not overwrite the trip link');
    } finally {
      await db.destroy();
    }
    console.log('  (e) double dispatch fails closed passed');
  }

  // (e2) A permit dispatched between the pre-read and the write is
  // never rewritten, deleted, or driver-cancelled. The proxy flips
  // the row to 'dispatched' on the transaction handle just before
  // the locked re-read; the refusal rolls that flip back with the
  // transaction, so the row and its pre-sales allocation must read
  // exactly as seeded afterwards. The same three calls then succeed
  // on the still-pending permits through the plain handle.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRep(db, 4);
      const anyDb = db as any;
      await anyDb
        .insertInto('products')
        .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, name: 'Item A', stock_qty: 100, cost_price: 10 })
        .execute();
      await anyDb
        .insertInto('product_location_stock')
        .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 1, branch_id: 1, location_id: 1, qty: 100 })
        .execute();
      const seedPermit = async (id: number) => {
        await anyDb
          .insertInto('van_load_requisitions')
          .values({
            id,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            doc_no: `REQ-${id}`,
            rep_id: 4,
            source_warehouse_id: 1,
            status: 'pending',
            requested_items: JSON.stringify([{ productId: 1, qty: 2 }]),
            approved_items: '[]',
            notes: null,
            rejection_reason: null,
            trip_id: null,
            reviewed_by: null,
          })
          .execute();
        await anyDb
          .insertInto('sales_orders')
          .values({
            id: id + 100,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            order_number: `SO-${id}`,
            order_source: 'pre_sales_rep',
            status: 'allocated_for_load',
            rep_id: 4,
            warehouse_location_id: 1,
            load_requisition_id: id,
            assigned_rep_id: 4,
          })
          .execute();
      };
      await seedPermit(202);
      await seedPermit(203);
      await seedPermit(204);
      const permitRow = async (id: number) =>
        anyDb.selectFrom('van_load_requisitions').selectAll().where('id', '=', id).executeTakeFirst();
      const allocationRow = async (id: number) =>
        anyDb
          .selectFrom('sales_orders')
          .selectAll()
          .where('id', '=', id + 100)
          .executeTakeFirst();
      const assertUnchanged = async (id: number) => {
        const row = await permitRow(id);
        assert.ok(row, `permit ${id} still exists`);
        assert.equal(row.status, 'pending', 'the refused write rolled back with the simulated dispatch');
        assert.equal(row.approved_items, '[]', 'approved_items never rewritten');
        const allocation = await allocationRow(id);
        assert.equal(allocation.status, 'allocated_for_load', 'allocation not released by a refused write');
        assert.equal(Number(allocation.load_requisition_id), id, 'allocation still bound to the permit');
      };
      const dispatchedMidFlight = (id: number) => ({
        requisitionDispatched: async (trx: any) => {
          await trx
            .updateTable('van_load_requisitions')
            .set({ status: 'dispatched', trip_id: 11 })
            .where('id', '=', id)
            .execute();
        },
      });
      const racingService = (id: number) => {
        const service = Object.create(VanRequisitionsService.prototype);
        service.db = proxyDb(db, dispatchedMidFlight(id), 11);
        return service;
      };
      const plainService = () => {
        const service = Object.create(VanRequisitionsService.prototype);
        service.db = db;
        return service;
      };

      await assert.rejects(
        () => racingService(202).reviewLoadRequisition(TENANT, 202, [{ productId: 1, qty: 2 }]),
        /ALREADY_PROCESSED/,
        'reviewing a mid-flight dispatched permit refuses',
      );
      await assertUnchanged(202);
      const reviewed = await plainService().reviewLoadRequisition(TENANT, 202, [{ productId: 1, qty: 2 }]);
      assert.equal(reviewed.ok, true, 'reviewing the still-pending permit succeeds');

      await assert.rejects(
        () => racingService(203).deleteLoadRequisition(TENANT, 203),
        /CANNOT_DELETE_DISPATCHED/,
        'deleting a mid-flight dispatched permit refuses',
      );
      await assertUnchanged(203);
      const deleted = await plainService().deleteLoadRequisition(TENANT, 203);
      assert.equal(deleted.ok, true, 'deleting the still-pending permit succeeds');
      assert.equal(await permitRow(203), undefined, 'the pending permit is deleted');
      assert.equal((await allocationRow(203)).status, 'approved', 'allocation released after the delete');
      assert.equal((await allocationRow(203)).load_requisition_id, null, 'allocation unbound after the delete');

      await assert.rejects(
        () => plainService().cancelLoadRequisitionByDriver(TENANT, 999, 204),
        (err: any) => err.code === 'FORBIDDEN' && err.statusCode === 403,
        'another rep cannot cancel the permit',
      );
      await assert.rejects(
        () => racingService(204).cancelLoadRequisitionByDriver(TENANT, 4, 204),
        /ALREADY_DISPATCHED/,
        'driver-cancelling a mid-flight dispatched permit refuses',
      );
      await assertUnchanged(204);
      const cancelled = await plainService().cancelLoadRequisitionByDriver(TENANT, 4, 204);
      assert.equal(cancelled.ok, true, 'driver-cancelling the still-pending permit succeeds');
      assert.equal(await permitRow(204), undefined, 'the pending permit is cancelled');
      assert.equal((await allocationRow(204)).status, 'approved', 'allocation released after the cancel');
    } finally {
      await db.destroy();
    }
    console.log('  (e2) dispatched permit immutable under review/delete/cancel passed');
  }

  // (f) convertPreSalesOrderToInvoice: one sale only; a failed sale
  // reverts the claim; a 'converting' order fails closed.
  {
    const { db } = await makeDb();
    try {
      const calls: any[][] = [];
      const salesStub = {
        createSale: async (...args: any[]) => {
          calls.push(args);
          return { sale: { id: 77, docNo: 'SALE-77' } };
        },
      };
      const service = Object.create(VanPreSalesService.prototype);
      service.db = db;
      service.salesService = salesStub;
      const seedOrder = async (orderId: number, status: string) => {
        await (db as any)
          .insertInto('sales_orders')
          .values({
            id: orderId,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            order_number: `SO-${orderId}`,
            order_source: 'pre_sales_rep',
            status,
            sale_id: null,
            customer_id: null,
            customer_name: null,
            customer_phone: null,
            rep_id: 4,
            branch_id: 1,
            warehouse_location_id: 1,
            payment_terms: 'cash',
            discount_amount: 0,
            total_amount: 100,
            notes: null,
          })
          .execute();
        await (db as any)
          .insertInto('sales_order_items')
          .values({
            id: orderId,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            sales_order_id: orderId,
            product_id: 1,
            quantity: 2,
            reserved_quantity: 2,
            delivered_quantity: 0,
            unit_price: 50,
            discount: 0,
            unit_name: 'piece',
          })
          .execute();
      };
      const orderRow = async (orderId: number) =>
        (db as any).selectFrom('sales_orders').selectAll().where('id', '=', orderId).executeTakeFirst();
      const itemRow = async (orderId: number) =>
        (db as any)
          .selectFrom('sales_order_items')
          .selectAll()
          .where('sales_order_id', '=', orderId)
          .executeTakeFirst();

      await seedOrder(301, 'approved');
      const converted = await service.convertPreSalesOrderToInvoice(301, adminAuth, {});
      assert.equal(converted.ok, true, 'the conversion succeeds');
      assert.equal(converted.saleId, 77, 'the sale id is the created sale');
      assert.equal(calls.length, 1, 'createSale ran exactly once');
      const release = calls[0][3];
      assert.ok(release, 'the reservation travels with the sale as a conversionRelease');
      assert.equal(release.salesOrderId, 301, 'the release names the order');
      assert.deepEqual(release.items, [{ productId: 1, qty: 2 }], 'the release frees the reserved qty');
      assert.equal((await orderRow(301)).status, 'converted', 'the order is converted');
      assert.equal(Number((await orderRow(301)).sale_id), 77, 'the order links the sale');
      assert.equal(Number((await itemRow(301)).reserved_quantity), 0, 'the reservation is cleared');
      assert.equal(Number((await itemRow(301)).delivered_quantity), 2, 'the items are delivered');
      await assert.rejects(
        () => service.convertPreSalesOrderToInvoice(301, adminAuth, {}),
        /ORDER_ALREADY_CONVERTED/,
        'a second convert of the same order fails closed',
      );
      assert.equal(calls.length, 1, 'the second convert never reached createSale');

      // A 'converting' order (a conversion already in flight) fails closed.
      await seedOrder(303, 'converting');
      await assert.rejects(
        () => service.convertPreSalesOrderToInvoice(303, adminAuth, {}),
        /ORDER_CONVERSION_IN_PROGRESS/,
        'an in-flight conversion fails closed',
      );
      assert.equal(calls.length, 1, 'the in-flight convert never reached createSale');

      // A failed sale reverts the claim to 'approved' — and the
      // reservation was never released outside the sale transaction.
      await seedOrder(302, 'approved');
      // The convert slice is created lazily and caches the sales
      // service from the first convert: swapping the stub alone
      // leaves the old stub in place, so drop the cached slice
      // first (test harness only — production injects once).
      (service as any).s6Instance = undefined;
      service.salesService = {
        createSale: async () => {
          throw new Error('SALE_BOOM');
        },
      };
      await assert.rejects(() => service.convertPreSalesOrderToInvoice(302, adminAuth, {}), /SALE_BOOM/);
      assert.equal((await orderRow(302)).status, 'approved', 'the claim reverts to approved');
      assert.equal(Number((await itemRow(302)).reserved_quantity), 2, 'the reservation is intact');
    } finally {
      await db.destroy();
    }
    console.log('  (f) pre-sales conversion claim + conditional flip passed');
  }

  // (g) pushRepShortagesToPayroll twice: the second push reports
  // failure and inserts no second payroll adjustment.
  {
    const { db } = await makeDb();
    try {
      await seedRep(db, 4, { employee_id: 9 });
      await (db as any)
        .insertInto('hr_employees')
        .values({
          id: 9,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          display_name: 'Rep 4',
          national_id: null,
          status: 'active',
        })
        .execute();
      await (db as any)
        .insertInto('van_rep_financial_settlements')
        .values({
          id: 401,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: 4,
          trip_id: 11,
          entry_type: 'cash_shortage',
          amount: 25,
          status: 'pending',
          notes: 'shortage',
        })
        .execute();
      const service = buildVanService(db);
      const first = await service.pushRepShortagesToPayroll(TENANT, ACCOUNT, { settlementIds: [401] }, adminAuth);
      assert.equal(first.results[0].success, true, 'the first push succeeds');
      assert.equal(first.processedCount, 1, 'one item processed');
      const itemRow = await (db as any)
        .selectFrom('van_rep_financial_settlements')
        .selectAll()
        .where('id', '=', 401)
        .executeTakeFirst();
      assert.equal(itemRow.status, 'pushed_to_payroll', 'the item is pushed');
      const adjustments = () => (db as any).selectFrom('hr_employee_adjustments').selectAll().execute();
      assert.equal((await adjustments()).length, 1, 'exactly one payroll adjustment');
      assert.equal(Number((await adjustments())[0].amount), 25, 'the adjustment is the shortage amount');
      const second = await service.pushRepShortagesToPayroll(TENANT, ACCOUNT, { settlementIds: [401] }, adminAuth);
      assert.equal(second.results[0].success, false, 'the second push reports failure');
      assert.equal(second.processedCount, 0, 'nothing processed the second time');
      assert.equal((await adjustments()).length, 1, 'still exactly one payroll adjustment');
    } finally {
      await db.destroy();
    }
    console.log('  (g) double payroll push inserts no second deduction passed');
  }

  // Source pins: the invariant name is present in every touched
  // service, the index name is referenced by the open guard, and the
  // sale facade forwards the conversion release. (The
  // ARCHITECTURE_INVARIANTS.md entry itself is owned by the
  // coordinator and is not pinned here.)
  {
    const here = __dirname;
    const vanSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-trip-lifecycle/trip-open-load.service.ts'),
      'utf8',
    );
    assert.ok(vanSource.includes('INV-VAN-TRIP-LOCKED-STATE-RECHECK'), 'van-sales names the invariant');
    assert.ok(vanSource.includes('uq_van_trips_one_open_per_rep'), 'the open guard names the unique index');
    const reqSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-requisitions.service.ts'),
      'utf8',
    );
    assert.ok(reqSource.includes('INV-VAN-TRIP-LOCKED-STATE-RECHECK'), 'requisitions names the invariant');
    assert.ok(
      reqSource.includes('INV-VAN-DISPATCHED-PERMIT-IMMUTABLE'),
      'requisitions names the dispatched-permit invariant',
    );
    const preSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-pre-sales/convert-pre-sales-order.ts'),
      'utf8',
    );
    assert.ok(preSource.includes('INV-VAN-TRIP-LOCKED-STATE-RECHECK'), 'pre-sales names the invariant');
    assert.ok(preSource.includes('conversionRelease'), 'pre-sales hands the release to createSale');
    const facadeSource = readFileSync(resolve(here, '../../src/modules/sales/sales.service.ts'), 'utf8');
    assert.ok(facadeSource.includes('conversionRelease'), 'the sale facade forwards the conversion release');
    const migrationSource = readFileSync(
      resolve(here, '../../src/database/migrations/2040000000314_van_open_trip_unique_index.ts'),
      'utf8',
    );
    assert.ok(migrationSource.includes('uq_van_trips_one_open_per_rep'), 'migration 0314 creates the index');
    console.log('  source pins passed');
  }

  console.log('Van trip locked-state recheck tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
