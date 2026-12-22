import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { VanReturnsService } from '../../src/modules/delivery-reps/services/van-returns.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * Van field-return approval refuses unlinked rows
 * (INV-VAN-RETURN-UNLINKED-UI-REMOVED, Round 9 P1 #7).
 *
 * THE GAP: the server has refused every NEW unlinked return at submit
 * since the linkage lock (RETURN_REQUIRES_SALE_ID), but approval kept
 * a legacy `else` branch for rows whose sale_id is NULL: it
 * re-validated the return against the rep's aggregate sales history
 * for the customer (total sold qty, highest net unit) and approved
 * it. Historical unlinked rows therefore still paid out — stock
 * restored, customer credited, journal posted — with no sale to
 * anchor the price, the quantity, or the refund legs. The form made
 * it worse by rendering the unlinked van-stock picker with working
 * "+ إضافة" buttons, so the refusal only surfaced as a toast on the
 * final click.
 *
 * THE RULE: approval fails closed on any row whose sale link is
 * missing — 400 RETURN_REQUIRES_SALE_ID (the same code submit uses),
 * thrown before any stock, balance, or journal work, so a historical
 * unlinked row can only be rejected by a supervisor, never approved.
 * The legacy aggregate-history branch is deleted, not bypassed.
 *
 * HARNESS: the real VanReturnsService + the real
 * AccountingPostingService on PGlite, same harness as
 * van-field-return-carton-qty.spec.ts (tenant foundation stubbed
 * no-op; the approval opens its own transaction on the injected
 * handle, so the PGlite single-connection hang does not apply).
 *
 * WHAT THIS PINS, driving the REAL approveFieldReturn:
 * - Case 1 (RED-proven): an unlinked return WITH full rep sales
 *   history (sold 2 cartons, asking 1 at the exact net unit, credit
 *   balance covering it) APPROVED pre-fix through the legacy branch
 *   and is now refused with RETURN_REQUIRES_SALE_ID; van stock is
 *   untouched and the row stays pending_approval.
 * - Case 2: an unlinked return with NO rep sales history is refused
 *   with RETURN_REQUIRES_SALE_ID — not the legacy
 *   NO_REP_SALES_HISTORY_FOR_RETURN the old branch threw.
 * - Case 3 (no-regression): a linked return of 1 carton from the
 *   same 2-carton sale still approves, stock 46 -> 58 pieces.
 * - Case 4: source + invariant pins.
 */

const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;

async function makeDb(): Promise<{ pg: InstanceType<typeof PGlite>; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, allow_manual_entries boolean, is_control_account boolean, is_receivable boolean, is_payable boolean, is_inventory boolean);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, cogs_account_id bigint, updated_at timestamptz, account_id text, sales_discount_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, purchase_account_id bigint);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, updated_at timestamptz, cash_flow_category text, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint, subtotal numeric, discount numeric, tax_amount numeric, total numeric, paid_amount numeric, store_credit_used numeric, exchange_return_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, delivery_fee numeric, delivery_fee_mode text, service_charge numeric, tip_amount numeric, prices_include_tax boolean, sale_origin text, payment_type text, collection_status text, status text, delivery_rep_id bigint, van_trip_id bigint, account_id text, tax_rate numeric DEFAULT 0, payment_channel text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, gps_missing_reason text, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, received_at timestamptz, customer_name text, customer_phone text, customer_address text, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, updated_at timestamptz, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code varchar(32), settled_at timestamptz, settled_by bigint, delivery_signature text, delivery_photo_url text, delivery_notes text, dispatched_at timestamptz);
    CREATE TABLE sale_items (id bigint PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, product_name text, qty numeric, line_total numeric, cost_price numeric, unit_multiplier numeric, unit_name text, modifiers jsonb, unit_price numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, account_id text, product_name_en text, price_type text, notes text, serials jsonb);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL,
      unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150),
      status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, account_id text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric, reserved_qty numeric, cost_price numeric, updated_at timestamptz DEFAULT NOW(), name_en text, barcode text, style_code text, metadata text, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, half_wholesale_price numeric, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, min_selling_price numeric DEFAULT 0, item_type text);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric, reserved_qty numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric, updated_at timestamptz DEFAULT NOW(), phone text, address text, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), supplier_id bigint, gps_lat numeric, gps_lng numeric);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, branch_id bigint, location_type text, is_active boolean, code text);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, status text, van_location_id bigint, source_warehouse_id bigint, rep_id bigint, cash_collected numeric, cash_refunds numeric, returns_amount numeric, updated_at timestamptz DEFAULT NOW(), vehicle_id bigint, shift_name text, start_odometer numeric, end_odometer numeric, distance_km numeric, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric, stock_variance_amount numeric, stock_variance_details jsonb, night_stock_approved boolean, notes text, night_stock_approved_by bigint, night_stock_notes text, business_day date, submitted_per_day_cash jsonb, opened_at timestamptz, submitted_at timestamptz, settled_by bigint, supervisor_id bigint, closed_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), received_at timestamptz);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
      CREATE TABLE cost_centers (id bigserial PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, code text);
      CREATE TABLE hr_employees (id bigserial PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, permissions jsonb, updated_at timestamptz DEFAULT NOW(), is_active boolean DEFAULT true, rep_type text, pin_hash text, pin_salt text, metadata jsonb, full_name text, branch_id bigint);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, plate_number text, model_name text, vehicle_type text, current_odometer numeric, fuel_type text, license_expires_at timestamptz, status text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric DEFAULT 0, payment_channel text, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, van_trip_id bigint, rep_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, gps_lat numeric, gps_lng numeric);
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
    INSERT INTO accounting_settings (id, tenant_id, cash_account_id, bank_account_id, customer_receivable_account_id, inventory_account_id, sales_revenue_account_id, sales_tax_account_id, cogs_account_id, updated_at) VALUES (1, 't1', 10, 20, 30, 40, 60, 50, 80, NOW());
    INSERT INTO accounting_accounts VALUES
      (10, 't1', '1110', 'نقد', 'Cash', 'asset', true, false, NULL, true, false, false, false, false),
      (20, 't1', '1120', 'بنك', 'Bank', 'asset', true, false, NULL, true, false, false, false, false),
      (30, 't1', '1130', 'عملاء', 'Receivables', 'asset', true, false, NULL, true, false, true, false, false),
      (40, 't1', '1140', 'مخزون', 'Inventory', 'asset', true, false, NULL, true, false, false, false, true),
      (45, 't1', '4400', 'مردودات', 'Sales returns', 'revenue', true, false, NULL, true, false, false, false, false),
      (50, 't1', '2120', 'ضريبة', 'Tax', 'liability', true, false, NULL, true, false, false, true, false),
      (60, 't1', '4100', 'إيراد', 'Revenue', 'revenue', true, false, NULL, true, false, false, false, false),
      (70, 't1', '4300', 'خصم', 'Discount', 'revenue', true, false, NULL, true, false, false, false, false),
      (80, 't1', '5100', 'تكلفة', 'COGS', 'expense', true, false, NULL, true, false, false, false, false),
      (90, 't1', '7290', 'فروق تقريب', 'Rounding', 'expense', true, false, NULL, true, false, false, false, false);
  `);
  return { pg, db };
}

async function seedCurrency(db: Kysely<Database>, code: string): Promise<void> {
  await db
    .insertInto('settings' as never)
    .values({ tenant_id: 't1', key: 'currency', value: `"${code}"` } as never)
    .execute();
  await db
    .insertInto('currency_exchange_rates' as never)
    .values({ tenant_id: 't1', currency_code: code, exchange_rate: 1, is_base: true } as never)
    .execute();
}

function makeServices(db: Kysely<Database>): { posting: AccountingPostingService; returns: VanReturnsService } {
  const fakeFoundation: any = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  };
  const posting = new AccountingPostingService(fakeFoundation);
  const returns = new VanReturnsService(db as any, posting);
  return { posting, returns };
}

async function seedWorld(db: Kysely<Database>, opts: { withSale: boolean }): Promise<void> {
  await seedCurrency(db, 'EGP');
  await db
    .insertInto('stock_locations' as never)
    .values([
      {
        id: 900,
        tenant_id: 't1',
        account_id: 'a1',
        name: 'Van',
        branch_id: null,
        location_type: 'van_stock',
        is_active: true,
      },
      {
        id: 901,
        tenant_id: 't1',
        account_id: 'a1',
        name: 'Damaged',
        branch_id: null,
        location_type: 'damaged',
        is_active: true,
      },
    ] as never)
    .execute();
  await db
    .insertInto('products' as never)
    .values({
      id: 100,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'Widget',
      stock_qty: 46,
      reserved_qty: 0,
      cost_price: 8,
    } as never)
    .execute();
  await db
    .insertInto('product_location_stock' as never)
    .values({
      tenant_id: 't1',
      account_id: 'a1',
      product_id: 100,
      branch_id: null,
      location_id: 900,
      qty: 46,
      reserved_qty: 0,
    } as never)
    .execute();
  await db
    .insertInto('customers' as never)
    .values({
      id: 5,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'Shop',
      balance: 288,
    } as never)
    .execute();
  await db
    .insertInto('van_sales_trips' as never)
    .values({
      id: 1,
      tenant_id: 't1',
      account_id: 'a1',
      status: 'open',
      van_location_id: 900,
      source_warehouse_id: null,
      rep_id: 7,
      cash_collected: 1000,
      cash_refunds: 0,
      returns_amount: 0,
    } as never)
    .execute();
  if (!opts.withSale) return;
  await db
    .insertInto('sales' as never)
    .values({
      id: 1,
      tenant_id: 't1',
      doc_no: 'S-1',
      customer_id: 5,
      subtotal: 288,
      discount: 0,
      tax_amount: 0,
      total: 288,
      paid_amount: 0,
      store_credit_used: 0,
      exchange_return_id: null,
      branch_id: null,
      location_id: null,
      created_by: 1,
      created_at: new Date(),
      delivery_fee: 0,
      delivery_fee_mode: null,
      service_charge: 0,
      tip_amount: 0,
      prices_include_tax: false,
      sale_origin: 'van',
      payment_type: 'credit',
      collection_status: 'paid',
      status: 'posted',
      delivery_rep_id: null,
      van_trip_id: 1,
    } as never)
    .execute();
  await db
    .insertInto('sale_items' as never)
    .values({
      id: 10,
      sale_id: 1,
      tenant_id: 't1',
      product_id: 100,
      product_name: 'Widget',
      qty: 2,
      line_total: 288,
      cost_price: 96,
      unit_multiplier: 12,
      unit_name: 'كرتونة',
      modifiers: JSON.stringify([]),
    } as never)
    .execute();
}

async function seedReturn(
  db: Kysely<Database>,
  returnId: number,
  opts: {
    saleId: number | null;
    totalAmount: number;
    items: Array<{ productId: number; qty: number; unitPrice: number; saleItemId?: number }>;
  },
): Promise<void> {
  await db
    .insertInto('van_field_returns' as never)
    .values({
      id: returnId,
      tenant_id: 't1',
      account_id: 'a1',
      doc_no: `FR-${returnId}`,
      trip_id: 1,
      rep_id: 7,
      customer_id: 5,
      sale_id: opts.saleId,
      status: 'pending_approval',
      return_reason: 'customer_request',
      refund_method: 'credit',
      total_amount: opts.totalAmount,
      items_json: JSON.stringify(opts.items),
      notes: null,
      rejection_reason: null,
      approved_by: null,
      approved_at: null,
    } as never)
    .execute();
}

async function postSaleOn(db: Kysely<Database>, posting: AccountingPostingService, saleId: number): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await posting.postSale(trx as any, saleId, auth);
  });
}

async function locationQty(db: Kysely<Database>, locationId: number): Promise<number> {
  const rows = (await (db as any)
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('tenant_id', '=', 't1')
    .where('product_id', '=', 100)
    .where('location_id', '=', locationId)
    .execute()) as Array<{ qty: string }>;
  return rows.reduce((sum, row) => sum + Number(row.qty || 0), 0);
}

async function returnStatus(db: Kysely<Database>, returnId: number): Promise<string> {
  const row = (await (db as any)
    .selectFrom('van_field_returns')
    .select(['status'])
    .where('id', '=', returnId)
    .executeTakeFirst()) as { status: string } | undefined;
  return row?.status ?? '';
}

async function main(): Promise<void> {
  // Case 1: unlinked return WITH full rep sales history — the legacy
  // branch approved this (sold 2 cartons, asking 1 at the exact net
  // unit 144, credit balance 288 covering 144). Now refused.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { withSale: true });
      await seedReturn(db, 1, {
        saleId: null,
        totalAmount: 144,
        items: [{ productId: 100, qty: 1, unitPrice: 144 }],
      });
      await assert.rejects(async () => returns.approveFieldReturn('t1', 'a1', 1, 1), /RETURN_REQUIRES_SALE_ID/);
      assert.equal(await locationQty(db, 900), 46, 'refused return moves no stock');
      assert.equal(await returnStatus(db, 1), 'pending_approval', 'refused return stays pending for a human to reject');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: unlinked return with NO rep sales history — refused with
  // the same code, not the legacy NO_REP_SALES_HISTORY_FOR_RETURN.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { withSale: false });
      await seedReturn(db, 1, {
        saleId: null,
        totalAmount: 144,
        items: [{ productId: 100, qty: 1, unitPrice: 144 }],
      });
      await assert.rejects(async () => returns.approveFieldReturn('t1', 'a1', 1, 1), /RETURN_REQUIRES_SALE_ID/);
      assert.equal(await locationQty(db, 900), 46, 'refused return moves no stock');
      assert.equal(await returnStatus(db, 1), 'pending_approval', 'refused return stays pending for a human to reject');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: linked return still approves (no-regression on the
  // sale-linked path): 1 carton from the 2-carton sale -> stock
  // 46 -> 58 pieces.
  {
    const { pg, db } = await makeDb();
    try {
      const { posting, returns } = makeServices(db);
      await seedWorld(db, { withSale: true });
      await postSaleOn(db, posting, 1);
      await seedReturn(db, 1, {
        saleId: 1,
        totalAmount: 144,
        items: [{ productId: 100, qty: 1, unitPrice: 144, saleItemId: 10 }],
      });
      const approved = await returns.approveFieldReturn('t1', 'a1', 1, 1);
      assert.equal(approved.status, 'approved');
      assert.equal(await locationQty(db, 900), 58, 'van stock gains 12 pieces for 1 carton');
      assert.equal(await returnStatus(db, 1), 'approved');
    } finally {
      await db.destroy();
    }
  }

  // Case 4: source + invariant pins.
  {
    const here = __dirname;
    const approveSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts'),
      'utf8',
    );
    assert.ok(
      !approveSource.includes('NO_REP_SALES_HISTORY_FOR_RETURN'),
      'approval must not keep the legacy unlinked-history branch',
    );
    assert.ok(
      approveSource.includes('RETURN_REQUIRES_SALE_ID'),
      'approval must fail closed on a missing sale link with RETURN_REQUIRES_SALE_ID',
    );
    const invariants = readFileSync(resolve(here, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(
      invariants.split('INV-VAN-RETURN-UNLINKED-UI-REMOVED').length - 1,
      1,
      'the invariant entry must exist exactly once',
    );
  }

  console.log('Van field-return unlinked-approve tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
