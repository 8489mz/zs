/*
 * INV-REP-COMMISSION-CLAIM-SETTLEMENT-RECOVERY
New file: backend/test/critical/van-pack2-commission-settlement.spec.ts

WHAT THIS PINS (Package 2 slice C: P0-18, P1-33, P1-34, P1-35):
- P0-18 commission: the REQUESTED month is honoured (the admin
  caller sends `month`; the old code read only periodMonth and
  tagged the payout with the current month, leaving the requested
  month payable forever). Earned is computed for the requested old
  month, partial payouts accumulate on the claim row
  (van_rep_commission_claims, migration 0362) up to earned, the
  next payout rejects, and two concurrent settles can never pay
  beyond earned in total. Migration 0362 backfills paid history
  from the legacy [REP_COMM:rep:month] expense tags (cancelled
  excluded), is idempotent, enforces one claim per
  (tenant, rep, month), adds the payroll van-shortage bucket column
  and van_damaged_swaps.sale_id + index; down() removes them.
- P1-33 negative expected: trip expenses beyond collected cash are
  owed TO the rep (Cr 1160, pending expense_reimbursement_due
  ledger row, counted as owed-to-rep in the ledger summary net),
  never other income 7100; counted cash above a non-negative
  expectation is still a genuine 7100 overage; every journal
  balances. The owed amount pays out in cash (Dr 1160 / Cr 1110,
  negative drawer row, conditional status flip).
- P1-34 cash-shortage waiver: posts Dr 7200 / Cr 1160 closing the
  custody debit; a historical cash shortage with no custody leg
  standing stays record-only with an explicit marker and posts
  nothing.
- P1-35 payroll: a pushed shortage is tagged
  accounting_category='van_shortage_recovery', the payroll engine
  buckets it as custody recovery (net pay reduced, salary expense
  NOT reduced), the accrual allocation reconciles it, and the real
  accrual posting credits 1160. Pushing an
  expense_reimbursement_due to payroll is refused (it would
  double-expense through 6200 and strand Cr 1160); the cash payout
  path settles it.

WHAT IS DRIVEN: real VanTargetsService.settleRepCommission, real
settleTrip, real settleRepFinancialItem / getRepFinancialLedger /
pushRepShortagesToPayroll, real postVanTripSettlement /
postRepShortageWaiver / postRepExpenseReimbursementPayout /
postPayrollAccrual journals, real payroll engines, and migration
0362 up (twice) / down / up — all on PGlite, journal legs summed
from posted rows.

NOT DRIVEN: true two-connection concurrency (PGlite is
single-connection; the claim conditional UPDATE is the backstop and
the concurrent-ish case asserts the paid total cap), a live
Postgres migration run, the frontend screens.
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { VanTargetsService } from '../../src/modules/delivery-reps/services/van-targets.service';
import {
  calculateEmployeePayrollLine,
  reconcilePayrollRunJournalTotals,
} from '../../src/modules/hr/engines/payroll-calculation.engine';
import { allocatePayrollAccrual } from '../../src/common/utils/payroll-accrual-allocation.engine';
import {
  up as migration0362Up,
  down as migration0362Down,
} from '../../src/database/migrations/2040000000362_van_commission_claims_settlement_recovery';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';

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
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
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
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT now());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, driver_cash_settled boolean DEFAULT false, settled_at timestamptz, settled_by bigint);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigint PRIMARY KEY, tenant_id text, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, national_id text, employee_id bigint, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, rep_type text DEFAULT 'van_sales', updated_at timestamptz DEFAULT NOW(), branch_id bigint, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, business_day date, submitted_per_day_cash jsonb, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, shift_name text, updated_at timestamptz);
    CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_rep_financial_settlements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric DEFAULT 0, status text, notes text, settled_at timestamptz, settled_by bigint, settlement_method text, receipt_voucher_no text, payroll_run_id bigint, business_day date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric DEFAULT 0, items_json jsonb, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE settlement_allocations (id bigserial PRIMARY KEY, tenant_id text, settlement_id bigint, sale_id bigint, customer_payment_id bigint, amount numeric DEFAULT 0, business_day date, created_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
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
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, account_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text, cost_center_id bigint, cash_source text, cancelled_at timestamptz);

    CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, period_month text, target_amount numeric DEFAULT 0, collection_target numeric, visits_target numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, check_in_at timestamptz);
    CREATE TABLE hr_holidays (id bigint PRIMARY KEY, tenant_id text, start_date date, end_date date);
    CREATE TABLE hr_employees (id bigint PRIMARY KEY, tenant_id text, account_id text, display_name text, employee_no text, national_id text, status text);
    CREATE TABLE hr_employee_adjustments (id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, adjustment_type text, amount_type text, amount numeric, date date, reason text, status text, source_type text, source_id text, accounting_category text, applied_in_run_id bigint, created_by bigint, updated_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE hr_payroll_runs (id bigint PRIMARY KEY, tenant_id text, account_id text, period_month text, start_date date, end_date date, status text, updated_at timestamptz);
    CREATE TABLE hr_payroll_run_items (id bigint PRIMARY KEY, tenant_id text, account_id text, run_id bigint, employee_id bigint, contract_id bigint, base_salary numeric, allowance_amount numeric, deduction_amount numeric, loan_deduction_amount numeric, asset_recovery_deduction_amount numeric, employee_social_insurance numeric, employer_social_insurance numeric, income_tax numeric, penalty_deduction numeric, carried_forward_deduction numeric, gross_pay numeric, net_pay numeric, status text, notes text, updated_at timestamptz);
    CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, customer_id bigint, damaged_product_id bigint, damaged_qty numeric, damage_reason text, replacement_product_id bigint, replacement_qty numeric, price_difference numeric DEFAULT 0, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());

  `);
  return { pg, db };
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
  const accounts: Array<[number, string]> = [
    [1110, 'asset'],
    [1120, 'asset'],
    [1130, 'asset'],
    [1140, 'asset'],
    [1160, 'asset'],
    [2120, 'liability'],
    [2140, 'liability'],
    [4100, 'revenue'],
    [4300, 'revenue'],
    [5100, 'expense'],
    [6200, 'expense'],
    [6400, 'expense'],
    [6900, 'expense'],
    [7100, 'revenue'],
    [7200, 'expense'],
  ];
  for (const [id, accountType] of accounts) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({
        id,
        tenant_id: TENANT,
        code: String(id),
        name_ar: String(id),
        account_type: accountType,
        is_active: true,
        is_tax: false,
        allow_manual_entries: true,
      })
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
      expenses_account_id: 6200,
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
    .values({
      id: 4,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep One',
      phone: null,
      van_location_id: 10,
      employee_id: 9,
    })
    .execute();
  await anyDb
    .insertInto('hr_employees')
    .values({
      id: 9,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      display_name: 'Rep One',
      employee_no: 'E9',
      status: 'active',
    })
    .execute();
}

function buildServices(db: Kysely<Database>): {
  van: VanSalesService;
  targets: VanTargetsService;
  posting: AccountingPostingService;
} {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const audit = { log: async () => {}, logWithExecutor: async () => {} } as never;
  const van = new VanSalesService(db, audit, {} as never, posting);
  const targets = new VanTargetsService(db, posting);
  return { van, targets, posting };
}

async function seedShift(db: Kysely<Database>): Promise<void> {
  await (db as any)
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
      created_at: '2026-01-01T00:00:00.000Z',
    })
    .execute();
}

async function seedTrip(db: Kysely<Database>, cashCollected: number, tripExpenses = 0, tripId = 11): Promise<void> {
  const anyDb = db as any;
  await anyDb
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
      source_warehouse_id: 10,
      status: 'open',
      settlement_status: 'open',
      sales_amount: 0,
      cash_collected: cashCollected,
      credit_sales: 0,
      returns_amount: 0,
      cash_refunds: 0,
    })
    .execute();
  if (tripExpenses > 0) {
    await anyDb
      .insertInto('van_trip_expenses')
      .values({ tenant_id: TENANT, account_id: ACCOUNT, trip_id: tripId, amount: tripExpenses })
      .execute();
  }
}

async function journalLeg(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
  accountId: number,
  side: 'debit' | 'credit',
): Promise<number> {
  const entries = await (db as any)
    .selectFrom('journal_entries')
    .select(['id'])
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .where('tenant_id', '=', TENANT)
    .execute();
  let total = 0;
  for (const entry of entries) {
    const rows = await (db as any)
      .selectFrom('journal_entry_lines')
      .select([side])
      .where('journal_entry_id', '=', Number(entry.id))
      .where('account_id', '=', accountId)
      .execute();
    total += rows.reduce((sum: number, row: any) => sum + Number(row[side] || 0), 0);
  }
  return Number(total.toFixed(3));
}

async function journalTotals(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<{ debit: number; credit: number; entries: number }> {
  const entries = await (db as any)
    .selectFrom('journal_entries')
    .select(['id'])
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .where('tenant_id', '=', TENANT)
    .execute();
  let debit = 0;
  let credit = 0;
  for (const entry of entries) {
    const rows = await (db as any)
      .selectFrom('journal_entry_lines')
      .select(['debit', 'credit'])
      .where('journal_entry_id', '=', Number(entry.id))
      .execute();
    for (const row of rows) {
      debit += Number(row.debit || 0);
      credit += Number(row.credit || 0);
    }
  }
  return { debit: Number(debit.toFixed(3)), credit: Number(credit.toFixed(3)), entries: entries.length };
}

async function ledgerRows(db: Kysely<Database>, tripId?: number): Promise<Array<Record<string, any>>> {
  let query = (db as any).selectFrom('van_rep_financial_settlements').selectAll().where('tenant_id', '=', TENANT);
  if (tripId) query = query.where('trip_id', '=', tripId);
  return query.orderBy('id', 'asc').execute();
}

function settlePayload(countedCash: number): any {
  return { tripId: 11, countedCash, unloadRemainingToWarehouse: false, endOdometer: 120 };
}

async function main(): Promise<void> {
  // 1. Migration 0362: backfill aggregation, idempotent re-run,
  // unique claim, payroll bucket column, swap sale link, down/up.
  {
    const { db } = await makeDb();
    try {
      const anyDb = db as any;
      const tagged = [
        { amount: 40, note: '[REP_COMM:4:2026-10] عمولة', cancelled_at: null },
        { amount: 60, note: '[REP_COMM:4:2026-10] عمولة', cancelled_at: null },
        { amount: 25, note: '[REP_COMM:5:2026-10] عمولة', cancelled_at: null },
        { amount: 999, note: '[REP_COMM:4:2026-10] ملغاة', cancelled_at: '2026-11-01T00:00:00Z' },
        { amount: 500, note: 'مصروف عادي', cancelled_at: null },
      ];
      for (const row of tagged) {
        await anyDb
          .insertInto('expenses')
          .values({ tenant_id: TENANT, account_id: ACCOUNT, title: 'x', ...row })
          .execute();
      }
      await migration0362Up(db as any);
      let claims = await anyDb.selectFrom('van_rep_commission_claims').selectAll().orderBy('rep_id', 'asc').execute();
      assert.equal(claims.length, 2, 'one claim per (tenant, rep, month)');
      assert.equal(Number(claims[0].paid_amount), 100, 'rep 4 backfilled 40+60, cancelled 999 excluded');
      assert.equal(Number(claims[0].earned_amount), 100, 'earned floored at backfilled paid');
      assert.equal(claims[0].commission_month, '2026-10');
      assert.equal(Number(claims[1].paid_amount), 25);
      await migration0362Up(db as any);
      claims = await anyDb.selectFrom('van_rep_commission_claims').selectAll().execute();
      assert.equal(claims.length, 2, 're-run inserts nothing');
      assert.equal(
        Number(claims.reduce((sum: number, c: any) => sum + Number(c.paid_amount), 0)),
        125,
        're-run never double-counts paid history',
      );
      await assert.rejects(
        () =>
          anyDb
            .insertInto('van_rep_commission_claims')
            .values({
              tenant_id: TENANT,
              account_id: ACCOUNT,
              rep_id: 4,
              commission_month: '2026-10',
              earned_amount: 0,
              paid_amount: 0,
            })
            .execute(),
        /duplicate|unique/i,
        'unique index refuses a second claim for the same month',
      );
      const cols = await sql<{ table_name: string; column_name: string }>`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE (table_name = 'van_damaged_swaps' AND column_name = 'sale_id')
           OR (table_name = 'hr_payroll_run_items' AND column_name = 'van_shortage_deduction_amount')
      `.execute(db);
      assert.equal(cols.rows.length, 2, 'sale_id and van-shortage bucket columns exist');
      const swapIndex = await sql<{ n: string }>`
        SELECT COUNT(*)::text AS n FROM pg_indexes WHERE indexname = 'idx_van_damaged_swaps_tenant_sale'
      `.execute(db);
      assert.equal(Number(swapIndex.rows[0].n), 1, 'swap (tenant_id, sale_id) index exists');
      await migration0362Down(db as any);
      const claimsTable = await sql<{ exists: boolean }>`
        SELECT (to_regclass('public.van_rep_commission_claims') IS NOT NULL) AS exists
      `.execute(db);
      assert.equal(claimsTable.rows[0].exists, false, 'down drops the claims table');
      await migration0362Up(db as any);
      claims = await anyDb.selectFrom('van_rep_commission_claims').selectAll().execute();
      assert.equal(claims.length, 2, 'up after down backfills again');
    } finally {
      await db.destroy();
    }
    console.log('  migration 0362 backfill/idempotent/down passed');
  }

  // 2. P0-18: requested old month honoured, partials accumulate to
  // earned, next payout rejects, invalid month rejects.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      const { targets } = buildServices(db);
      await (db as any)
        .insertInto('sales')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          customer_id: null,
          payment_type: 'cash',
          total: 10000,
          paid_amount: 10000,
          status: 'posted',
          delivery_rep_id: 4,
          created_at: '2026-10-15T10:00:00.000Z',
          updated_at: '2026-10-15T10:00:00.000Z',
        })
        .execute();
      const first = await targets.settleRepCommission(TENANT, ACCOUNT, adminAuth, {
        repId: 4,
        month: '2026-10',
        amount: 40,
      });
      assert.equal(first.commissionMonth, '2026-10', 'requested month recorded, not the current month');
      assert.equal(first.earnedAmount, 100, 'earned computed for the requested month (1% of 10000)');
      assert.equal(first.paidAmount, 40);
      assert.equal(first.remainingPayableCommission, 60);
      const expense = await (db as any)
        .selectFrom('expenses')
        .selectAll()
        .where('id', '=', first.expenseId)
        .executeTakeFirst();
      assert.ok(String(expense.note).includes('[REP_COMM:4:2026-10]'), 'expense tag carries the requested month');
      assert.ok(String(expense.title).includes('2026-10'), 'expense title carries the requested month');
      let claim = await (db as any).selectFrom('van_rep_commission_claims').selectAll().executeTakeFirst();
      assert.equal(claim.commission_month, '2026-10');
      assert.equal(Number(claim.paid_amount), 40);
      assert.equal(Number(claim.earned_amount), 100);

      const second = await targets.settleRepCommission(TENANT, ACCOUNT, adminAuth, {
        repId: 4,
        month: '2026-10',
        amount: 60,
      });
      assert.equal(second.remainingPayableCommission, 0, 'partial + partial = earned');
      claim = await (db as any).selectFrom('van_rep_commission_claims').selectAll().executeTakeFirst();
      assert.equal(Number(claim.paid_amount), 100);

      await assert.rejects(
        () => targets.settleRepCommission(TENANT, ACCOUNT, adminAuth, { repId: 4, month: '2026-10', amount: 10 }),
        (err: any) => err?.code === 'NO_PAYABLE_COMMISSION' || err?.code === 'COMMISSION_ALREADY_PAID',
        'paying the same month beyond earned rejects',
      );
      const summary = await targets.getRepTarget(TENANT, 4, '2026-10');
      assert.equal(summary.alreadyPaidCommission, 100);
      assert.equal(summary.remainingPayableCommission, 0, 'the requested month no longer stays payable');
      await assert.rejects(
        () => targets.settleRepCommission(TENANT, ACCOUNT, adminAuth, { repId: 4, month: '2026-13', amount: 10 }),
        (err: any) => err?.code === 'COMMISSION_MONTH_INVALID',
        'invalid month format rejects',
      );
    } finally {
      await db.destroy();
    }
    console.log('  commission requested month + partial cap passed');
  }

  // 2b. Concurrent-ish double settle never pays beyond earned.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      const { targets } = buildServices(db);
      await (db as any)
        .insertInto('sales')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          customer_id: null,
          payment_type: 'cash',
          total: 10000,
          paid_amount: 10000,
          status: 'posted',
          delivery_rep_id: 4,
          created_at: '2026-10-15T10:00:00.000Z',
          updated_at: '2026-10-15T10:00:00.000Z',
        })
        .execute();
      const results = await Promise.allSettled([
        targets.settleRepCommission(TENANT, ACCOUNT, adminAuth, { repId: 4, month: '2026-10', amount: 60 }),
        targets.settleRepCommission(TENANT, ACCOUNT, adminAuth, { repId: 4, month: '2026-10', amount: 60 }),
      ]);
      assert.ok(
        results.some((r) => r.status === 'fulfilled'),
        'at least one settle succeeds',
      );
      const claim = await (db as any).selectFrom('van_rep_commission_claims').selectAll().executeTakeFirst();
      const expenses = await (db as any)
        .selectFrom('expenses')
        .select(['amount'])
        .where('tenant_id', '=', TENANT)
        .execute();
      const expenseTotal = expenses.reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      assert.ok(Number(claim.paid_amount) <= 100, `claim paid ${claim.paid_amount} never exceeds earned 100`);
      assert.equal(expenseTotal, Number(claim.paid_amount), 'expense vouchers equal the claim paid total');
    } finally {
      await db.destroy();
    }
    console.log('  commission concurrent cap passed');
  }

  // 3. P1-33: expenses > collected, counted 0 — owed to rep Cr 1160,
  // never 7100; ledger pending row; summary net; cash payout closes.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      await seedShift(db);
      await seedTrip(db, 100, 150);
      const { van } = buildServices(db);
      const result = await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(0), adminAuth);
      assert.equal(result.expectedCash, -50);
      assert.equal(result.expenseReimbursementDue, 50, 'shortfall is owed to the rep');
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 1160, 'credit'), 50, 'Cr 1160 owed to rep');
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 7100, 'credit'), 0, 'never other income');
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 6400, 'debit'), 150, 'trip expenses expensed');
      assert.equal(
        await journalLeg(db, 'van_trip_settlement', 11, 1130, 'credit'),
        100,
        'receivable cleared by collected',
      );
      const totals = await journalTotals(db, 'van_trip_settlement', 11);
      assert.equal(totals.debit, totals.credit, 'settlement journal balances');
      assert.equal(totals.debit, 150);
      const rows = await ledgerRows(db, 11);
      const owed = rows.filter((row) => row.entry_type === 'expense_reimbursement_due');
      assert.equal(owed.length, 1, 'exactly one reimbursement-due ledger row');
      assert.equal(Number(owed[0].amount), 50);
      assert.equal(owed[0].status, 'pending');
      assert.equal(rows.filter((row) => row.entry_type === 'cash_overage').length, 0, 'no fake overage row');
      const ledger = await van.getRepFinancialLedger(TENANT, { repId: 4 });
      assert.equal(ledger.summary.totalExpenseReimbursementsDue, 50);
      assert.equal(ledger.summary.netRepBalance, 50, 'summary counts the amount as owed TO the rep');

      const payout = await van.settleRepFinancialItem(
        TENANT,
        ACCOUNT,
        Number(owed[0].id),
        { method: 'cash' },
        adminAuth,
      );
      assert.equal(payout.status, 'settled');
      assert.equal(
        await journalLeg(db, 'rep_expense_reimbursement_payout', Number(owed[0].id), 1160, 'debit'),
        50,
        'payout Dr 1160',
      );
      assert.equal(
        await journalLeg(db, 'rep_expense_reimbursement_payout', Number(owed[0].id), 1110, 'credit'),
        50,
        'payout Cr 1110',
      );
      const drawer = await (db as any)
        .selectFrom('treasury_transactions')
        .selectAll()
        .where('request_key', '=', `rep-expense-reimbursement:${owed[0].id}`)
        .executeTakeFirst();
      assert.ok(drawer, 'negative drawer row written');
      assert.equal(Number(drawer.amount), -50, 'drawer expected cash drops by the payout');
      await assert.rejects(
        () => van.settleRepFinancialItem(TENANT, ACCOUNT, Number(owed[0].id), { method: 'cash' }, adminAuth),
        (err: any) => err?.code === 'ALREADY_SETTLED',
        'second payout of the same item rejects',
      );
    } finally {
      await db.destroy();
    }
    console.log('  negative expected owed-to-rep + payout passed');
  }

  // 3b. Negative expected with counted cash: owed Cr 1160 plus a
  // genuine overage Cr 7100 on the counted part; balanced.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      await seedShift(db);
      await seedTrip(db, 100, 150);
      const { van } = buildServices(db);
      const result = await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(50), adminAuth);
      assert.equal(result.expenseReimbursementDue, 50);
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 1160, 'credit'), 50);
      assert.equal(
        await journalLeg(db, 'van_trip_settlement', 11, 7100, 'credit'),
        50,
        'counted above zero expectation is genuine overage',
      );
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 1110, 'debit'), 50);
      const totals = await journalTotals(db, 'van_trip_settlement', 11);
      assert.equal(totals.debit, totals.credit, 'journal balances with both legs');
      const rows = await ledgerRows(db, 11);
      assert.equal(
        rows.filter((row) => row.entry_type === 'expense_reimbursement_due' && row.status === 'pending').length,
        1,
      );
      assert.equal(rows.filter((row) => row.entry_type === 'cash_overage' && Number(row.amount) === 50).length, 1);
    } finally {
      await db.destroy();
    }
    console.log('  negative expected with counted cash passed');
  }

  // 3c. Positive overage unchanged.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      await seedShift(db);
      await seedTrip(db, 100, 0);
      const { van } = buildServices(db);
      const result = await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(105), adminAuth);
      assert.equal(result.expenseReimbursementDue, 0);
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 7100, 'credit'), 5, 'genuine overage still 7100');
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 1160, 'credit'), 0);
      const totals = await journalTotals(db, 'van_trip_settlement', 11);
      assert.equal(totals.debit, totals.credit);
    } finally {
      await db.destroy();
    }
    console.log('  positive overage unchanged passed');
  }

  // 4. P1-34: cash-shortage waiver posts Dr 7200 / Cr 1160; a
  // historical item with no custody leg stays record-only + marker.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      await seedShift(db);
      await seedTrip(db, 100, 0);
      const { van } = buildServices(db);
      await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(90), adminAuth);
      const rows = await ledgerRows(db, 11);
      const shortage = rows.find((row) => row.entry_type === 'cash_shortage');
      assert.ok(shortage, 'pending cash shortage exists');
      assert.equal(await journalLeg(db, 'van_trip_settlement', 11, 1160, 'debit'), 10, 'custody debit stands');
      const waived = await van.settleRepFinancialItem(
        TENANT,
        ACCOUNT,
        Number(shortage.id),
        { method: 'waiver', reason: 'اعتماد إداري بعد مراجعة الرحلة' },
        adminAuth,
      );
      assert.equal(waived.status, 'waived');
      assert.ok(waived.journalEntryId, 'cash waiver posts a journal');
      assert.equal(
        await journalLeg(db, 'rep_shortage_waiver', Number(shortage.id), 7200, 'debit'),
        10,
        'waiver Dr 7200',
      );
      assert.equal(
        await journalLeg(db, 'rep_shortage_waiver', Number(shortage.id), 1160, 'credit'),
        10,
        'waiver Cr 1160 closes custody',
      );

      const historical = await (db as any)
        .insertInto('van_rep_financial_settlements')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: 4,
          trip_id: null,
          entry_type: 'cash_shortage',
          amount: 7,
          status: 'pending',
          notes: 'بند تاريخي',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const historicalWaived = await van.settleRepFinancialItem(
        TENANT,
        ACCOUNT,
        Number(historical.id),
        { method: 'waiver', reason: 'اعتماد إداري لبند تاريخي' },
        adminAuth,
      );
      assert.equal(historicalWaived.status, 'waived');
      assert.equal(historicalWaived.journalEntryId, null, 'no custody leg means no invented journal');
      const historicalRow = await (db as any)
        .selectFrom('van_rep_financial_settlements')
        .selectAll()
        .where('id', '=', Number(historical.id))
        .executeTakeFirst();
      assert.ok(String(historicalRow.notes).includes('بلا قيد محاسبي'), 'record-only marker stamped on the notes');
      const waiverTotals = await journalTotals(db, 'rep_shortage_waiver', Number(historical.id));
      assert.equal(waiverTotals.entries, 0, 'no waiver journal for the historical item');
    } finally {
      await db.destroy();
    }
    console.log('  cash waiver reversal + historical record-only passed');
  }

  // 5. P1-35: push tags van_shortage_recovery; reimbursement push
  // refused; engine + allocation + accrual credit 1160.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await migration0362Up(db as any);
      const { van, posting } = buildServices(db);
      const shortage = await (db as any)
        .insertInto('van_rep_financial_settlements')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: 4,
          trip_id: null,
          entry_type: 'cash_shortage',
          amount: 100,
          status: 'pending',
          notes: 'عجز كاش',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const pushed = await van.pushRepShortagesToPayroll(
        TENANT,
        ACCOUNT,
        { settlementIds: [Number(shortage.id)], targetMonth: '2026-12' },
        adminAuth,
      );
      assert.equal(pushed.results[0].success, true, 'shortage push succeeds');
      const adjustment = await (db as any)
        .selectFrom('hr_employee_adjustments')
        .selectAll()
        .where('source_type', '=', 'van_sales_settlement')
        .where('source_id', '=', String(shortage.id))
        .executeTakeFirst();
      assert.ok(adjustment, 'payroll adjustment written');
      assert.equal(adjustment.adjustment_type, 'deduction');
      assert.equal(adjustment.accounting_category, 'van_shortage_recovery', 'category routes to the custody bucket');

      const owed = await (db as any)
        .insertInto('van_rep_financial_settlements')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: 4,
          trip_id: null,
          entry_type: 'expense_reimbursement_due',
          amount: 50,
          status: 'pending',
          notes: 'مستحق مصروفات',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const refused = await van.pushRepShortagesToPayroll(
        TENANT,
        ACCOUNT,
        { settlementIds: [Number(owed.id)], targetMonth: '2026-12' },
        adminAuth,
      );
      assert.equal(refused.results[0].success, false, 'reimbursement push refused');
      const owedRow = await (db as any)
        .selectFrom('van_rep_financial_settlements')
        .selectAll()
        .where('id', '=', Number(owed.id))
        .executeTakeFirst();
      assert.equal(owedRow.status, 'pending', 'refused row stays pending for cash payout');

      const line = calculateEmployeePayrollLine({
        minorUnits: 2,
        employeeId: 9,
        baseSalary: 5000,
        allowanceAmount: 0,
        overtimeAmount: 0,
        commissionAmount: 0,
        scheduledLoanDeduction: 0,
        attendanceDeduction: 0,
        leaveDeduction: 0,
        assetRecoveryDeduction: 0,
        vanShortageDeduction: 100,
        otherDeductions: 0,
        employeeSocialInsurance: 0,
        employerSocialInsurance: 0,
        incomeTax: 0,
      });
      assert.equal(line.vanShortageDeduction, 100);
      assert.equal(line.netPay, 4900, 'net pay reduced by the shortage');
      const reconciled = reconcilePayrollRunJournalTotals([line], 2);
      assert.equal(reconciled.vanShortageCredit, 100, 'engine credits custody 1160');
      assert.equal(reconciled.grossSalariesExpense, 5000, 'salary expense NOT reduced by the shortage');
      assert.equal(reconciled.isBalanced, true);
      const allocation = allocatePayrollAccrual(
        {
          grossPay: 5000,
          netPay: 4900,
          loanDeductions: 0,
          assetRecoveryDeductions: 0,
          vanShortageDeductions: 100,
          operationalDeductions: 0,
          employeeInsurance: 0,
          employerInsurance: 0,
          incomeTax: 0,
        },
        2,
      );
      assert.equal(allocation.salaryExpense, 5000);
      assert.equal(allocation.vanShortageCredit, 100);
      assert.equal(allocation.totalDebit, allocation.totalCredit);

      await (db as any)
        .insertInto('hr_payroll_runs')
        .values({
          id: 7,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          period_month: '2026-12',
          start_date: '2026-12-01',
          end_date: '2026-12-31',
          status: 'reviewed',
        })
        .execute();
      await (db as any)
        .insertInto('hr_payroll_run_items')
        .values({
          id: 70,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          run_id: 7,
          employee_id: 9,
          contract_id: null,
          base_salary: 5000,
          allowance_amount: 0,
          deduction_amount: 0,
          loan_deduction_amount: 0,
          asset_recovery_deduction_amount: 0,
          van_shortage_deduction_amount: 100,
          employee_social_insurance: 0,
          employer_social_insurance: 0,
          income_tax: 0,
          penalty_deduction: 0,
          carried_forward_deduction: 0,
          gross_pay: 5000,
          net_pay: 4900,
          status: 'reviewed',
        })
        .execute();
      const accrual = await posting.postPayrollAccrual(db as any, 7, adminAuth);
      assert.equal(accrual.posted, true);
      assert.equal(await journalLeg(db, 'hr_payroll_accrual', 7, 6200, 'debit'), 5000, 'salary expense full');
      assert.equal(await journalLeg(db, 'hr_payroll_accrual', 7, 2140, 'credit'), 4900, 'net payable');
      assert.equal(
        await journalLeg(db, 'hr_payroll_accrual', 7, 1160, 'credit'),
        100,
        'accrual closes rep custody 1160',
      );
      const accrualTotals = await journalTotals(db, 'hr_payroll_accrual', 7);
      assert.equal(accrualTotals.debit, accrualTotals.credit, 'accrual journal balances');
    } finally {
      await db.destroy();
    }
    console.log('  payroll van-shortage recovery passed');
  }

  console.log('van-pack2-commission-settlement: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
