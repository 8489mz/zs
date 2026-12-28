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
import { moveVanStock } from '../../src/modules/delivery-reps/services/van-common.util';
import { assertNoPendingTripApprovals } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/assert-no-pending-trip-approvals.slice';
import { classifyCustodyMovements } from '../../src/modules/delivery-reps/van-reports/van-reports-custody.helper';
import { stockMovementGlobalDelta } from '../../src/modules/purchases/engines/landed-cost-wac.engine';

/*
 * Van field-return refund-method match (INV-VAN-RETURN-METHOD-MATCH).
 *
 * THE GAP: the refund method was never matched to the original sale's
 * payment method — submitFieldReturn and approveFieldReturn never read
 * sales.payment_type at all (zero occurrences in the returns service).
 * (a) Credit sale + cash refund: the customer kept the full debt AND
 * took cash; the posting credited the 1130 'none' pool that never held
 * the credit amount, so the pool could go negative. (b) Cash sale +
 * credit refund: customers.balance -= amount with no floor — a phantom
 * negative customer balance.
 *
 * THE RULE: the refund method must match the original sale's payment
 * legs, derived the way postSale splits the receivable — cash sales
 * hold the whole total in rep custody (1130 'none'), credit sales hold
 * it all as receivable (1130 customer), card/InstaPay/Vodafone Cash
 * settled straight to the bank (no leg at all: a field return cannot
 * reverse a bank settlement), and a split sale's credit leg is its
 * customer_ledger sale_credit row with the remainder in cash. Each leg
 * refunds only up to what that leg paid, net of prior approved +
 * pending returns on the same sale. The check runs at submit (fail
 * fast, after the existing trip-cash custody check — so a cash refund
 * that also exceeds the rep's held cash keeps its existing
 * INSUFFICIENT_REP_CASH_FOR_REFUND refusal) and again at approval
 * inside the transaction, after the provenance re-validation, so a
 * sale edited between submit and approval cannot smuggle a wrong-leg
 * refund through. postVanFieldReturn re-derives the sale's payment
 * type at the money boundary as defense in depth. A credit refund
 * must never drive customers.balance below zero — the customer row is
 * locked FOR UPDATE before any stock work and the request stays
 * pending_approval for a human to settle the remainder; never silently
 * clamped. Anything underivable (unknown payment_type, or a split sale
 * with no customer and no ledger credit row) fails closed with
 * REFUND_SALE_LEGS_UNVERIFIABLE.
 *
 * WHAT THIS PINS, driving the REAL submitFieldReturn + approveFieldReturn
 * and the REAL postVanFieldReturn through the REAL posting boundary on
 * PGlite (fresh database per case; the tenant foundation service is
 * stubbed to a no-op because foundation seeding is a separate setup
 * path; stock is seeded directly at its post-sale state, as the
 * residual-mirror spec does, because the writer moves stock before
 * posting):
 * - Credit sale + cash refund is refused at submit (REFUND_METHOD_MISMATCH).
 * - Credit sale + cash refund is refused at approval too (seeded pending
 *   row, so the approval check is pinned even if submit is bypassed):
 *   the customer keeps the debt, no cash moves, no journal.
 * - Cash sale + credit refund is refused at submit and at approval, and
 *   the customer balance never goes negative.
 * - Cash sale + cash refund posts: the 1130 line carries partner_type
 *   'none', the customer balance is unchanged, trip cash falls.
 * - Credit sale + credit refund posts: the 1130 line carries partner_type
 *   'customer', the balance falls by the amount, no trip cash moves.
 * - Split sale (120 = 80 cash + 40 credit): a 100 cash refund and a 60
 *   credit refund are refused; an 80 cash refund then a 40 credit
 *   refund both post (legs are independent); a second cash refund after
 *   the cash leg is spent is refused (priors consume their leg).
 * - Card sale: cash and credit refunds are both refused, at submit and
 *   at the posting boundary (postVanFieldReturn called directly).
 * - Balance floor: a credit refund larger than the customer's balance
 *   (lowered by a prior collection) is refused with
 *   REFUND_EXCEEDS_CUSTOMER_BALANCE, and the balance is untouched.
 * - Unlinked returns: any refund without its original sale is refused
 *   at approval with RETURN_REQUIRES_SALE_ID since
 *   INV-VAN-RETURN-UNLINKED-UI-REMOVED — no cash moves, no journal,
 *   the request stays pending (the old floor/cash behaviour is gone).
 * This is not an end-to-end post on live Postgres; the live-Postgres
 * acceptance run remains the end-to-end proof, as does the live
 * van-field-returns e2e (which needs a real Postgres connection).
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
    CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint, subtotal numeric, discount numeric, tax_amount numeric, total numeric, paid_amount numeric, store_credit_used numeric, exchange_return_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, delivery_fee numeric, delivery_fee_mode text, service_charge numeric, tip_amount numeric, prices_include_tax boolean, sale_origin text, payment_type text, collection_status text, status text, delivery_rep_id bigint, van_trip_id bigint, account_id text, tax_rate numeric DEFAULT 0, payment_channel text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, gps_missing_reason text, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, received_at timestamptz, customer_name text, customer_phone text, customer_address text, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, updated_at timestamptz, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code varchar(32), settled_at timestamptz, settled_by bigint, delivery_signature text, delivery_photo_url text, delivery_notes text, dispatched_at timestamptz);
    CREATE TABLE sale_items (id bigint PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, product_name text, qty numeric, line_total numeric, cost_price numeric, unit_multiplier numeric, modifiers jsonb, unit_price numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, unit_name text, is_bonus boolean DEFAULT false, bonus_reason text, account_id text, product_name_en text, price_type text, notes text, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, account_id text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric, reserved_qty numeric, cost_price numeric, updated_at timestamptz DEFAULT NOW(), name_en text, barcode text, style_code text, metadata text, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, half_wholesale_price numeric, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, min_selling_price numeric DEFAULT 0, item_type text);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric, reserved_qty numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric, updated_at timestamptz DEFAULT NOW(), phone text, address text, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), supplier_id bigint, gps_lat numeric, gps_lng numeric);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, branch_id bigint, location_type text, is_active boolean, code text);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, status text, van_location_id bigint, source_warehouse_id bigint, rep_id bigint, cash_collected numeric, cash_refunds numeric, returns_amount numeric, updated_at timestamptz DEFAULT NOW(), vehicle_id bigint, shift_name text, start_odometer numeric, end_odometer numeric, distance_km numeric, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric, stock_variance_amount numeric, stock_variance_details jsonb, night_stock_approved boolean, notes text, night_stock_approved_by bigint, night_stock_notes text, business_day date, submitted_per_day_cash jsonb, opened_at timestamptz, submitted_at timestamptz, settled_by bigint, supervisor_id bigint, closed_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), received_at timestamptz, client_tx_id text);
    CREATE TABLE van_late_discounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, van_trip_id bigint, rep_id bigint, customer_id bigint, amount numeric, cash_amount numeric DEFAULT 0, credit_amount numeric DEFAULT 0, electronic_amount numeric DEFAULT 0, reason text, approved_by bigint, journal_entry_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL,
      unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150),
      status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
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
      CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric DEFAULT 0, payment_channel text, note text, branch_id bigint, location_id bigint, job_id text, created_by bigint, transfer_reference text, instapay_address text, transfer_receipt_url text, van_trip_id bigint, rep_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, gps_lat numeric, gps_lng numeric);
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
      (90, 't1', '7290', 'فروق تقريب', 'Rounding', 'expense', true, false, NULL, true, false, false, false, false),
      (95, 't1', '2150', 'رصيد عملاء', 'Customer store credit', 'liability', true, false, NULL, true, false, false, false, false);
  `);
  return { pg, db };
}

async function seedCurrency(db: Kysely<Database>): Promise<void> {
  await db
    .insertInto('settings' as never)
    .values({ tenant_id: 't1', key: 'currency', value: '"EGP"' } as never)
    .execute();
  await db
    .insertInto('currency_exchange_rates' as never)
    .values({ tenant_id: 't1', currency_code: 'EGP', exchange_rate: 1, is_base: true } as never)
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

type SaleSeed = {
  paymentMethod: 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash';
  total: number;
  paidAmount?: number;
  qty?: number;
  unitPrice?: number;
  customerBalance?: number;
  /** Credit leg of a split sale, as the sale writer records it in customer_ledger. */
  ledgerCredit?: number | null;
};

async function seedWorld(
  db: Kysely<Database>,
  opts: {
    sale: SaleSeed;
    tripCash?: number;
    postSaleStock?: number;
  },
): Promise<void> {
  await seedCurrency(db);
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
  const postSaleStock = opts.postSaleStock ?? 94;
  await db
    .insertInto('products' as never)
    .values({
      id: 100,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'Widget',
      stock_qty: postSaleStock,
      reserved_qty: 0,
      cost_price: 6,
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
      qty: postSaleStock,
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
      balance: opts.sale.customerBalance ?? 0,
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
      cash_collected: opts.tripCash ?? 1000,
      cash_refunds: 0,
      returns_amount: 0,
    } as never)
    .execute();
  const sale = opts.sale;
  const qty = sale.qty ?? 10;
  const unitPrice = sale.unitPrice ?? 20;
  await db
    .insertInto('sales' as never)
    .values({
      id: 1,
      tenant_id: 't1',
      doc_no: 'S-1',
      customer_id: 5,
      subtotal: sale.total,
      discount: 0,
      tax_amount: 0,
      total: sale.total,
      paid_amount: sale.paidAmount ?? 0,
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
      payment_type: sale.paymentMethod,
      collection_status:
        sale.paymentMethod === 'cash' || sale.paymentMethod === 'split'
          ? 'prepaid_by_rep'
          : sale.paymentMethod === 'credit'
            ? null
            : 'settled_to_bank',
      status: 'posted',
      delivery_rep_id: 7,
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
      qty,
      line_total: qty * unitPrice,
      cost_price: 6,
      unit_multiplier: 1,
      modifiers: JSON.stringify([]),
    } as never)
    .execute();
  if (sale.ledgerCredit != null) {
    await db
      .insertInto('customer_ledger' as never)
      .values({
        customer_id: 5,
        entry_type: 'sale_credit',
        amount: sale.ledgerCredit,
        balance_after: sale.customerBalance ?? 0,
        note: 'split sale credit leg',
        reference_type: 'sale',
        reference_id: 1,
        van_trip_id: 1,
        tenant_id: 't1',
        account_id: 'a1',
        created_by: 1,
      } as never)
      .execute();
  }
}

async function seedReturn(
  db: Kysely<Database>,
  returnId: number,
  opts: {
    saleId: number | null;
    refundMethod: 'credit' | 'cash';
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
      refund_method: opts.refundMethod,
      total_amount: opts.totalAmount,
      items_json: JSON.stringify(opts.items),
      notes: null,
      rejection_reason: null,
      approved_by: null,
      approved_at: null,
    } as never)
    .execute();
}

async function submitReturn(
  returns: VanReturnsService,
  opts: {
    saleId?: number | null;
    refundMethod?: 'credit' | 'cash' | 'account';
    items: Array<{ productId: number; qty: number; unitPrice: number; saleItemId?: number }>;
  },
): Promise<{ ok: boolean; returnDocNo: string; returnId: number; status: string; totalAmount: number }> {
  return returns.submitFieldReturn(7, 't1', 'a1', {
    tripId: 1,
    customerId: 5,
    saleId: opts.saleId === undefined ? 1 : opts.saleId,
    returnReason: 'customer_request',
    refundMethod: opts.refundMethod,
    items: opts.items,
  });
}

async function customerBalance(db: Kysely<Database>): Promise<number> {
  const row = await (db as any).selectFrom('customers').select(['balance']).where('id', '=', 5).executeTakeFirst();
  return Number(row?.balance || 0);
}

async function tripRow(
  db: Kysely<Database>,
): Promise<{ cashCollected: number; cashRefunds: number; returnsAmount: number }> {
  const row = await (db as any)
    .selectFrom('van_sales_trips')
    .select(['cash_collected', 'cash_refunds', 'returns_amount'])
    .where('id', '=', 1)
    .executeTakeFirstOrThrow();
  return {
    cashCollected: Number(row.cash_collected || 0),
    cashRefunds: Number(row.cash_refunds || 0),
    returnsAmount: Number(row.returns_amount || 0),
  };
}

async function returnStatus(db: Kysely<Database>, returnId: number): Promise<string> {
  const row = await (db as any)
    .selectFrom('van_field_returns')
    .select(['status'])
    .where('id', '=', returnId)
    .executeTakeFirstOrThrow();
  return String(row.status);
}

async function returnCount(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any).selectFrom('van_field_returns').select(['id']).execute();
  return rows.length;
}

async function journalByCode(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Map<string, { debit: number; credit: number; partnerType: string | null }>> {
  const entries = (await (db as any)
    .selectFrom('journal_entries')
    .select(['id'])
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .execute()) as Array<{ id: number }>;
  assert.equal(entries.length, 1, `expected exactly one ${sourceType} journal for ${sourceId}`);
  const rows = (await (db as any)
    .selectFrom('journal_entry_lines')
    .innerJoin('accounting_accounts', 'accounting_accounts.id', 'journal_entry_lines.account_id')
    .select([
      'accounting_accounts.code as code',
      'journal_entry_lines.debit as debit',
      'journal_entry_lines.credit as credit',
      'journal_entry_lines.partner_type as partnerType',
    ])
    .where('journal_entry_id', '=', entries[0].id)
    .execute()) as Array<{ code: string; debit: string; credit: string; partnerType: string | null }>;
  const byCode = new Map<string, { debit: number; credit: number; partnerType: string | null }>();
  for (const row of rows) {
    byCode.set(row.code, { debit: Number(row.debit), credit: Number(row.credit), partnerType: row.partnerType });
  }
  const totalDebit = rows.reduce((sum, row) => sum + Number(row.debit), 0);
  const totalCredit = rows.reduce((sum, row) => sum + Number(row.credit), 0);
  assert.equal(totalDebit, totalCredit, 'return journal must balance');
  return byCode;
}

async function journalCount(db: Kysely<Database>, sourceType: string): Promise<number> {
  const rows = await (db as any)
    .selectFrom('journal_entries')
    .select(['id'])
    .where('source_type', '=', sourceType)
    .execute();
  return rows.length;
}

async function productRow(db: Kysely<Database>): Promise<{ stockQty: number; costPrice: number }> {
  const row = await db
    .selectFrom('products')
    .select(['stock_qty', 'cost_price'])
    .where('id', '=', 100)
    .executeTakeFirstOrThrow();
  return { stockQty: Number(row.stock_qty || 0), costPrice: Number(row.cost_price || 0) };
}

async function vanStockQty(db: Kysely<Database>): Promise<number> {
  const row = await db
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('product_id', '=', 100)
    .where('location_id', '=', 900)
    .executeTakeFirst();
  return Number(row?.qty || 0);
}

async function storeCredit(db: Kysely<Database>): Promise<number> {
  const row = await db.selectFrom('customers').select(['store_credit_balance']).where('id', '=', 5).executeTakeFirst();
  return Number(row?.store_credit_balance || 0);
}

async function movementTypes(db: Kysely<Database>): Promise<string[]> {
  const rows = await db.selectFrom('stock_movements').select(['movement_type']).orderBy('id').execute();
  return rows.map((r) => String(r.movement_type));
}

async function main(): Promise<void> {
  // Case 1: credit sale + cash refund is refused at SUBMIT — the
  // trip holds enough cash (1000) that the custody guard would pass,
  // so only the method match refuses it.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'cash',
            items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a cash refund on a credit sale must be refused at submit',
      );
      assert.equal(await returnCount(db), 0, 'a refused submit must not insert a return row');
      assert.equal(await customerBalance(db), 200, 'no money moves on a refused submit');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: credit sale + cash refund is refused at APPROVAL too
  // (seeded pending row, so the approval check is pinned even if
  // submit is bypassed): the customer keeps the debt, no cash moves,
  // no journal posts.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      await seedReturn(db, 1, {
        saleId: 1,
        refundMethod: 'cash',
        totalAmount: 40,
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 1, 1),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a cash refund on a credit sale must be refused at approval',
      );
      assert.equal(await returnStatus(db, 1), 'pending_approval', 'a refused approval leaves the request pending');
      assert.equal(await journalCount(db, 'van_field_return'), 0, 'a refused approval posts no journal');
      assert.equal(await customerBalance(db), 200, 'the customer keeps the full debt');
      assert.equal((await tripRow(db)).cashCollected, 1000, 'no cash leaves the rep custody');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: cash sale + credit refund is refused at submit and at
  // approval, and the customer balance never goes negative.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 200, customerBalance: 0 } });
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'credit',
            items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a credit refund on a cash sale must be refused at submit',
      );
      await seedReturn(db, 1, {
        saleId: 1,
        refundMethod: 'credit',
        totalAmount: 40,
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 1, 1),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a credit refund on a cash sale must be refused at approval',
      );
      assert.equal(await customerBalance(db), 0, 'the balance must never go negative from a refund');
      assert.equal(await journalCount(db, 'van_field_return'), 0, 'a refused approval posts no journal');
    } finally {
      await db.destroy();
    }
  }

  // Case 4: cash sale + cash refund posts — the 1130 line carries
  // partner_type 'none' (rep custody), the customer balance is
  // unchanged, trip cash falls.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 200, customerBalance: 0 } });
      const submitted = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal(submitted.status, 'pending_approval');
      assert.equal(submitted.totalAmount, 40);
      const approved = await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal(approved.status, 'approved');
      const ret = await journalByCode(db, 'van_field_return', submitted.returnId);
      assert.equal(ret.get('4100')?.debit, 40);
      assert.equal(ret.get('1130')?.credit, 40);
      assert.equal(ret.get('1130')?.partnerType, 'none', 'a cash refund reduces the rep-custody pool, not a customer');
      assert.equal(await customerBalance(db), 0, 'a cash refund must not touch the customer balance');
      const trip = await tripRow(db);
      assert.equal(trip.cashCollected, 960);
      assert.equal(trip.cashRefunds, 40);
      assert.equal(trip.returnsAmount, 40);
    } finally {
      await db.destroy();
    }
  }

  // Case 5: credit sale + credit refund posts — the 1130 line carries
  // partner_type 'customer', the balance falls by the amount, no trip
  // cash moves.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      const submitted = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal(submitted.status, 'pending_approval');
      const approved = await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal(approved.status, 'approved');
      const ret = await journalByCode(db, 'van_field_return', submitted.returnId);
      assert.equal(ret.get('4100')?.debit, 40);
      assert.equal(ret.get('1130')?.credit, 40);
      assert.equal(ret.get('1130')?.partnerType, 'customer', 'a credit refund reduces the customer receivable');
      assert.equal(await customerBalance(db), 160, 'the receivable falls by the refunded amount');
      assert.equal((await tripRow(db)).cashCollected, 1000, 'a credit refund must not move trip cash');
      const ledger = await (db as any)
        .selectFrom('customer_ledger')
        .select(['amount', 'balance_after'])
        .where('reference_type', '=', 'van_field_return')
        .where('reference_id', '=', submitted.returnId)
        .executeTakeFirst();
      assert.equal(Number(ledger?.amount), -40);
      assert.equal(Number(ledger?.balance_after), 160);
    } finally {
      await db.destroy();
    }
  }

  // Case 6a: split sale (120 = 80 cash + 40 credit) — a cash refund
  // above the cash leg and a credit refund above the credit leg are
  // both refused at submit.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: { paymentMethod: 'split', total: 120, qty: 6, customerBalance: 40, ledgerCredit: 40 },
      });
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'cash',
            items: [{ productId: 100, qty: 5, unitPrice: 20, saleItemId: 10 }],
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a 100 cash refund exceeds the 80 cash leg of the split sale',
      );
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'credit',
            items: [{ productId: 100, qty: 3, unitPrice: 20, saleItemId: 10 }],
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a 60 credit refund exceeds the 40 credit leg of the split sale',
      );
    } finally {
      await db.destroy();
    }
  }

  // Case 6b: split sale — the 80 cash leg refunds in cash and the 40
  // credit leg refunds as credit, sequentially; the legs are
  // independent (the cash refund does not consume the credit leg).
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: { paymentMethod: 'split', total: 120, qty: 6, customerBalance: 40, ledgerCredit: 40 },
      });
      const cashSub = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 4, unitPrice: 20, saleItemId: 10 }],
      });
      await returns.approveFieldReturn('t1', 'a1', cashSub.returnId, 1);
      const cashJournal = await journalByCode(db, 'van_field_return', cashSub.returnId);
      assert.equal(cashJournal.get('1130')?.partnerType, 'none');
      assert.equal(await customerBalance(db), 40, 'the cash leg must not touch the customer balance');
      assert.equal((await tripRow(db)).cashCollected, 920);
      const creditSub = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      await returns.approveFieldReturn('t1', 'a1', creditSub.returnId, 1);
      const creditJournal = await journalByCode(db, 'van_field_return', creditSub.returnId);
      assert.equal(creditJournal.get('1130')?.partnerType, 'customer');
      assert.equal(await customerBalance(db), 0, 'the credit leg falls by the refunded amount');
      assert.equal((await tripRow(db)).cashCollected, 920, 'the credit leg must not move trip cash');
    } finally {
      await db.destroy();
    }
  }

  // Case 6c: split sale — a second cash refund after the cash leg is
  // spent is refused at approval (priors consume their leg), even
  // though returnable quantity remains.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: { paymentMethod: 'split', total: 120, qty: 6, customerBalance: 40, ledgerCredit: 40 },
      });
      const first = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 4, unitPrice: 20, saleItemId: 10 }],
      });
      await returns.approveFieldReturn('t1', 'a1', first.returnId, 1);
      await seedReturn(db, 99, {
        saleId: 1,
        refundMethod: 'cash',
        totalAmount: 20,
        items: [{ productId: 100, qty: 1, unitPrice: 20, saleItemId: 10 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 99, 1),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a second cash refund must be refused once the cash leg is spent',
      );
      assert.equal(await returnStatus(db, 99), 'pending_approval');
    } finally {
      await db.destroy();
    }
  }

  // Case 7: card sale — cash and credit refunds are both refused at
  // submit, and the posting boundary refuses a mismatched refund
  // even when called directly.
  {
    const { pg, db } = await makeDb();
    try {
      const { posting, returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'card', total: 200, paidAmount: 200, customerBalance: 0 } });
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'cash',
            items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a cash refund on a bank-settled card sale must be refused',
      );
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'credit',
            items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'a credit refund on a bank-settled card sale must be refused',
      );
      await assert.rejects(
        () =>
          db.transaction().execute(async (trx) => {
            await posting.postVanFieldReturn(
              trx as any,
              99,
              {
                customerId: 5,
                totalAmount: 40,
                refundMethod: 'cash',
                items: [],
                branchId: null,
                locationId: 900,
                saleId: 1,
                isDamaged: false,
              },
              auth,
            );
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'the posting boundary must refuse a cash refund on a card sale',
      );
      await assert.rejects(
        () =>
          db.transaction().execute(async (trx) => {
            await posting.postVanFieldReturn(
              trx as any,
              99,
              {
                customerId: 5,
                totalAmount: 40,
                refundMethod: 'credit',
                items: [],
                branchId: null,
                locationId: 900,
                saleId: 1,
                isDamaged: false,
              },
              auth,
            );
          }),
        (err: any) => err.code === 'REFUND_METHOD_MISMATCH',
        'the posting boundary must refuse a credit refund on a card sale',
      );
    } finally {
      await db.destroy();
    }
  }

  // Case 8: balance floor — the credit leg (200) covers the refund
  // (100), but a prior collection already lowered the customer's
  // balance to 30, so approval refuses and the balance is untouched.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 30 } });
      await seedReturn(db, 1, {
        saleId: 1,
        refundMethod: 'credit',
        totalAmount: 100,
        items: [{ productId: 100, qty: 5, unitPrice: 20, saleItemId: 10 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 1, 1),
        (err: any) => err.code === 'REFUND_EXCEEDS_CUSTOMER_BALANCE',
        'a credit refund past the customer balance must fail closed, never clamp to zero',
      );
      assert.equal(await returnStatus(db, 1), 'pending_approval');
      assert.equal(await customerBalance(db), 30, 'the balance is untouched by a refused approval');
      assert.equal(await journalCount(db, 'van_field_return'), 0);
    } finally {
      await db.destroy();
    }
  }

  // Case 9a: an unlinked credit refund is refused at approval with
  // RETURN_REQUIRES_SALE_ID since INV-VAN-RETURN-UNLINKED-UI-REMOVED
  // — the refusal happens before any leg or balance work, so the old
  // balance-floor refusal no longer applies to unlinked rows.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 10 } });
      await seedReturn(db, 1, {
        saleId: null,
        refundMethod: 'credit',
        totalAmount: 40,
        items: [{ productId: 100, qty: 2, unitPrice: 20 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 1, 1),
        (err: any) => err.code === 'RETURN_REQUIRES_SALE_ID',
        'an unlinked credit refund must be refused for the missing sale link',
      );
      assert.equal(await customerBalance(db), 10);
      assert.equal(await returnStatus(db, 1), 'pending_approval');
      assert.equal(await journalCount(db, 'van_field_return'), 0);
    } finally {
      await db.destroy();
    }
  }

  // Case 9b: an unlinked cash refund is refused at approval too —
  // the old behaviour (cash posts within the trip's cash with no
  // sale to match) ended with INV-VAN-RETURN-UNLINKED-UI-REMOVED.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 10 } });
      await seedReturn(db, 1, {
        saleId: null,
        refundMethod: 'cash',
        totalAmount: 40,
        items: [{ productId: 100, qty: 2, unitPrice: 20 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 1, 1),
        (err: any) => err.code === 'RETURN_REQUIRES_SALE_ID',
        'an unlinked cash refund must be refused for the missing sale link',
      );
      assert.equal(await customerBalance(db), 10, 'a refused unlinked refund must not touch the customer balance');
      assert.equal((await tripRow(db)).cashCollected, 1000, 'a refused unlinked refund must not move trip cash');
      assert.equal(await returnStatus(db, 1), 'pending_approval');
      assert.equal(await journalCount(db, 'van_field_return'), 0);
    } finally {
      await db.destroy();
    }
  }

  // Case 9b (Wave 2 #9): POS cash sale (paid_amount = total, sale_payments = cash),
  // discounted/taxed full return with VAT 2120 reversal, and damaged carton 12x COGS.
  {
    const { db } = await makeDb();
    try {
      await seedWorld(db, {
        sale: { paymentMethod: 'cash', total: 114, paidAmount: 114, qty: 1, unitPrice: 100 },
        tripCash: 500,
      });
      await (db as any)
        .updateTable('sales')
        .set({ tax_amount: 14, total: 114, paid_amount: 114 })
        .where('id', '=', 1)
        .where('tenant_id', '=', 't1')
        .execute();
      await (db as any)
        .updateTable('sale_items')
        .set({ qty: 1, line_total: 100, unit_multiplier: 12, cost_price: 72 })
        .where('sale_id', '=', 1)
        .where('tenant_id', '=', 't1')
        .execute();
      await (db as any)
        .insertInto('sale_payments')
        .values({ sale_id: 1, tenant_id: 't1', payment_channel: 'cash', amount: 114 })
        .execute();

      const { returns } = makeServices(db);
      const submitted = await returns.submitFieldReturn(7, 't1', 'a1', {
        tripId: 1,
        customerId: 5,
        saleId: 1,
        returnReason: 'damaged',
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 1, unitPrice: 114, saleItemId: 10 }],
      });
      assert.equal(submitted.totalAmount, 114);

      const approved = await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal(approved.status, 'approved');

      const jLines = await (db as any)
        .selectFrom('journal_entry_lines as jel')
        .innerJoin('journal_entries as je', 'je.id', 'jel.journal_entry_id')
        .innerJoin('accounting_accounts as aa', 'aa.id', 'jel.account_id')
        .select(['aa.code', 'jel.debit', 'jel.credit'])
        .where('je.source_type', '=', 'van_field_return')
        .where('je.source_id', '=', submitted.returnId)
        .where('je.tenant_id', '=', 't1')
        .execute();

      const byCode = (code: string) => jLines.filter((l: any) => l.code === code);
      assert.equal(
        byCode('4100').reduce((s: number, l: any) => s + Number(l.debit || 0), 0),
        100,
        'revenue reversal must be net of VAT (100)',
      );
      assert.equal(
        byCode('2120').reduce((s: number, l: any) => s + Number(l.debit || 0), 0),
        14,
        'proportional output VAT (14) must be reversed on 2120',
      );
      assert.equal(
        byCode('1130').reduce((s: number, l: any) => s + Number(l.credit || 0), 0),
        114,
        'rep custody 1130 must be credited for full gross refund (114)',
      );
      // Product cost_price = 6, unit_multiplier = 12, qty = 1 carton -> damaged COGS must be 72 (not 6!)
      assert.equal(
        byCode('1140').reduce((s: number, l: any) => s + Number(l.debit || 0), 0),
        72,
        'damaged carton return must value inventory at qty * unitMultiplier * costPrice (72, not 6)',
      );
      assert.equal(
        byCode('5100').reduce((s: number, l: any) => s + Number(l.credit || 0), 0),
        72,
        'damaged carton return must reverse COGS at qty * unitMultiplier * costPrice (72)',
      );
    } finally {
      await db.destroy();
    }
  }

  // Case 10: source pins.
  {
    const here = __dirname;
    const legsSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-returns/refund-legs-cluster.slice.ts'),
      'utf8',
    );
    assert.ok(legsSource.includes('resolveSaleRefundLegs'), 'the leg resolution must exist');
    assert.ok(legsSource.includes('assertRefundMethodCoveredByLegs'), 'the leg assertion must exist');
    assert.ok(legsSource.includes('REFUND_METHOD_MISMATCH'), 'the named mismatch refusal must exist');
    assert.ok(
      legsSource.includes('REFUND_SALE_LEGS_UNVERIFIABLE'),
      'the fail-closed unverifiable-legs refusal must exist',
    );
    const approveSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts'),
      'utf8',
    );
    assert.ok(approveSource.includes('REFUND_EXCEEDS_CUSTOMER_BALANCE'), 'the named balance-floor refusal must exist');
    // File #63 split: the refund-method guard moved to the S8 slice.
    const postingSource = readFileSync(
      resolve(here, '../../src/modules/accounting/services/van-and-delivery-posting/post-van-field-return.slice.ts'),
      'utf8',
    );
    assert.ok(postingSource.includes('REFUND_METHOD_MISMATCH'), 'the posting boundary must refuse a mismatched refund');
    assert.ok(
      postingSource.includes('INV-VAN-RETURN-METHOD-MATCH'),
      'the posting guard must be marked with the invariant id',
    );
  }

  // Case 11 (account credit + provisional stock): a cash sale whose
  // rep custody cannot cover a cash refund still returns as customer
  // account credit. Goods enter sellable van stock at submit with no
  // journal/balance move; approval reduces debt first (30), puts the
  // remainder in store credit (10, GL 2150), balance never negative,
  // journal balanced, stock not moved twice.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: { paymentMethod: 'cash', total: 200, customerBalance: 30 },
        tripCash: 10,
      });
      const submitted = await submitReturn(returns, {
        refundMethod: 'account',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal(submitted.status, 'pending_approval');
      assert.equal(await vanStockQty(db), 96, 'provisional goods are sellable in the van at submit');
      assert.equal((await productRow(db)).stockQty, 96, 'global stock includes the provisional goods');
      assert.deepEqual(await movementTypes(db), ['van_sale_return_provisional']);
      assert.equal(await customerBalance(db), 30, 'no debt move before approval');
      assert.equal(await storeCredit(db), 0, 'no store credit before approval');
      assert.equal(await journalCount(db, 'van_field_return'), 0, 'no journal before approval');

      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal(await returnStatus(db, submitted.returnId), 'approved');
      assert.equal(await customerBalance(db), 0, 'debt part (30) clears the balance, never below zero');
      assert.equal(await storeCredit(db), 10, 'remainder (10) becomes store credit');
      assert.equal(await vanStockQty(db), 96, 'approval must not move stock twice');
      assert.deepEqual(
        await movementTypes(db),
        ['van_sale_return_provisional'],
        'approval adds no second stock movement',
      );
      const byCode = await journalByCode(db, 'van_field_return', submitted.returnId);
      assert.equal(byCode.get('1130')?.credit, 30, 'GL 1130 credited with the debt part only');
      assert.equal(byCode.get('1130')?.partnerType, 'customer');
      assert.equal(byCode.get('2150')?.credit, 10, 'GL 2150 credited with the store-credit part');
      assert.equal(byCode.get('1140')?.debit, 12, 'inventory debited at frozen cost (2 x 6)');
      assert.equal(byCode.get('5100')?.credit, 12, 'COGS reversed at frozen cost');
    } finally {
      await db.destroy();
    }
  }

  // Case 12: rejection reverses the provisional stock exactly; no
  // money or journal ever moved.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      const submitted = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal(await vanStockQty(db), 96);
      await returns.rejectFieldReturn('t1', submitted.returnId, 'غير مقبول', 1);
      assert.equal(await returnStatus(db, submitted.returnId), 'rejected');
      assert.equal(await vanStockQty(db), 94, 'rejection takes the provisional goods back out');
      assert.equal((await productRow(db)).stockQty, 94);
      assert.deepEqual(await movementTypes(db), [
        'van_sale_return_provisional',
        'van_sale_return_provisional_reversal',
      ]);
      assert.equal(await customerBalance(db), 200, 'rejection moves no customer money');
      assert.equal(await journalCount(db, 'van_field_return'), 0);
    } finally {
      await db.destroy();
    }
  }

  // Case 13: provisional goods resold before the decision — rejection
  // refuses 409 plainly and the request stays pending for approval.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 },
        postSaleStock: 0,
      });
      const submitted = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal(await vanStockQty(db), 2, 'only the provisional goods are in the van');
      await moveVanStock(db, {
        productId: 100,
        delta: -2,
        locationId: 900,
        tenantId: 't1',
        accountId: 'a1',
        movementType: 'van_sale',
        note: 'resale of provisional goods',
        referenceType: 'van_sales_trip',
        referenceId: 1,
        skipGlobalUpdate: false,
        unitCost: 6,
      });
      assert.equal(await vanStockQty(db), 0);
      await assert.rejects(
        () => returns.rejectFieldReturn('t1', submitted.returnId, 'رفض', 1),
        (err: any) => err.code === 'RETURN_PROVISIONAL_ALREADY_SOLD' && err.statusCode === 409,
        'rejecting resold provisional goods must refuse 409',
      );
      assert.equal(await returnStatus(db, submitted.returnId), 'pending_approval');
      assert.equal(await vanStockQty(db), 0, 'a refused rejection moves no stock');
    } finally {
      await db.destroy();
    }
  }

  // Case 14: settlement is blocked while the return waits for
  // approval, and unblocked once approved.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      const submitted = await submitReturn(returns, {
        refundMethod: 'account',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      await assert.rejects(
        () => assertNoPendingTripApprovals(db, 't1', 1),
        (err: any) => err.code === 'TRIP_HAS_PENDING_APPROVALS',
        'settle before approval must be blocked',
      );
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      await assertNoPendingTripApprovals(db, 't1', 1);
    } finally {
      await db.destroy();
    }
  }

  // Case 15: custody report + landed-cost/WAC classify the provisional
  // pair as returned/global movements (not adjustment/unclassified).
  {
    const buckets = classifyCustodyMovements([
      { movementType: 'van_sale_return_provisional', qty: 2 },
      { movementType: 'van_sale_return_provisional_reversal', qty: -2 },
      { movementType: 'van_sale_return_provisional', qty: 3 },
    ]);
    assert.equal(buckets.returnedQty, 3, 'custody returned nets provisional minus reversal');
    assert.equal(buckets.adjustmentQty, 0, 'provisional pair must not fall into adjustment');
    assert.equal(stockMovementGlobalDelta('van_sale_return_provisional', 2), 2);
    assert.equal(stockMovementGlobalDelta('van_sale_return_provisional_reversal', -2), -2);
  }

  // Case 16: approval re-blends average cost from the CURRENT global
  // quantity, not the submit-time movement quantity. Frozen cost 6,
  // current WAC 10; stock 94 -> provisional 96 at submit, then 90
  // sold before approval (stock 6). Correct blend: beforeQty 4,
  // (4x10 + 2x6)/6 = 8.666667. The stale submit-time qty (96) would
  // give (94x10 + 12)/96 = 9.916667.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      await db.updateTable('products').set({ cost_price: 10 }).where('id', '=', 100).execute();
      const submitted = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal((await productRow(db)).stockQty, 96);
      await moveVanStock(db, {
        productId: 100,
        delta: -90,
        locationId: 900,
        tenantId: 't1',
        accountId: 'a1',
        movementType: 'van_sale',
        note: 'stock changed before approval',
        referenceType: 'van_sales_trip',
        referenceId: 1,
        skipGlobalUpdate: false,
        unitCost: 10,
      });
      assert.equal((await productRow(db)).stockQty, 6);
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      const cost = (await productRow(db)).costPrice;
      assert.ok(Math.abs(cost - 8.666667) < 0.00001, `WAC must blend on current qty (got ${cost})`);
    } finally {
      await db.destroy();
    }
  }

  // Case 17: batch-tracked provisional goods restore their FEFO batch
  // at submit (so resale cannot fail on batch cover), approval does
  // not restore twice, and rejection deducts the batch again.
  for (const decision of ['approve', 'reject'] as const) {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 },
        postSaleStock: 2,
      });
      await db
        .insertInto('inventory_batches' as never)
        .values({
          id: 1,
          tenant_id: 't1',
          account_id: 'a1',
          product_id: 100,
          batch_number: 'B1',
          expiry_date: '2099-01-01',
          quantity: 2,
          unit_cost: 6,
          location_id: 900,
          status: 'active',
        } as never)
        .execute();
      await db
        .insertInto('sale_inventory_batch_allocations' as never)
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          sale_item_id: 10,
          product_id: 100,
          inventory_batch_id: 1,
          quantity: 10,
        } as never)
        .execute();
      const batchQty = async () => {
        const row = await (db as any)
          .selectFrom('inventory_batches')
          .select(['quantity'])
          .where('id', '=', 1)
          .executeTakeFirstOrThrow();
        return Number(row.quantity);
      };
      const submitted = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      assert.equal(await vanStockQty(db), 4, 'provisional stock enters the van at submit');
      assert.equal(await batchQty(), 4, 'provisional batch cover is restored at submit');
      if (decision === 'approve') {
        await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
        assert.equal(await batchQty(), 4, 'approval must not restore the batch twice');
      } else {
        await returns.rejectFieldReturn('t1', submitted.returnId, 'رفض', 1);
        assert.equal(await vanStockQty(db), 2, 'rejection removes provisional stock');
        assert.equal(await batchQty(), 2, 'rejection deducts the provisional batch cover');
      }
    } finally {
      await db.destroy();
    }
  }

  // Case 18 (بند 4): invoice 100 + late discount 40 => returnable cap
  // is 60 on EVERY leg, at register AND at approve. Cash, credit and
  // account each: submit 100 refused, submit 60 approved, and a
  // seeded pending 100 (submit bypassed) refused at approval.
  for (const method of ['cash', 'credit', 'account'] as const) {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, {
        sale: {
          paymentMethod: method === 'credit' ? 'credit' : 'cash',
          total: 100,
          qty: 2,
          unitPrice: 50,
          customerBalance: method === 'credit' ? 60 : 0,
        },
      });
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 40,
          cash_amount: method === 'credit' ? 0 : 40,
          credit_amount: method === 'credit' ? 40 : 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      // Register: full-price return (2 x 50 = 100) exceeds the
      // late-discount-net unit price (30) and the 60 leg cap.
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: method,
            items: [{ productId: 100, qty: 2, unitPrice: 50, saleItemId: 10 }],
          }),
        (e: any) =>
          ['RETURN_PRICE_EXCEEDS_NET', 'REFUND_METHOD_MISMATCH', 'REFUND_EXCEEDS_SALE_TOTAL'].includes(e.code),
        `${method}: register 100 after late discount 40 must refuse`,
      );
      assert.equal(await returnCount(db), 0, `${method}: refused register writes nothing`);
      // Register + approve the true remainder: 2 x 30 = 60.
      const ok = await submitReturn(returns, {
        refundMethod: method,
        items: [{ productId: 100, qty: 2, unitPrice: 30, saleItemId: 10 }],
      });
      await returns.approveFieldReturn('t1', 'a1', ok.returnId, 1);
      assert.equal(await returnStatus(db, ok.returnId), 'approved', `${method}: 60 approves`);
    } finally {
      await db.destroy();
    }
    // Approve-time cap with submit bypassed (seeded pending 100).
    const seeded = await makeDb();
    try {
      const { returns } = makeServices(seeded.db);
      await seedWorld(seeded.db, {
        sale: {
          paymentMethod: method === 'credit' ? 'credit' : 'cash',
          total: 100,
          qty: 2,
          unitPrice: 50,
          customerBalance: method === 'credit' ? 60 : 0,
        },
      });
      await (seeded.db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 40,
          cash_amount: method === 'credit' ? 0 : 40,
          credit_amount: method === 'credit' ? 40 : 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      await seedReturn(seeded.db, 77, {
        saleId: 1,
        refundMethod: method === 'account' ? 'cash' : method,
        totalAmount: 100,
        items: [{ productId: 100, qty: 2, unitPrice: 50, saleItemId: 10 }],
      });
      if (method === 'account') {
        await (seeded.db as any)
          .updateTable('van_field_returns')
          .set({ refund_method: 'account' })
          .where('id', '=', 77)
          .execute();
      }
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', 77, 1),
        (e: any) =>
          ['RETURN_PRICE_EXCEEDS_NET', 'REFUND_METHOD_MISMATCH', 'REFUND_EXCEEDS_SALE_TOTAL'].includes(e.code),
        `${method}: approve 100 after late discount 40 must refuse`,
      );
      assert.equal(await returnStatus(seeded.db, 77), 'pending_approval', `${method}: refused approve stays pending`);
    } finally {
      await seeded.db.destroy();
    }
  }

  // Case 19: a trip submitted for settlement refuses NEW returns,
  // but a clientTxId retry of a return recorded before submission
  // still returns the original document (no duplicate).
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      const payload = {
        tripId: 1,
        customerId: 5,
        saleId: 1,
        returnReason: 'customer_request' as const,
        refundMethod: 'credit' as const,
        clientTxId: 'tx-return-1',
        items: [{ productId: 100, qty: 1, unitPrice: 20, saleItemId: 10 }],
      };
      const first = await returns.submitFieldReturn(7, 't1', 'a1', payload);
      await (db as any)
        .updateTable('van_sales_trips')
        .set({ settlement_status: 'submitted_by_rep' })
        .where('id', '=', 1)
        .execute();
      const retry = await returns.submitFieldReturn(7, 't1', 'a1', payload);
      assert.equal(retry.returnId, first.returnId, 'clientTxId retry returns the original return');
      assert.equal(await returnCount(db), 1, 'retry writes no duplicate');
      await assert.rejects(
        () => returns.submitFieldReturn(7, 't1', 'a1', { ...payload, clientTxId: 'tx-return-2' }),
        (e: any) => e.code === 'TRIP_SUBMITTED_FOR_SETTLEMENT',
        'new return on submitted trip refuses',
      );
      assert.equal(await returnCount(db), 1, 'refused new return writes nothing');
    } finally {
      await db.destroy();
    }
  }

  // Case 20: rejection needs a REAL reason, and provisional goods
  // already unloaded to the warehouse are deducted from the
  // warehouse (not refused as "already sold").
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      // Van empty after the sale, so the provisional 2 are the only
      // units and the unload truly empties the van.
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 }, postSaleStock: 0 });
      const submitted = await submitReturn(returns, {
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 2, unitPrice: 20, saleItemId: 10 }],
      });
      await assert.rejects(
        () => returns.rejectFieldReturn('t1', submitted.returnId, '  ', 1),
        (e: any) => e.code === 'RETURN_REJECTION_REASON_REQUIRED',
        'empty rejection reason refuses',
      );
      // Goods moved van -> warehouse before the decision.
      await (db as any)
        .insertInto('stock_locations')
        .values({
          id: 902,
          tenant_id: 't1',
          account_id: 'a1',
          name: 'Warehouse',
          branch_id: null,
          location_type: 'warehouse',
          is_active: true,
        })
        .execute();
      await (db as any)
        .insertInto('product_location_stock')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          product_id: 100,
          branch_id: null,
          location_id: 902,
          qty: 0,
          reserved_qty: 0,
        })
        .execute();
      await moveVanStock(db, {
        productId: 100,
        delta: -2,
        locationId: 900,
        tenantId: 't1',
        accountId: 'a1',
        movementType: 'van_unload_out',
        note: 'unload',
        referenceType: 'van_sales_trip',
        referenceId: 1,
        skipGlobalUpdate: true,
        unitCost: 6,
      });
      await moveVanStock(db, {
        productId: 100,
        delta: 2,
        locationId: 902,
        tenantId: 't1',
        accountId: 'a1',
        movementType: 'van_unload_in',
        note: 'unload',
        referenceType: 'van_sales_trip',
        referenceId: 1,
        skipGlobalUpdate: true,
        unitCost: 6,
      });
      const whQty = async () => {
        const row = await db
          .selectFrom('product_location_stock')
          .select(['qty'])
          .where('product_id', '=', 100)
          .where('location_id', '=', 902)
          .executeTakeFirst();
        return Number(row?.qty || 0);
      };
      assert.equal(await whQty(), 2);
      await returns.rejectFieldReturn('t1', submitted.returnId, 'العميل رجع في كلامه والبضاعة سليمة عنده', 1);
      assert.equal(await returnStatus(db, submitted.returnId), 'rejected');
      assert.equal(await whQty(), 0, 'rejection deducts the warehouse copy');
      const row = await (db as any)
        .selectFrom('van_field_returns')
        .select(['rejection_reason'])
        .where('id', '=', submitted.returnId)
        .executeTakeFirst();
      assert.match(String(row.rejection_reason), /رجع في كلامه/, 'real reason stored');
    } finally {
      await db.destroy();
    }
  }

  // Case 21: provisional quantity uses the SERVER sale-line
  // multiplier (carton = 12), never the payload's; approval checks
  // the provisional quantity and corrects a wrong one.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      await (db as any).updateTable('sale_items').set({ unit_multiplier: 12 }).where('id', '=', 10).execute();
      const before = await vanStockQty(db);
      await returns.submitFieldReturn(7, 't1', 'a1', {
        tripId: 1,
        customerId: 5,
        saleId: 1,
        returnReason: 'customer_request',
        refundMethod: 'credit',
        items: [{ productId: 100, qty: 1, unitPrice: 20, unitMultiplier: 1 }],
      });
      assert.equal(await vanStockQty(db), before + 12, 'payload multiplier 1 ignored; server 12 used');
    } finally {
      await db.destroy();
    }
    const seeded = await makeDb();
    try {
      const { returns } = makeServices(seeded.db);
      await seedWorld(seeded.db, { sale: { paymentMethod: 'credit', total: 200, customerBalance: 200 } });
      await (seeded.db as any).updateTable('sale_items').set({ unit_multiplier: 12 }).where('id', '=', 10).execute();
      await seedReturn(seeded.db, 88, {
        saleId: 1,
        refundMethod: 'credit',
        totalAmount: 20,
        items: [{ productId: 100, qty: 1, unitPrice: 20, saleItemId: 10 }],
      });
      // Provisional recorded WRONG (1 piece instead of 12).
      await moveVanStock(seeded.db, {
        productId: 100,
        delta: 1,
        locationId: 900,
        tenantId: 't1',
        accountId: 'a1',
        movementType: 'van_sale_return_provisional',
        note: 'provisional',
        referenceType: 'van_field_return',
        referenceId: 88,
        skipGlobalUpdate: false,
        unitCost: 6,
      });
      const beforeApprove = await vanStockQty(seeded.db);
      await returns.approveFieldReturn('t1', 'a1', 88, 1);
      assert.equal(await vanStockQty(seeded.db), beforeApprove + 11, 'approval corrects provisional qty to 12');
      assert.ok((await movementTypes(seeded.db)).includes('van_sale_return_provisional_correction'));
    } finally {
      await seeded.db.destroy();
    }
  }

  // Case 22 (clarified decision): account return on an UNREVIEWED
  // InstaPay sale may be REGISTERED (goods are physically back) but
  // approval is blocked until the transfer is confirmed — no store
  // credit / debt relief on money that has not arrived. After
  // confirmation the same approval succeeds.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'instapay', total: 100, qty: 2, unitPrice: 50 } });
      await (db as any)
        .updateTable('sales')
        .set({ transfer_review_status: 'pending_review' })
        .where('id', '=', 1)
        .execute();
      const submitted = await submitReturn(returns, {
        refundMethod: 'account',
        items: [{ productId: 100, qty: 1, unitPrice: 50, saleItemId: 10 }],
      });
      await assert.rejects(
        () => returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1),
        (e: any) => e.code === 'RETURN_TRANSFER_NOT_REVIEWED',
        'unreviewed InstaPay blocks account-return approval',
      );
      assert.equal(await returnStatus(db, submitted.returnId), 'pending_approval');
      assert.equal(await storeCredit(db), 0, 'no store credit before transfer confirmation');
      await (db as any).updateTable('sales').set({ transfer_review_status: 'confirmed' }).where('id', '=', 1).execute();
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal(await returnStatus(db, submitted.returnId), 'approved');
      assert.equal(await storeCredit(db), 50, 'store credit granted after confirmation');
    } finally {
      await db.destroy();
    }
  }

  // Case 23 (Claude PR94 remaining item 2): the eligible-sales screen
  // price must be the price submit accepts. 2x50 cash, late discount
  // 40 => net unit 30, exact net line 60. Feeding the returned price
  // straight into submitFieldReturn is accepted at exactly 60.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 100, qty: 2, unitPrice: 50 } });
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 40,
          cash_amount: 40,
          credit_amount: 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      const eligible: any[] = await returns.getCustomerEligibleSales('t1', 5, 7);
      assert.equal(eligible.length, 1);
      assert.equal(eligible[0].lateDiscountAmount, 40, 'eligible sale carries the aggregated late discount');
      assert.equal(eligible[0].items[0].netUnitPrice, 30, 'screen net unit is net of the late discount');
      assert.equal(eligible[0].items[0].netLineTotal, 60, 'screen exact net line total');
      assert.equal(eligible[0].remainingReturnableAmount, 60, 'screen exact remaining returnable amount');
      const submitted = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 2, unitPrice: eligible[0].items[0].netUnitPrice, saleItemId: 10 }],
      });
      assert.equal(submitted.totalAmount, 60, 'price returned by eligible sales is accepted at exactly 60');
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal(await returnStatus(db, submitted.returnId), 'approved');
    } finally {
      await db.destroy();
    }
  }

  // Case 24 (Claude PR94 remaining item 3, field rounding): 7x15 with
  // a 5 invoice discount totals 100; the screen unit rounds to 14.29
  // and 7 x 14.29 = 100.03 used to die REFUND_METHOD_MISMATCH against
  // the 100 cash leg. The server computes the line value from the
  // exact net line + cumulative qty: exactly 100, submit + approve.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 100, qty: 7, unitPrice: 15 } });
      await (db as any).updateTable('sales').set({ discount: 5 }).where('id', '=', 1).execute();
      const eligible: any[] = await returns.getCustomerEligibleSales('t1', 5, 7);
      assert.equal(eligible[0].items[0].netUnitPrice, 14.29, 'screen unit is the rounded net unit');
      assert.equal(eligible[0].items[0].netLineTotal, 100, 'screen exact net line is the invoice total');
      const submitted = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 7, unitPrice: 14.29, saleItemId: 10 }],
      });
      assert.equal(submitted.totalAmount, 100, 'full qty is the exact net line, not 100.03');
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal((await tripRow(db)).cashCollected, 900, 'trip cash falls by exactly 100');
    } finally {
      await db.destroy();
    }
  }

  // Case 25 (field rounding): 3x10 with a 10 discount totals 20; the
  // screen unit 6.67 x 3 = 20.01. Accepted at exactly 20.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 20, qty: 3, unitPrice: 10 } });
      await (db as any).updateTable('sales').set({ discount: 10 }).where('id', '=', 1).execute();
      const submitted = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 3, unitPrice: 6.67, saleItemId: 10 }],
      });
      assert.equal(submitted.totalAmount, 20, 'exactly 20, not 20.01');
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal((await tripRow(db)).cashCollected, 980);
    } finally {
      await db.destroy();
    }
  }

  // Case 26 (field rounding, sequential + multi-line closing): one
  // line 3x10, late discount 10 (net 20), returned one by one at the
  // screen unit 6.67 — cumulative values 6.67 + 6.66 + 6.67 = 20.
  // Then three separate 1x10 lines with the same late discount
  // returned together close the invoice at exactly 20, not 20.01.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 30, qty: 3, unitPrice: 10 } });
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 10,
          cash_amount: 10,
          credit_amount: 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      const totals: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const submitted = await submitReturn(returns, {
          refundMethod: 'cash',
          items: [{ productId: 100, qty: 1, unitPrice: 6.67, saleItemId: 10 }],
        });
        totals.push(submitted.totalAmount);
        await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      }
      assert.deepEqual(totals, [6.67, 6.66, 6.67], 'cumulative rounding allocates the cent to the middle return');
      assert.equal((await tripRow(db)).cashCollected, 980, 'sequential returns pay exactly 20 in total');
    } finally {
      await db.destroy();
    }
  }
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 30, qty: 3, unitPrice: 10 } });
      await (db as any)
        .updateTable('sale_items')
        .set({ qty: 1, line_total: 10, net_line_total: 10 })
        .where('id', '=', 10)
        .execute();
      for (const lineId of [11, 12]) {
        await (db as any)
          .insertInto('sale_items')
          .values({
            id: lineId,
            sale_id: 1,
            tenant_id: 't1',
            product_id: 100,
            product_name: 'Widget',
            qty: 1,
            line_total: 10,
            net_line_total: 10,
            cost_price: 6,
            unit_multiplier: 1,
            modifiers: JSON.stringify([]),
          })
          .execute();
      }
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 10,
          cash_amount: 10,
          credit_amount: 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      const submitted = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [10, 11, 12].map((saleItemId) => ({ productId: 100, qty: 1, unitPrice: 6.67, saleItemId })),
      });
      assert.equal(submitted.totalAmount, 20, 'closing multi-line return takes the exact remainder');
      await returns.approveFieldReturn('t1', 'a1', submitted.returnId, 1);
      assert.equal((await tripRow(db)).cashCollected, 980);
    } finally {
      await db.destroy();
    }
  }

  // Case 27 (rounding only, cap not widened): a unit price above the
  // rounded net unit by more than rounding (30.04 vs net 30) is
  // rejected, and a materially lower agreed price is respected as sent.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 100, qty: 2, unitPrice: 50 } });
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 40,
          cash_amount: 40,
          credit_amount: 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'cash',
            items: [{ productId: 100, qty: 1, unitPrice: 30.04, saleItemId: 10 }],
          }),
        (e: any) => e.code === 'RETURN_PRICE_EXCEEDS_NET',
        'price above net beyond rounding is rejected',
      );
      const lower = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 1, unitPrice: 25, saleItemId: 10 }],
      });
      assert.equal(lower.totalAmount, 25, 'materially lower agreed price is not raised to net');
    } finally {
      await db.destroy();
    }
  }

  // Case 28 (reviewer G<=0): late discount equals the whole invoice
  // (2x50 cash, late 100) => goods owed 0. The screen must show net
  // 0, never fall back to the gross 50, and any positive return
  // price is above net.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 100, qty: 2, unitPrice: 50, paidAmount: 100 } });
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 100,
          cash_amount: 100,
          credit_amount: 0,
          electronic_amount: 0,
          reason: 'خصم كامل',
          approved_by: 1,
        })
        .execute();
      const eligible: any[] = await returns.getCustomerEligibleSales('t1', 5, 7);
      assert.equal(eligible[0].items[0].netUnitPrice, 0, 'fully discounted line nets to zero, not gross');
      assert.equal(eligible[0].items[0].netLineTotal, 0);
      assert.equal(eligible[0].remainingReturnableAmount, 0);
      assert.equal(eligible[0].remainingAmount, 0, 'remaining owed nets the late discount');
      await assert.rejects(
        () =>
          submitReturn(returns, {
            refundMethod: 'cash',
            items: [{ productId: 100, qty: 1, unitPrice: 0.01, saleItemId: 10 }],
          }),
        (e: any) => e.code === 'RETURN_PRICE_EXCEEDS_NET',
        'positive price on a zero-net line is rejected',
      );
    } finally {
      await db.destroy();
    }
  }

  // Case 29 (reviewer stronger parity): fees + allocated tax +
  // multi-line + TWO late grants. Lines base 100 (net 90 + tax 10)
  // and 50 (net 45 + tax 5); total 170 = 150 goods + delivery 10 +
  // service 5 + tip 5; late grants 20 + 10 = 30 => goods owed 120,
  // scale 0.8, both lines net unit 40. The second line's product row
  // is gone: the line must still list (no products inner join).
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 170, qty: 2, unitPrice: 50, paidAmount: 170 } });
      await (db as any)
        .updateTable('sales')
        .set({ delivery_fee: 10, service_charge: 5, tip_amount: 5 })
        .where('id', '=', 1)
        .execute();
      await (db as any)
        .updateTable('sale_items')
        .set({ net_line_total: 90, allocated_tax: 10 })
        .where('id', '=', 10)
        .execute();
      await (db as any)
        .insertInto('sale_items')
        .values({
          id: 11,
          sale_id: 1,
          tenant_id: 't1',
          product_id: 999,
          product_name: 'Gone',
          qty: 1,
          unit_price: 50,
          line_total: 50,
          net_line_total: 45,
          allocated_tax: 5,
          cost_price: 6,
          unit_multiplier: 1,
          modifiers: JSON.stringify([]),
        })
        .execute();
      for (const amount of [20, 10]) {
        await (db as any)
          .insertInto('van_late_discounts')
          .values({
            tenant_id: 't1',
            account_id: 'a1',
            sale_id: 1,
            van_trip_id: 1,
            rep_id: 7,
            customer_id: 5,
            amount,
            cash_amount: amount,
            credit_amount: 0,
            electronic_amount: 0,
            reason: 'خصم متأخر',
            approved_by: 1,
          })
          .execute();
      }
      const eligible: any[] = await returns.getCustomerEligibleSales('t1', 5, 7);
      assert.equal(eligible[0].lateDiscountAmount, 30, 'two grants aggregate in one query');
      assert.equal(eligible[0].items.length, 2, 'line with missing product row still lists');
      const byId = new Map<number, any>(eligible[0].items.map((it: any) => [it.saleItemId, it]));
      assert.equal(byId.get(10).netUnitPrice, 40, 'fees/tax/late basis: line A net unit');
      assert.equal(byId.get(10).netLineTotal, 80);
      assert.equal(byId.get(11).netUnitPrice, 40, 'fees/tax/late basis: line B net unit');
      assert.equal(byId.get(11).netLineTotal, 40);
      assert.equal(eligible[0].remainingReturnableAmount, 120, 'exact remaining returnable');
      assert.equal(eligible[0].remainingAmount, 0, 'remaining owed nets late discount');
      // Line B lists despite its missing product row; submit's own
      // product gate is the specific error for that line, while the
      // surviving line submits at the screen price exactly.
      const submitted = await submitReturn(returns, {
        refundMethod: 'cash',
        items: [{ productId: 100, qty: 2, unitPrice: 40, saleItemId: 10 }],
      });
      assert.equal(submitted.totalAmount, 80, 'screen price submits at the exact line value');
    } finally {
      await db.destroy();
    }
  }

  // Case 30 (reviewer legs consistency): a late-discount row whose
  // legs do not sum to its amount must refuse the eligible read with
  // the same code fetchLateDiscountTotals throws, never show prices
  // computed from inconsistent money.
  {
    const { db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { sale: { paymentMethod: 'cash', total: 100, qty: 2, unitPrice: 50, paidAmount: 100 } });
      await (db as any)
        .insertInto('van_late_discounts')
        .values({
          tenant_id: 't1',
          account_id: 'a1',
          sale_id: 1,
          van_trip_id: 1,
          rep_id: 7,
          customer_id: 5,
          amount: 30,
          cash_amount: 10,
          credit_amount: 0,
          electronic_amount: 0,
          reason: 'خصم متأخر',
          approved_by: 1,
        })
        .execute();
      await assert.rejects(
        () => returns.getCustomerEligibleSales('t1', 5, 7),
        (e: any) => e.code === 'VAN_LATE_DISCOUNT_INCONSISTENT',
        'inconsistent late-discount legs refuse the eligible read',
      );
    } finally {
      await db.destroy();
    }
  }

  console.log('Van field-return refund-method match tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
