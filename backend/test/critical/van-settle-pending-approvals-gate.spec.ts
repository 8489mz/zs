/*
 * Van settlement pending-approvals gate
 * (INV-VAN-SETTLE-PENDING-APPROVALS-GATE, 2026-12-23).
 *
 * THE DEFECT: submitTripSettlement and settleTrip never looked at
 * van_field_returns / van_damaged_swaps rows still waiting for a
 * supervisor decision (status='pending_approval'). A trip could be
 * counted, unloaded, and journaled closed while a return was still
 * pending; approving it afterwards moved stock and refund legs into
 * a settled trip whose count and journal were already final.
 *
 * THE RULE: both submit and settle refuse inside their transaction,
 * after the trip row lock and status check and before any stock or
 * money moves, with 409 TRIP_HAS_PENDING_APPROVALS naming both
 * counts. The supervisor approves or rejects first. Pending rows on
 * another trip or another tenant do not block. Approving a return
 * on an already-settled trip still works (that path is unchanged).
 *
 * WHAT IS DRIVEN: the real VanSalesService submit/settle/approve/
 * reject paths + real AccountingPostingService on PGlite, harness
 * shape from van-settle-count-overage.spec.ts. Timeline: van holds
 * 6 units (opening 1140 Dr 60), a credit sale of 2 posts (van 4,
 * 1140 = 40), a 1-unit return pends, then a damaged swap pends;
 * after approval + rejection the trip submits and settles with an
 * unload (warehouse 5, van 0, 1140 = 50 = 5 units x cost 10), and a
 * second return approved after settlement still lands (van 1,
 * 1140 = 60 = 6 units total).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';
const SHIFT_OPENED_AT = '2026-01-01T00:00:00.000Z';

const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['deliveryReps', 'accounting'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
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
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT now());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, driver_cash_settled boolean DEFAULT false, settled_at timestamptz, settled_by bigint);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigint PRIMARY KEY, tenant_id text, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, business_day date, submitted_per_day_cash jsonb, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, updated_at timestamptz);
    CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_rep_financial_settlements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric DEFAULT 0, status text, notes text, settled_at timestamptz, settled_by bigint, settlement_method text, receipt_voucher_no text, business_day date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric DEFAULT 0, items_json jsonb, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, damaged_product_id bigint, damaged_qty numeric, damage_reason text, replacement_product_id bigint, replacement_qty numeric, price_difference numeric DEFAULT 0, status text, notes text, rejected_reason text, approved_by_user_id bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
    CREATE TABLE price_lists (id bigserial PRIMARY KEY, tenant_id text, name text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, account_id text, code text, currency text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, price_list_id bigint, product_id bigint, category_id bigint, min_quantity numeric DEFAULT 0, fixed_price numeric, discount_percent numeric, account_id text, product_name text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE settlement_allocations (id bigserial PRIMARY KEY, tenant_id text, settlement_id bigint, sale_id bigint, customer_payment_id bigint, amount numeric DEFAULT 0, business_day date, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, expected_cash numeric, created_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, request_key text, created_at timestamptz DEFAULT NOW());
    CREATE UNIQUE INDEX idx_treasury_txns_drawer_request_key_uniq ON treasury_transactions (tenant_id, request_key) WHERE request_key IS NOT NULL AND reference_type = 'cashier_shift';
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigint PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric DEFAULT 0, payment_channel text, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, van_trip_id bigint, rep_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
    -- Schema completion (2026-12-23): every column database.types
    -- declares for the tables above, plus columns neighbouring
    -- settle/return specs carry, so driven production paths never
    -- hit a missing-column error one column per CI round.
    ALTER TABLE accounting_accounts ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS description_ar text DEFAULT '', ADD COLUMN IF NOT EXISTS is_cash_bank boolean DEFAULT false, ADD COLUMN IF NOT EXISTS is_monetary boolean DEFAULT false, ADD COLUMN IF NOT EXISTS is_system boolean DEFAULT false, ADD COLUMN IF NOT EXISTS normal_balance text DEFAULT 'debit', ADD COLUMN IF NOT EXISTS overdraft_limit numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS parent_id numeric, ADD COLUMN IF NOT EXISTS revaluation_currency text, ADD COLUMN IF NOT EXISTS sort_order numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE accounting_fiscal_periods ADD COLUMN IF NOT EXISTS closed_at timestamptz, ADD COLUMN IF NOT EXISTS closed_by numeric, ADD COLUMN IF NOT EXISTS closing_notes text, ADD COLUMN IF NOT EXISTS code text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS fiscal_year_id numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS previous_lock_date_all timestamptz, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE accounting_fiscal_years ADD COLUMN IF NOT EXISTS closed_at timestamptz, ADD COLUMN IF NOT EXISTS closed_by numeric, ADD COLUMN IF NOT EXISTS closing_notes text, ADD COLUMN IF NOT EXISTS code text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS end_date timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS name text DEFAULT '', ADD COLUMN IF NOT EXISTS net_profit_loss numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS retained_earnings_account_id numeric, ADD COLUMN IF NOT EXISTS start_date timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS total_expense numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS total_revenue numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE accounting_posting_failures ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS attempts numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS error_message text DEFAULT '', ADD COLUMN IF NOT EXISTS first_failed_at timestamptz DEFAULT NOW();
    ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS clearing_account_id numeric, ADD COLUMN IF NOT EXISTS enforce_treasury_overdraft_guard boolean DEFAULT false, ADD COLUMN IF NOT EXISTS purchase_account_id numeric, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS idempotency_key text;
    ALTER TABLE branches ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS code text DEFAULT '';
    ALTER TABLE cashier_shifts ADD COLUMN IF NOT EXISTS close_note text, ADD COLUMN IF NOT EXISTS close_safe_sweep_account_id numeric, ADD COLUMN IF NOT EXISTS close_safe_sweep_amount numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS close_safe_sweep_journal_entry_id numeric, ADD COLUMN IF NOT EXISTS closed_by numeric, ADD COLUMN IF NOT EXISTS counted_cash numeric, ADD COLUMN IF NOT EXISTS opening_note text, ADD COLUMN IF NOT EXISTS terminal_code text, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS variance numeric, ADD COLUMN IF NOT EXISTS variance_approved_at timestamptz, ADD COLUMN IF NOT EXISTS variance_approved_by numeric, ADD COLUMN IF NOT EXISTS variance_charged_to_user_id numeric, ADD COLUMN IF NOT EXISTS variance_journal_entry_id numeric, ADD COLUMN IF NOT EXISTS variance_resolution text;
    ALTER TABLE cost_centers ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS budget_amount numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS description text, ADD COLUMN IF NOT EXISTS dimension text DEFAULT '', ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true, ADD COLUMN IF NOT EXISTS parent_id numeric, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE currency_exchange_rates ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS currency_name text DEFAULT '', ADD COLUMN IF NOT EXISTS symbol text DEFAULT '', ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE customer_ledger ADD COLUMN IF NOT EXISTS branch_id numeric, ADD COLUMN IF NOT EXISTS gps_lat numeric, ADD COLUMN IF NOT EXISTS gps_lng numeric, ADD COLUMN IF NOT EXISTS location_id numeric, ADD COLUMN IF NOT EXISTS return_document_id numeric;
    ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS gps_lat numeric, ADD COLUMN IF NOT EXISTS gps_lng numeric, ADD COLUMN IF NOT EXISTS received_at timestamptz;
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS company_name text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS credit_blocked_at text, ADD COLUMN IF NOT EXISTS credit_blocked_by numeric, ADD COLUMN IF NOT EXISTS credit_unlimited boolean DEFAULT false, ADD COLUMN IF NOT EXISTS portal_pin_hash text, ADD COLUMN IF NOT EXISTS portal_pin_salt text, ADD COLUMN IF NOT EXISTS portal_token text, ADD COLUMN IF NOT EXISTS price_list_id numeric, ADD COLUMN IF NOT EXISTS tax_number text DEFAULT '';
    ALTER TABLE delivery_representatives ADD COLUMN IF NOT EXISTS address text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS employee_id numeric, ADD COLUMN IF NOT EXISTS full_name text, ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true, ADD COLUMN IF NOT EXISTS max_cash_custody_limit numeric, ADD COLUMN IF NOT EXISTS national_id text, ADD COLUMN IF NOT EXISTS pin_hash text, ADD COLUMN IF NOT EXISTS pin_salt text;
    ALTER TABLE expenses ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS cash_source text, ADD COLUMN IF NOT EXISTS cost_center_id numeric;
    ALTER TABLE fleet_vehicles ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS branch_id numeric, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS fuel_type text, ADD COLUMN IF NOT EXISTS license_expires_at text, ADD COLUMN IF NOT EXISTS model_name text, ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS plate_number text DEFAULT '', ADD COLUMN IF NOT EXISTS status text DEFAULT '', ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS vehicle_type text DEFAULT '', ADD COLUMN IF NOT EXISTS vin_chassis text;
    ALTER TABLE import_inventory_lots ADD COLUMN IF NOT EXISTS initial_quantity text DEFAULT '', ADD COLUMN IF NOT EXISTS project_id text, ADD COLUMN IF NOT EXISTS shipment_id text DEFAULT '', ADD COLUMN IF NOT EXISTS shipment_item_id text, ADD COLUMN IF NOT EXISTS unit_landed_cost_egp text DEFAULT '';
    ALTER TABLE import_sale_allocations ADD COLUMN IF NOT EXISTS gross_margin_egp text DEFAULT '', ADD COLUMN IF NOT EXISTS project_id text, ADD COLUMN IF NOT EXISTS shipment_id text, ADD COLUMN IF NOT EXISTS unit_cost_egp text DEFAULT '', ADD COLUMN IF NOT EXISTS unit_sale_price_egp text DEFAULT '';
    ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW();
    ALTER TABLE journal_entry_lines ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS reconciled_at timestamptz;
    ALTER TABLE manufacturing_bom_lines ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS expected_cost numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS quantity numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS unit_multiplier numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS unit_name text DEFAULT '', ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS waste_percentage numeric DEFAULT 0;
    ALTER TABLE manufacturing_boms ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS expected_cost numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS overhead_cost numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS quantity numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE operation_executions ADD COLUMN IF NOT EXISTS completed_at timestamptz, ADD COLUMN IF NOT EXISTS created_by_user_id numeric, ADD COLUMN IF NOT EXISTS error_code text, ADD COLUMN IF NOT EXISTS request_hash text DEFAULT '';
    ALTER TABLE payment_allocations ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS allocated_amount numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS allocation_date timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS created_by numeric, ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS partner_id numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS payment_id numeric;
    ALTER TABLE pharmacy_drugs ADD COLUMN IF NOT EXISTS active_ingredient text DEFAULT '', ADD COLUMN IF NOT EXISTS active_ingredient_ar text, ADD COLUMN IF NOT EXISTS barcode text, ADD COLUMN IF NOT EXISTS box_price numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS controlled_level text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS dosage_form text DEFAULT '', ADD COLUMN IF NOT EXISTS drug_class text, ADD COLUMN IF NOT EXISTS indications text, ADD COLUMN IF NOT EXISTS manufacturer text, ADD COLUMN IF NOT EXISTS pregnancy_safety text, ADD COLUMN IF NOT EXISTS prescription_required boolean DEFAULT false, ADD COLUMN IF NOT EXISTS side_effects text, ADD COLUMN IF NOT EXISTS storage_condition text, ADD COLUMN IF NOT EXISTS strength text, ADD COLUMN IF NOT EXISTS strip_price numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS trade_name text DEFAULT '', ADD COLUMN IF NOT EXISTS trade_name_ar text, ADD COLUMN IF NOT EXISTS unit_name text DEFAULT '', ADD COLUMN IF NOT EXISTS units_per_box numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE pos_modifier_options ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS cost_price numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS display_order numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS group_id numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true, ADD COLUMN IF NOT EXISTS is_default boolean DEFAULT false, ADD COLUMN IF NOT EXISTS name text DEFAULT '', ADD COLUMN IF NOT EXISTS name_en text, ADD COLUMN IF NOT EXISTS portion_allowed text DEFAULT '', ADD COLUMN IF NOT EXISTS preparation_time_minutes numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS price numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS unit_name text;
    ALTER TABLE price_lists ADD COLUMN IF NOT EXISTS created_by numeric, ADD COLUMN IF NOT EXISTS updated_by numeric;
    ALTER TABLE product_location_stock ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW();
    ALTER TABLE product_offers ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE product_serials ADD COLUMN IF NOT EXISTS branch_id numeric, ADD COLUMN IF NOT EXISTS cost_price numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS location_id numeric, ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS purchase_id numeric, ADD COLUMN IF NOT EXISTS purchase_item_id numeric, ADD COLUMN IF NOT EXISTS warranty_end_date text;
    ALTER TABLE product_units ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS barcode text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS is_purchase_unit_default boolean DEFAULT false, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE products ADD COLUMN IF NOT EXISTS allergens jsonb, ADD COLUMN IF NOT EXISTS bin_location text, ADD COLUMN IF NOT EXISTS calories numeric, ADD COLUMN IF NOT EXISTS catalog_updated_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS category_id numeric, ADD COLUMN IF NOT EXISTS color text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS half_wholesale_price numeric, ADD COLUMN IF NOT EXISTS is_gluten_free boolean DEFAULT false, ADD COLUMN IF NOT EXISTS is_high_risk_shrinkage boolean DEFAULT false, ADD COLUMN IF NOT EXISTS is_spicy boolean DEFAULT false, ADD COLUMN IF NOT EXISTS is_vegetarian boolean DEFAULT false, ADD COLUMN IF NOT EXISTS item_kind text DEFAULT '', ADD COLUMN IF NOT EXISTS kitchen_station text, ADD COLUMN IF NOT EXISTS metadata jsonb, ADD COLUMN IF NOT EXISTS min_stock_qty numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS notes text DEFAULT '', ADD COLUMN IF NOT EXISTS primary_bin_id numeric, ADD COLUMN IF NOT EXISTS size text, ADD COLUMN IF NOT EXISTS sku text, ADD COLUMN IF NOT EXISTS supplier_id numeric, ADD COLUMN IF NOT EXISTS tax_code text, ADD COLUMN IF NOT EXISTS tax_code_type text;
    ALTER TABLE return_documents ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS courier_relief numeric, ADD COLUMN IF NOT EXISTS eta_status text DEFAULT '', ADD COLUMN IF NOT EXISTS eta_submission_id text, ADD COLUMN IF NOT EXISTS eta_uuid text, ADD COLUMN IF NOT EXISTS exchange_courier_relief numeric, ADD COLUMN IF NOT EXISTS exchange_sale_id numeric, ADD COLUMN IF NOT EXISTS exchange_tip_relief numeric, ADD COLUMN IF NOT EXISTS forfeited_header_discount numeric, ADD COLUMN IF NOT EXISTS goodwill_amount numeric, ADD COLUMN IF NOT EXISTS goodwill_reason text, ADD COLUMN IF NOT EXISTS header_discount_mode text, ADD COLUMN IF NOT EXISTS note text DEFAULT '', ADD COLUMN IF NOT EXISTS tip_relief numeric;
    ALTER TABLE return_items ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS line_total numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS product_name text DEFAULT '', ADD COLUMN IF NOT EXISTS purchase_item_id numeric, ADD COLUMN IF NOT EXISTS unit_total numeric DEFAULT 0;
    ALTER TABLE sale_inventory_batch_allocations ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW();
    ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS line_discount numeric;
    ALTER TABLE sale_payments ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW();
    ALTER TABLE sale_pharmacy_batch_allocations ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW();
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS aggregator_channel text, ADD COLUMN IF NOT EXISTS aggregator_order_id text, ADD COLUMN IF NOT EXISTS delivered_at timestamptz, ADD COLUMN IF NOT EXISTS delivery_notes text, ADD COLUMN IF NOT EXISTS delivery_photo_url text, ADD COLUMN IF NOT EXISTS delivery_signature text, ADD COLUMN IF NOT EXISTS dispatched_at timestamptz, ADD COLUMN IF NOT EXISTS eta_claim_owner_token text, ADD COLUMN IF NOT EXISTS eta_claimed_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS eta_status text DEFAULT '', ADD COLUMN IF NOT EXISTS eta_submission_id text, ADD COLUMN IF NOT EXISTS eta_uuid text, ADD COLUMN IF NOT EXISTS gps_missing_reason text, ADD COLUMN IF NOT EXISTS guest_check_printed_at text, ADD COLUMN IF NOT EXISTS last_reprinted_at timestamptz, ADD COLUMN IF NOT EXISTS last_reprinted_by numeric, ADD COLUMN IF NOT EXISTS pos_terminal_code text, ADD COLUMN IF NOT EXISTS received_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS reprint_count numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS system_cash_discount_amount numeric, ADD COLUMN IF NOT EXISTS zatca_cleared_xml text, ADD COLUMN IF NOT EXISTS zatca_egs_id numeric, ADD COLUMN IF NOT EXISTS zatca_hash text, ADD COLUMN IF NOT EXISTS zatca_icv numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS zatca_invoice_type text, ADD COLUMN IF NOT EXISTS zatca_prev_hash text, ADD COLUMN IF NOT EXISTS zatca_qr text, ADD COLUMN IF NOT EXISTS zatca_response_json jsonb, ADD COLUMN IF NOT EXISTS zatca_submitted_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS zatca_ubl_xml text, ADD COLUMN IF NOT EXISTS zatca_uuid text;
    ALTER TABLE services ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS name text DEFAULT '', ADD COLUMN IF NOT EXISTS notes text DEFAULT '', ADD COLUMN IF NOT EXISTS revision numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS account_id text DEFAULT '';
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS approved_by numeric, ADD COLUMN IF NOT EXISTS batch_tracking jsonb, ADD COLUMN IF NOT EXISTS import_receipt_id numeric, ADD COLUMN IF NOT EXISTS serial_tracking jsonb;
    ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS amount_foreign numeric, ADD COLUMN IF NOT EXISTS applied_amount numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS bank_swift_code text, ADD COLUMN IF NOT EXISTS cash_source text, ADD COLUMN IF NOT EXISTS currency text DEFAULT '', ADD COLUMN IF NOT EXISTS doc_no text, ADD COLUMN IF NOT EXISTS evidence_cad_proof text, ADD COLUMN IF NOT EXISTS evidence_carrier_name text, ADD COLUMN IF NOT EXISTS evidence_handover_receipt text, ADD COLUMN IF NOT EXISTS evidence_lc_documents text, ADD COLUMN IF NOT EXISTS evidence_lc_expiry text, ADD COLUMN IF NOT EXISTS evidence_lc_issuing_bank text, ADD COLUMN IF NOT EXISTS evidence_lc_number text, ADD COLUMN IF NOT EXISTS evidence_payment_due_date text, ADD COLUMN IF NOT EXISTS evidence_payment_terms text, ADD COLUMN IF NOT EXISTS evidence_travel_date text, ADD COLUMN IF NOT EXISTS exchange_rate numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS forex_variance_egp numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS form4_date text, ADD COLUMN IF NOT EXISTS form4_number text, ADD COLUMN IF NOT EXISTS idempotency_key text, ADD COLUMN IF NOT EXISTS instapay_address text, ADD COLUMN IF NOT EXISTS is_advance boolean DEFAULT false, ADD COLUMN IF NOT EXISTS note text DEFAULT '', ADD COLUMN IF NOT EXISTS payment_method text, ADD COLUMN IF NOT EXISTS payment_reference text, ADD COLUMN IF NOT EXISTS proforma_invoice_id text, ADD COLUMN IF NOT EXISTS supplier_id numeric DEFAULT 0;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS activated_at timestamptz, ADD COLUMN IF NOT EXISTS activity_type text, ADD COLUMN IF NOT EXISTS business_name text DEFAULT '', ADD COLUMN IF NOT EXISTS country_code text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS custom_domain text, ADD COLUMN IF NOT EXISTS owner_email text, ADD COLUMN IF NOT EXISTS owner_name text DEFAULT '', ADD COLUMN IF NOT EXISTS owner_phone text DEFAULT '', ADD COLUMN IF NOT EXISTS plan_id text, ADD COLUMN IF NOT EXISTS slug text DEFAULT '', ADD COLUMN IF NOT EXISTS status text DEFAULT 'active', ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS trial_starts_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
    ALTER TABLE treasury_transactions ADD COLUMN IF NOT EXISTS chart_account_id numeric;
    ALTER TABLE user_branches ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS id numeric DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_id text DEFAULT '', ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS display_name text DEFAULT '', ADD COLUMN IF NOT EXISTS failed_login_count numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS last_login_at timestamptz, ADD COLUMN IF NOT EXISTS locked_until timestamptz, ADD COLUMN IF NOT EXISTS must_change_password boolean DEFAULT false, ADD COLUMN IF NOT EXISTS permissions_json text DEFAULT '', ADD COLUMN IF NOT EXISTS phone text, ADD COLUMN IF NOT EXISTS pin text, ADD COLUMN IF NOT EXISTS pin_hash text;
    ALTER TABLE van_field_returns ADD COLUMN IF NOT EXISTS client_tx_id text, ADD COLUMN IF NOT EXISTS received_at timestamptz;
    ALTER TABLE van_field_visits ADD COLUMN IF NOT EXISTS negative_reason text, ADD COLUMN IF NOT EXISTS postponed_to_date text;
    ALTER TABLE van_rep_financial_settlements ADD COLUMN IF NOT EXISTS payroll_run_id numeric;
    ALTER TABLE van_sales_trips ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT NOW(), ADD COLUMN IF NOT EXISTS shift_name text;
    ALTER TABLE van_trip_expenses ADD COLUMN IF NOT EXISTS created_by_user_id numeric, ADD COLUMN IF NOT EXISTS expense_type text DEFAULT '', ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS receipt_photo_url text, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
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
  await anyDb
    .insertInto('users')
    .values({ id: 3, tenant_id: TENANT, username: 'cashier-b', role: 'cashier', is_active: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 4, tenant_id: TENANT, username: 'rep-user', role: 'driver', is_active: true })
    .execute();
  const accounts: Array<[number, string]> = [
    [1110, '1110'],
    [1120, '1120'],
    [1130, '1130'],
    [1140, '1140'],
    [1160, '1160'],
    [2120, '2120'],
    [4100, '4100'],
    [4300, '4300'],
    [5100, '5100'],
    [6400, '6400'],
    [7100, '7100'],
    [7200, '7200'],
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
      name: 'Van',
      location_type: 'van',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: 4, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep One', phone: null, van_location_id: 10 })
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
      created_at: SHIFT_OPENED_AT,
    })
    .execute();
  // Products: 1 = overage case (cost 10), 2 = refusal case B (cost 5),
  // 3 = shortage case (cost 5), 4 = clean case (cost 5), 5 = KWD case (cost 10.125),
  // 6 = implausible-refusal case (cost 10), 7 = boundary case (cost 10),
  // 8 = ceiling+1 case (cost 10), 9 = no-system-row case (cost 10).
  const products: Array<[number, string, number]> = [
    [1, 'Item A', 10],
    [2, 'Item B', 5],
    [3, 'Item C', 5],
    [4, 'Item D', 5],
    [5, 'Item E', 10.125],
    [6, 'Item F', 10],
    [7, 'Item G', 10],
    [8, 'Item H', 10],
    [9, 'Item I', 10],
  ];
  for (const [id, name, cost] of products) {
    await anyDb
      .insertInto('products')
      .values({
        id,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name,
        name_en: name,
        barcode: String(id),
        cost_price: cost,
        retail_price: cost * 1.5,
        stock_qty: 0,
        reserved_qty: 0,
        is_active: true,
        default_location_id: 1,
      })
      .execute();
  }
}

async function seedTrip(
  db: Kysely<Database>,
  tripId: number,
  openedAt: string | null = '2026-01-01T00:00:00.000Z',
): Promise<void> {
  await (db as any)
    .insertInto('van_sales_trips')
    .values({
      id: tripId,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: 4,
      vehicle_id: null,
      start_odometer: 100,
      end_odometer: null,
      van_location_id: 10,
      source_warehouse_id: 1,
      status: 'open',
      settlement_status: 'open',
      sales_amount: 0,
      cash_collected: 0,
      credit_sales: 0,
      returns_amount: 0,
      cash_refunds: 0,
      opened_at: openedAt,
    })
    .execute();
}

/**
 * Seed the van stock movements the ceiling is read from. Rows are
 * created at the DB clock (NOW()), inside the trip's opened_at
 * window, exactly like production loads and field sales: an
 * open-load 'van_load_in' carries reference_id 0 (the trip does
 * not exist yet when it is written), a field-sale 'van_sale' and a
 * supplementary load carry the trip id.
 */
async function seedMovements(
  db: Kysely<Database>,
  tripId: number,
  rows: Array<{ productId: number; type: 'van_load_in' | 'van_sale'; qty: number; tripRef?: boolean }>,
): Promise<void> {
  for (const row of rows) {
    await (db as any)
      .insertInto('stock_movements')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: row.productId,
        movement_type: row.type,
        qty: row.qty,
        before_qty: row.qty > 0 ? 0 : -row.qty,
        after_qty: row.qty > 0 ? row.qty : 0,
        reason: row.type,
        note: `ceiling harness trip #${tripId}`,
        reference_type: 'van_sales_trip',
        reference_id: row.tripRef ? tripId : 0,
        created_by: null,
        branch_id: 1,
        location_id: 10,
        unit_cost: 10,
        total_cost: Math.abs(row.qty) * 10,
      })
      .execute();
  }
}

/** Replace the whole van stock with exactly these rows (system qtys). */
async function setVanStock(db: Kysely<Database>, rows: Array<{ productId: number; qty: number }>): Promise<void> {
  const anyDb = db as any;
  await anyDb.deleteFrom('product_location_stock').execute();
  for (const row of rows) {
    await anyDb
      .insertInto('product_location_stock')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: row.productId,
        branch_id: 1,
        location_id: 10,
        qty: row.qty,
        reserved_qty: 0,
      })
      .execute();
    await anyDb.updateTable('products').set({ stock_qty: row.qty }).where('id', '=', row.productId).execute();
  }
}

function buildServices(db: Kysely<Database>): { van: VanSalesService; posting: AccountingPostingService } {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const van = new VanSalesService(db, {} as never, {} as never, posting);
  return { van, posting };
}

async function journalEntries(db: Kysely<Database>, tripId: number): Promise<Array<Record<string, any>>> {
  return (db as any)
    .selectFrom('journal_entries')
    .selectAll()
    .where('source_type', '=', 'van_trip_settlement')
    .where('source_id', '=', tripId)
    .execute();
}

async function journalLeg(
  db: Kysely<Database>,
  entryId: number,
  accountId: number,
  side: 'debit' | 'credit',
): Promise<number> {
  const rows = await (db as any)
    .selectFrom('journal_entry_lines')
    .select([side])
    .where('journal_entry_id', '=', entryId)
    .where('account_id', '=', accountId)
    .execute();
  return rows.reduce((sum: number, row: any) => sum + Number(row[side] || 0), 0);
}

async function journalTotals(
  db: Kysely<Database>,
  entryId: number,
  digits: number,
): Promise<{ debit: number; credit: number }> {
  const rows = await (db as any)
    .selectFrom('journal_entry_lines')
    .select(['debit', 'credit'])
    .where('journal_entry_id', '=', entryId)
    .execute();
  const summed = rows.reduce(
    (acc: { debit: number; credit: number }, row: any) => ({
      debit: acc.debit + Number(row.debit || 0),
      credit: acc.credit + Number(row.credit || 0),
    }),
    { debit: 0, credit: 0 },
  );
  return { debit: Number(summed.debit.toFixed(digits)), credit: Number(summed.credit.toFixed(digits)) };
}

async function tripStatus(db: Kysely<Database>, tripId: number): Promise<string> {
  const row = await (db as any)
    .selectFrom('van_sales_trips')
    .select(['status'])
    .where('id', '=', tripId)
    .executeTakeFirst();
  return String(row?.status || '');
}

async function vanQty(db: Kysely<Database>, productId: number): Promise<number> {
  const row = await (db as any)
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('product_id', '=', productId)
    .where('location_id', '=', 10)
    .executeTakeFirst();
  return Number(row?.qty ?? 0);
}

async function ledgerRows(db: Kysely<Database>, tripId: number): Promise<Array<Record<string, any>>> {
  return (db as any).selectFrom('van_rep_financial_settlements').selectAll().where('trip_id', '=', tripId).execute();
}

async function movementRows(db: Kysely<Database>, tripId: number, type: string): Promise<Array<Record<string, any>>> {
  return (db as any)
    .selectFrom('stock_movements')
    .selectAll()
    .where('reference_type', '=', 'van_sales_trip')
    .where('reference_id', '=', tripId)
    .where('movement_type', '=', type)
    .execute();
}

async function qtyAt(db: Kysely<Database>, locationId: number): Promise<number> {
  const rows = await (db as any)
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('tenant_id', '=', TENANT)
    .where('product_id', '=', 1)
    .where('location_id', '=', locationId)
    .execute();
  return rows.reduce((sum: number, row: any) => sum + Number(row.qty || 0), 0);
}

async function inventory1140Net(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any)
    .selectFrom('journal_entry_lines')
    .select(['debit', 'credit'])
    .where('tenant_id', '=', TENANT)
    .where('account_id', '=', 1140)
    .execute();
  return rows.reduce((sum: number, row: any) => sum + Number(row.debit || 0) - Number(row.credit || 0), 0);
}

async function journalCount(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any).selectFrom('journal_entries').select(['id']).where('tenant_id', '=', TENANT).execute();
  return rows.length;
}

async function tripRow(db: Kysely<Database>, tripId: number): Promise<any> {
  return (db as any).selectFrom('van_sales_trips').selectAll().where('id', '=', tripId).executeTakeFirst();
}

async function expectPendingGate(fn: () => Promise<unknown>, counts: string): Promise<void> {
  await assert.rejects(fn, (err: any) => {
    assert.equal(err.code, 'TRIP_HAS_PENDING_APPROVALS');
    assert.equal(err.statusCode, 409);
    assert.ok(String(err.message).includes(counts), `message names both counts: ${err.message}`);
    return true;
  });
}

async function main(): Promise<void> {
  const { db } = await makeDb();
  try {
    await seedFoundation(db);
    const { van, posting } = buildServices(db);
    const anyDb = db as any;
    await anyDb
      .insertInto('stock_locations')
      .values({
        id: 1,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Warehouse',
        location_type: 'branch_stock',
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('customers')
      .values({ id: 5, tenant_id: TENANT, account_id: ACCOUNT, name: 'Shop', balance: 100, is_active: true })
      .execute();
    await seedTrip(db, 11);
    await seedTrip(db, 12);
    // Van holds 4 after the credit sale below; opening stock value
    // 6 units x cost 10 sits in 1140 before the sale journal.
    await setVanStock(db, [{ productId: 1, qty: 4 }]);
    await seedMovements(db, 11, [
      { productId: 1, type: 'van_load_in', qty: 6 },
      { productId: 1, type: 'van_sale', qty: -2, tripRef: true },
    ]);
    const opening = await anyDb
      .insertInto('journal_entries')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        entry_no: 'OPEN-1',
        entry_date: new Date(),
        description: 'opening van stock',
        source_type: 'opening',
        source_id: 11,
        status: 'posted',
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await anyDb
      .insertInto('journal_entry_lines')
      .values([
        { tenant_id: TENANT, journal_entry_id: opening.id, account_id: 1140, debit: 60, credit: 0 },
        { tenant_id: TENANT, journal_entry_id: opening.id, account_id: 4100, debit: 0, credit: 60 },
      ])
      .execute();
    await anyDb
      .insertInto('sales')
      .values({
        id: 1,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'S-1',
        customer_id: 5,
        subtotal: 100,
        discount: 0,
        tax_amount: 0,
        total: 100,
        paid_amount: 0,
        payment_type: 'credit',
        status: 'posted',
        branch_id: 1,
        location_id: 10,
        created_by: 1,
        sale_origin: 'van',
        van_trip_id: 11,
        delivery_rep_id: 4,
      })
      .execute();
    await anyDb
      .insertInto('sale_items')
      .values({
        id: 10,
        sale_id: 1,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 1,
        product_name: 'Item A',
        qty: 2,
        unit_price: 50,
        line_total: 100,
        cost_price: 10,
        unit_multiplier: 1,
      })
      .execute();
    await db.transaction().execute(async (trx) => {
      await posting.postSale(trx as any, 1, adminAuth);
    });
    assert.equal(await inventory1140Net(db), 40, '1140 agrees with the 4 units left in the van');

    const seedReturn = async (id: number, tripId: number, saleId = 1) => {
      await anyDb
        .insertInto('van_field_returns')
        .values({
          id,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: `FR-${id}`,
          trip_id: tripId,
          rep_id: 4,
          customer_id: 5,
          sale_id: saleId,
          status: 'pending_approval',
          refund_method: 'credit',
          total_amount: 50,
          items_json: JSON.stringify([{ productId: 1, qty: 1, unitPrice: 50, saleItemId: 10 }]),
        })
        .execute();
    };
    await seedReturn(1, 11);

    const submit = () =>
      van.submitTripSettlement(4, TENANT, ACCOUNT, {
        tripId: 11,
        countedCash: 0,
        unloadRemainingToWarehouse: true,
        endOdometer: 120,
      });
    const settle = () =>
      van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 11,
          countedCash: 0,
          unloadRemainingToWarehouse: true,
          endOdometer: 120,
          countedStock: [{ productId: 1, countedQty: 5 }],
        },
        adminAuth,
      );

    // Pending return: submit and settle both refuse, nothing moves.
    const journalsBefore = await journalCount(db);
    await expectPendingGate(submit, '1 مرتجع ميداني و0 استبدال تالف');
    await expectPendingGate(settle, '1 مرتجع ميداني و0 استبدال تالف');
    assert.equal((await tripRow(db, 11)).status, 'open');
    assert.equal((await tripRow(db, 11)).settlement_status, 'open', 'refused submit does not flip the trip');
    assert.equal(await qtyAt(db, 10), 4, 'van stock untouched');
    assert.equal(await qtyAt(db, 1), 0, 'nothing unloaded');
    assert.equal(await journalCount(db), journalsBefore, 'no journal on refusal');
    console.log('  pending return blocks submit and settle passed');

    // Approve the return: the unit lands in the van, 1140 follows.
    const approved = await van.approveFieldReturn(TENANT, ACCOUNT, 1, 1);
    assert.equal(approved.status, 'approved');
    assert.equal(await qtyAt(db, 10), 5, 'returned unit is in the van once');
    assert.equal(await inventory1140Net(db), 50, '1140 agrees with 5 units at cost 10');

    // Pending damaged swap: submit and settle refuse again.
    await anyDb
      .insertInto('van_damaged_swaps')
      .values({
        id: 1,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        trip_id: 11,
        rep_id: 4,
        customer_id: 5,
        sale_id: 1,
        damaged_product_id: 1,
        damaged_qty: 1,
        replacement_product_id: 1,
        replacement_qty: 1,
        status: 'pending_approval',
      })
      .execute();
    await expectPendingGate(submit, '0 مرتجع ميداني و1 استبدال تالف');
    await expectPendingGate(settle, '0 مرتجع ميداني و1 استبدال تالف');
    assert.equal((await tripRow(db, 11)).status, 'open');
    assert.equal(await qtyAt(db, 10), 5, 'van stock untouched by the swap refusal');
    console.log('  pending swap blocks submit and settle passed');

    // Reject the swap; pending rows on another trip / another tenant
    // must not block this trip.
    const rejected = await van.rejectDamagedSwap(TENANT, 1, 'غير مستحق', 1);
    assert.equal(rejected.status, 'rejected');
    // Another sale id: a pending return against sale 1 would count
    // toward its already-returned quantity at the late approval
    // below (sold 2, approved 1 + pending 1 = nothing returnable).
    await seedReturn(99, 12, 999);
    await anyDb
      .insertInto('van_damaged_swaps')
      .values({
        id: 99,
        tenant_id: 'other-tenant',
        account_id: ACCOUNT,
        trip_id: 11,
        customer_id: 5,
        damaged_product_id: 1,
        damaged_qty: 1,
        replacement_product_id: 1,
        replacement_qty: 1,
        status: 'pending_approval',
      })
      .execute();

    const submitted = await submit();
    assert.equal(submitted.status, 'submitted_by_rep');
    const settled = await settle();
    assert.equal(settled.status, 'settled');
    assert.equal(await qtyAt(db, 1), 5, 'the 5 units unloaded to the warehouse once');
    assert.equal(await qtyAt(db, 10), 0, 'the van is empty after unload');
    assert.equal(await inventory1140Net(db), 50, '1140 still agrees with the 5 warehouse units');
    console.log('  settlement succeeds after approve/reject passed');

    // Approving a return on the settled trip still works (unchanged
    // path): the second returned unit lands in the van and 1140
    // follows the physical total.
    await seedReturn(2, 11);
    const approvedLate = await van.approveFieldReturn(TENANT, ACCOUNT, 2, 1);
    assert.equal(approvedLate.status, 'approved');
    assert.equal(await qtyAt(db, 10), 1, 'late-approved unit lands in the van');
    assert.equal(await inventory1140Net(db), 60, '1140 agrees with 6 units total');
    console.log('  approving a return on a settled trip still works passed');
  } finally {
    await db.destroy();
  }
  console.log('Van settle pending-approvals gate tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
