/*
New file: backend/test/critical/van-settle-journal-legs.spec.ts

WHAT THIS PINS (INV-VAN-SETTLE-JOURNAL-LEGS): the settlement
journal the REAL settleTrip posts through the REAL
postVanTripSettlement carries its 1110/1130 legs at tenant book
digits on a 3-decimal (KWD) tenant — the journal itself, not the
mock-boundary stub the P6 digits spec stops at (GAP-4 in the
phase-1 guard audit). The expected side is the trip's
cash_collected at book digits; the counted side is the counted
cash; a shortage inside book digits posts a 1160 custody leg and an
overage a 7100 leg, and the journal always balances.

THE CASES, WORKED ONCE (KWD, 3 book digits; no trip expenses,
empty van stock, so no stock legs):
1. Shortage: expected 100.005, counted 100.000 — Dr 1110
100.000, Cr 1130 100.005, Dr 1160 0.005, balanced. Routing
settle through toFixed(2) would post Cr 1130 100.000 with no
shortage leg and leave 0.005 of receivable uncleared.
2. Exact: expected 100.005, counted 100.005 — Dr 1110
100.005, Cr 1130 100.005, no shortage/overage legs.
3. Overage: expected 100.005, counted 100.010 — Dr 1110
100.010, Cr 1130 100.005, Cr 7100 0.005, balanced.

WHAT IS DRIVEN: the real settleTrip (real tenant-currency
resolution, real shared variance helper, real stock-audit engine
on empty van stock, real postVanTripSettlement journal) on
PGlite, reusing the rep-remittance spec's proven harness shape.
Journal legs are summed from the posted journal rows, never
re-implemented. The remittance/shift-link behaviour is pinned by
the rep-remittance spec, not repeated here. HARNESS REPAIR
(2026-12-03, WC2a): the schema now carries the columns and tables
the daily-split settlement and generic-FEFO batches added after
this harness was written (business_day / submitted_per_day_cash on
the trip, business_day on the rep ledger, van_field_returns,
settlement_allocations, inventory_batches, van_trip_id on
customer_payments) — without them settleTrip fails before any
assertion runs.

NOT DRIVEN: a live sale-to-settlement run on Postgres (deferred
by written decision); two-terminal concurrency (PGlite is
single-connection); the no-authContext system-auth resolution
inside settleTrip (same PGlite single-connection limit as the
rep-remittance spec).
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
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, business_day date, submitted_per_day_cash jsonb, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, updated_at timestamptz);
    CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_rep_financial_settlements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric DEFAULT 0, status text, notes text, settled_at timestamptz, settled_by bigint, settlement_method text, receipt_voucher_no text, business_day date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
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
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
  `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'KWD' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'KWD', exchange_rate: 1, is_base: true })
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

async function seedTrip(db: Kysely<Database>, cashCollected: number): Promise<void> {
  await (db as any)
    .insertInto('van_sales_trips')
    .values({
      id: 11,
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
}

function buildServices(db: Kysely<Database>): { van: VanSalesService } {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const van = new VanSalesService(db, {} as never, {} as never, posting);
  return { van };
}

async function journalEntries(db: Kysely<Database>): Promise<Array<Record<string, any>>> {
  return (db as any)
    .selectFrom('journal_entries')
    .selectAll()
    .where('source_type', '=', 'van_trip_settlement')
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

async function journalTotals(db: Kysely<Database>, entryId: number): Promise<{ debit: number; credit: number }> {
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
  // Sum in JS floats: round the comparison figures to book digits
  // (KWD, 3) so float hair cannot fail a balanced journal.
  return { debit: Number(summed.debit.toFixed(3)), credit: Number(summed.credit.toFixed(3)) };
}

async function tripStatus(db: Kysely<Database>): Promise<string> {
  const row = await (db as any)
    .selectFrom('van_sales_trips')
    .select(['status'])
    .where('id', '=', 11)
    .executeTakeFirst();
  return String(row?.status || '');
}

function settlePayload(countedCash: number): any {
  return { tripId: 11, countedCash, unloadRemainingToWarehouse: false, endOdometer: 120 };
}

async function main(): Promise<void> {
  // 1. Shortage at book digits: expected 100.005, counted
  // 100.000 — the 0.005 shortage posts to 1160 custody and the
  // receivable clears in full.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 1);
      await seedTrip(db, 100.005);
      const { van } = buildServices(db);
      const result = await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(100), adminAuth);
      assert.equal(result.status, 'settled');
      assert.equal(result.expectedCash, 100.005);
      assert.equal(result.countedCash, 100);
      assert.equal(result.variance, -0.005);
      const entries = await journalEntries(db);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1110, 'debit'), 100, 'counted cash debited at book digits');
      assert.equal(await journalLeg(db, entryId, 1130, 'credit'), 100.005, 'receivable cleared at book digits');
      assert.equal(await journalLeg(db, entryId, 1160, 'debit'), 0.005, 'shortage leg is the fils variance');
      assert.equal(await journalLeg(db, entryId, 7200, 'debit'), 0, 'no expense leg for a cash shortage');
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 0, 'no overage leg on a shortage');
      const totals = await journalTotals(db, entryId);
      assert.equal(totals.debit, totals.credit, 'the settlement journal balances');
      assert.equal(totals.debit, 100.005, 'both sides equal the expected cash');
      assert.equal(await tripStatus(db), 'settled');
    } finally {
      await db.destroy();
    }
    console.log('  shortage journal legs at book digits passed');
  }

  // 2. Exact settle: no shortage, no overage legs.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 1);
      await seedTrip(db, 100.005);
      const { van } = buildServices(db);
      const result = await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(100.005), adminAuth);
      assert.equal(result.status, 'settled');
      assert.equal(result.variance, 0);
      const entries = await journalEntries(db);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1110, 'debit'), 100.005);
      assert.equal(await journalLeg(db, entryId, 1130, 'credit'), 100.005);
      assert.equal(await journalLeg(db, entryId, 1160, 'debit'), 0, 'no custody leg on an exact settle');
      assert.equal(await journalLeg(db, entryId, 7200, 'debit'), 0, 'no shortage leg on an exact settle');
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 0, 'no overage leg on an exact settle');
      const totals = await journalTotals(db, entryId);
      assert.equal(totals.debit, totals.credit, 'the settlement journal balances');
    } finally {
      await db.destroy();
    }
    console.log('  exact settle journal legs passed');
  }

  // 3. Overage at book digits: expected 100.005, counted
  // 100.010 — the 0.005 overage posts to 7100.
  {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 1);
      await seedTrip(db, 100.005);
      const { van } = buildServices(db);
      const result = await van.settleTrip(4, TENANT, ACCOUNT, settlePayload(100.01), adminAuth);
      assert.equal(result.status, 'settled');
      assert.equal(result.variance, 0.005);
      const entries = await journalEntries(db);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1110, 'debit'), 100.01, 'counted cash debited at book digits');
      assert.equal(await journalLeg(db, entryId, 1130, 'credit'), 100.005, 'receivable cleared at book digits');
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 0.005, 'overage leg is the fils variance');
      assert.equal(await journalLeg(db, entryId, 1160, 'debit'), 0, 'no custody leg on an overage');
      assert.equal(await journalLeg(db, entryId, 7200, 'debit'), 0, 'no shortage leg on an overage');
      const totals = await journalTotals(db, entryId);
      assert.equal(totals.debit, totals.credit, 'the settlement journal balances');
      assert.equal(await tripStatus(db), 'settled');
    } finally {
      await db.destroy();
    }
    console.log('  overage journal legs at book digits passed');
  }

  // 4. Source + invariant pins (presence, never last-line: order
  // ownership lives in architecture-guard.spec.ts alone).
  {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const here = __dirname;
    const postingSource = readFileSync(
      resolve(here, '../../src/modules/accounting/accounting-posting.service.ts'),
      'utf8',
    );
    assert.ok(
      postingSource.includes('postVanTripSettlement'),
      'the settlement journal is posted by postVanTripSettlement',
    );
    const vanSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts'),
      'utf8',
    );
    assert.ok(vanSource.includes('postVanTripSettlement'), 'settleTrip posts through postVanTripSettlement');
    assert.ok(vanSource.includes('INV-VAN-SETTLE-BOOK-DIGITS-VARIANCE'), 'settleTrip names the digits invariant');
    const invariants = readFileSync(resolve(here, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(
      invariants.split('INV-VAN-SETTLE-JOURNAL-LEGS').length - 1,
      1,
      'the invariant entry must exist exactly once',
    );
    assert.equal(
      invariants.split('INV-VAN-SETTLE-BOOK-DIGITS-VARIANCE').length - 1,
      1,
      'the P6 digits invariant must still exist exactly once',
    );
    console.log('  source + invariant pins passed');
  }

  console.log('Van settle journal legs tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
