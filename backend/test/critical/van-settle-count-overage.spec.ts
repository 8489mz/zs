/*
New file: backend/test/critical/van-settle-count-overage.spec.ts

WHAT THIS PINS (INV-VAN-SETTLE-COUNT-OVERAGE-VISIBLE + INV-VAN-SETTLE-COUNT-CEILING): the two
halves of the van stock audit that used to stay invisible.
1. UNCOUNTED: reconcileVanStockAudit used to default an uncounted
   item's countedQty to the system qty, so a partial count certified
   the uncounted remainder as balanced. Now the engine surfaces
   uncounted items explicitly (hasUncountedItems / uncountedItems /
   counted:false) and settleTrip REFUSES to settle while any item is
   uncounted (VAN_STOCK_AUDIT_INCOMPLETE, 422), naming the products
   — inside the transaction, before any stock move, journal, or trip
   update, so the refused trip stays open and untouched.
2. OVERAGE: totalStockOverageCost was computed by the engine but had
   zero consumers — overage units were never added, journaled, or
   recorded. Now settleTrip adds the found units to van stock
   (movement 'van_stock_overage'), postVanTripSettlement journals
   them Dr 1140 / Cr 7100 at book digits, and a settled
   'stock_overage' row lands in the rep financial ledger — the exact
   mirror of the shortage path, never a silent stock/income increase.
3. CEILING: a counted qty of 999,999 used to be ACCEPTED and booked
   (phantom units to van stock, journaled Dr 1140 / Cr 7100, and
   transferred to the warehouse when "unload remaining" was ticked).
   Now every counted item carries a physical ceiling — the van's
   opening qty for the product plus the qty loaded on this trip,
   read from the van stock movements since the trip opened
   (opening = system qty minus the net movement delta in that
   window; loaded = the 'van_load_in' delta in that window; the
   ceiling never drops below the system qty, so an exact count
   always settles) — and settleTrip REFUSES with 422
   VAN_STOCK_COUNT_IMPLAUSIBLE when any counted qty exceeds its
   ceiling, inside the transaction, before any stock move, journal,
   or trip update. A counted item with no system stock row is
   audited at system 0 against the same ceiling instead of being
   silently dropped. A trip whose opened_at is missing falls back
   to all movement history for the ceiling (fail-open: it can only
   loosen the ceiling, never refuse a legitimate settle). Small
   overages inside the ceiling still settle exactly as before.

THE CASES (EGP, 2 book digits, unless stated; one shared PGlite DB):
1. Engine: a partial count flags the uncounted item (hasUncountedItems,
   uncountedItems lists it, counted:false) while a counted overage
   item still computes its overage cost.
2. Settle refuses a partial count: trip stays open, no journal, van
   stock untouched, no ledger row, error names the uncounted product.
3. Overage settles: system 5, counted 7 at cost 10 — journal Dr 1140
   20 / Cr 7100 20 and balanced, van qty becomes 7, a
   'van_stock_overage' movement of 2 is recorded, a settled
   'stock_overage' ledger row of 20 exists, result.stockOverageAmount
   is 20.
4. Shortage unchanged: system 10, counted 8 at cost 5 — journal
   Dr 1160 10 / Cr 1140 10, van qty becomes 8, a pending
   'stock_shortage' ledger row of 10 exists, result.stockVarianceAmount
   is 10 and stockOverageAmount is 0.
5. Full count, zero variance: settles clean — no journal, no ledger
   rows, van qty unchanged.
6. KWD, 3 book digits: system 10, counted 11 at cost 10.125 —
   journal Dr 1140 10.125 / Cr 7100 10.125 (book digits, not 2dp).
   The trip loaded 12 (ceiling 12), so the counted 11 is inside
   the ceiling and settles.
7. Implausible count refused: system 5, ceiling 10 (loaded 10,
   sold 5), counted 999,999 — settle refuses 422
   VAN_STOCK_COUNT_IMPLAUSIBLE naming the product and its ceiling;
   the trip stays open and nothing is written anywhere.
8. Boundary: counted exactly at the ceiling (system 5, ceiling
   10, counted 10) settles as an overage of 5 — journal Dr 1140
   50 / Cr 7100 50, van qty becomes 10.
9. Ceiling + 1 refused: system 5, ceiling 10, counted 11 —
   settle refuses 422 VAN_STOCK_COUNT_IMPLAUSIBLE; the trip stays
   open and nothing is written anywhere.
10. Counted with no system row: the product was loaded 4 and sold
    4, so no van-stock row remains (system 0, ceiling 4). Counted
    999,999 is refused; counted 2 settles as an overage of 2 —
    journal Dr 1140 20 / Cr 7100 20, van qty becomes 2.
11. Missing opened_at falls back to all movement history: the
    trip carries no opened_at, the product was loaded 10 and sold
    5, counted 7 settles (the fallback can only loosen the
    ceiling, never refuse a legitimate settle).
12. Source pins: the refusal, the overage parameter, the explicit
    uncounted surfacing, the ceiling query and the Min(0) edge
    defence exist in the production sources.
13. Frontend (R10-P0-12): the Confirm button is disabled while any
    counted qty is above its ceiling, on both settle screens — the
    rep screen (settle-submit.tsx, `implausible.length > 0` in the
    Confirm Button's disabled prop) and the admin modal
    (AdminSettleTripModal.tsx, `stockSummary.implausibleItems.length
    > 0` in the confirm button's disabled prop). A cash shortage
    alone never disables either Confirm — the shortage settles as
    a pending custody charge, by design.

WHAT IS DRIVEN: the real reconcileVanStockAudit, the real settleTrip
(real tenant-currency resolution, real moveVanStock, real
postVanTripSettlement journal) on PGlite, reusing the
journal-legs spec's proven harness shape. Journal legs are summed
from the posted journal rows, never re-implemented. HARNESS REPAIR
(2026-12-03, WC2a): the schema now carries the columns and tables
the daily-split settlement and generic-FEFO batches added after
this harness was written (business_day / submitted_per_day_cash on
the trip, business_day on the rep ledger, van_field_returns,
settlement_allocations, inventory_batches, van_trip_id on
customer_payments) — without them settleTrip fails before any
assertion runs, so this spec was red at HEAD for the schema alone.
CEILING HARNESS (2026-12-04): trips carry opened_at and every
ceiling case seeds the load/sale movements the ceiling is read
from (open-load 'van_load_in' + field-sale 'van_sale'); cases
without movements have ceiling == system qty. One product per
ceiling case, so the shared-DB movement history of one case never
leaks into another case's ceiling.

WHAT IS DRIVEN: the real reconcileVanStockAudit, the real settleTrip
(real tenant-currency resolution, real moveVanStock, real
postVanTripSettlement journal) on PGlite, reusing the
journal-legs spec's proven harness shape. Journal legs are summed
from the posted journal rows, never re-implemented. HARNESS REPAIR
(2026-12-03, WC2a): the schema now carries the columns and tables
the daily-split settlement and generic-FEFO batches added after
this harness was written (business_day / submitted_per_day_cash on
the trip, business_day on the rep ledger, van_field_returns,
settlement_allocations, inventory_batches, van_trip_id on
customer_payments) — without them settleTrip fails before any
assertion runs, so this spec was red at HEAD for the schema alone.

NOT DRIVEN: a live sale-to-settlement run on Postgres (deferred by
written decision); two-terminal concurrency (PGlite is
single-connection); the driver-phone count UI (the settle endpoint
already accepts countedStock; the refusal error names what to count).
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
import { reconcileVanStockAudit } from '../../src/modules/delivery-reps/van-trip-reconciliation.engine';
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
      source_warehouse_id: 10,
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

function buildServices(db: Kysely<Database>): { van: VanSalesService } {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const van = new VanSalesService(db, {} as never, {} as never, posting);
  return { van };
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

async function main(): Promise<void> {
  // 1. Engine: a partial count flags the uncounted item while the
  // counted overage item still computes its overage cost.
  {
    const audit = reconcileVanStockAudit(
      [
        { productId: 1, productName: 'Item A', systemQty: 10, countedQty: 10, costPrice: 10, retailPrice: 15 },
        { productId: 2, productName: 'Item B', systemQty: 5, costPrice: 5, retailPrice: 10 },
        { productId: 3, productName: 'Item C', systemQty: 5, countedQty: 6, costPrice: 30, retailPrice: 45 },
      ],
      2,
    );
    assert.equal(audit.totalSystemItems, 3);
    assert.equal(audit.auditedItemsCount, 2, 'only the counted items are audited');
    assert.equal(audit.hasUncountedItems, true, 'the partial count is flagged, not certified');
    assert.equal(audit.uncountedItemsCount, 1);
    assert.equal(audit.uncountedItems[0].productId, 2, 'the uncounted item is named');
    assert.equal(audit.uncountedItems[0].systemQty, 5);
    const uncounted = audit.itemVariances.find((iv) => iv.productId === 2)!;
    assert.equal(uncounted.counted, false, 'the variance row says it was never counted');
    assert.equal(uncounted.countedQty, 5, 'countedQty falls back to system qty for display only');
    assert.equal(uncounted.varianceQty, 0, 'no numeric variance is invented for it');
    assert.equal(audit.totalStockOverageCost, 30, 'the counted overage still computes');
    assert.equal(audit.hasStockDiscrepancy, true, 'the counted overage is the discrepancy');
    console.log('  engine flags a partial count passed');
  }

  // 1b. Engine: a counted qty above its physical ceiling is flagged
  // implausible (and listed with its ceiling), an item with no
  // ceiling is never flagged, and an uncounted item is never flagged
  // even when its system qty is above its ceiling — the flag needs
  // a real count, not the display fallback.
  {
    const audit = reconcileVanStockAudit(
      [
        {
          productId: 1,
          productName: 'Item A',
          systemQty: 5,
          countedQty: 7,
          costPrice: 10,
          retailPrice: 15,
          ...({ ceilingQty: 10 } as any),
        },
        {
          productId: 2,
          productName: 'Item B',
          systemQty: 5,
          countedQty: 999999,
          costPrice: 5,
          retailPrice: 10,
          ...({ ceilingQty: 10 } as any),
        },
        {
          productId: 3,
          productName: 'Item C',
          systemQty: 5,
          countedQty: 6,
          costPrice: 30,
          retailPrice: 45,
        },
        {
          productId: 4,
          productName: 'Item D',
          systemQty: 5,
          costPrice: 5,
          retailPrice: 10,
          ...({ ceilingQty: 0 } as any),
        },
      ],
      2,
    );
    // (The new result fields are read through `as any` so this
    // case compiles — and fails at runtime — before the engine
    // carries them.)
    const auditAny = audit as any;
    assert.equal(auditAny.hasImplausibleCounts, true, 'an over-ceiling count is flagged');
    assert.equal(auditAny.implausibleItemsCount, 1, 'only the over-ceiling count is flagged');
    assert.equal(auditAny.implausibleItems[0].productId, 2, 'the implausible item is named');
    assert.equal(auditAny.implausibleItems[0].countedQty, 999999);
    assert.equal(auditAny.implausibleItems[0].ceilingQty, 10, 'the ceiling travels with the flag');
    assert.equal(auditAny.implausibleItems[0].systemQty, 5);
    const flagged = audit.itemVariances.find((iv) => iv.productId === 2)! as any;
    assert.equal(flagged.implausible, true, 'the variance row carries the flag');
    assert.equal(flagged.ceilingQty, 10);
    const inside = audit.itemVariances.find((iv) => iv.productId === 1)! as any;
    assert.equal(inside.implausible, false, 'a count inside the ceiling is not flagged');
    assert.equal(inside.ceilingQty, 10);
    const noCeiling = audit.itemVariances.find((iv) => iv.productId === 3)! as any;
    assert.equal(noCeiling.implausible, false, 'no ceiling means no flag');
    assert.equal(noCeiling.ceilingQty, null);
    const uncounted = audit.itemVariances.find((iv) => iv.productId === 4)! as any;
    assert.equal(uncounted.implausible, false, 'an uncounted item is never flagged implausible');
    assert.equal(
      audit.totalStockOverageCost,
      20 + 30 + 999994 * 5,
      'flagging never changes the money math (2x10 + 1x30 + 999994x5)',
    );
    console.log('  engine flags an over-ceiling count passed');
  }

  const { pg, db } = await makeDb();
  try {
    await seedFoundation(db);
    const { van } = buildServices(db);

    // 2. Settle refuses a partial count: Item B was never counted.
    // The trip stays open and nothing is written anywhere.
    {
      await seedTrip(db, 11);
      await setVanStock(db, [
        { productId: 1, qty: 10 },
        { productId: 2, qty: 5 },
      ]);
      await assert.rejects(
        () =>
          van.settleTrip(
            4,
            TENANT,
            ACCOUNT,
            {
              tripId: 11,
              countedCash: 0,
              unloadRemainingToWarehouse: true,
              endOdometer: 120,
              countedStock: [{ productId: 1, countedQty: 10 }],
            },
            adminAuth,
          ),
        (err: any) => err.code === 'VAN_STOCK_AUDIT_INCOMPLETE' && String(err.message).includes('Item B'),
        'the refusal names the uncounted product',
      );
      assert.equal(await tripStatus(db, 11), 'open', 'the refused settle leaves the trip open');
      assert.equal((await journalEntries(db, 11)).length, 0, 'no settlement journal on a refused settle');
      assert.equal((await ledgerRows(db, 11)).length, 0, 'no ledger row on a refused settle');
      assert.equal(await vanQty(db, 1), 10, 'van stock untouched by the refusal');
      assert.equal(await vanQty(db, 2), 5, 'the uncounted item is untouched');
      assert.equal((await movementRows(db, 11, 'van_stock_shortage')).length, 0);
      assert.equal((await movementRows(db, 11, 'van_stock_overage')).length, 0);
      console.log('  settle refuses a partial count passed');
    }

    // 3. Overage settles with a journal: system 5, counted 7 at cost
    // 10 — the 2 found units are worth 20.00. The trip loaded 10
    // and sold 5, so the physical ceiling is 10 and the counted 7
    // is inside it.
    {
      await seedTrip(db, 12);
      await setVanStock(db, [{ productId: 1, qty: 5 }]);
      await seedMovements(db, 12, [
        { productId: 1, type: 'van_load_in', qty: 10 },
        { productId: 1, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 12,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 1, countedQty: 7 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockOverageAmount, 20, 'the overage cost reaches the caller');
      assert.equal(result.stockVarianceAmount, 0, 'no shortage on an overage settle');
      const entries = await journalEntries(db, 12);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 20, 'the found stock raises inventory');
      assert.equal(
        await journalLeg(db, entryId, 7100, 'credit'),
        20,
        'the overage gain is credited, not silently kept',
      );
      assert.equal(await journalLeg(db, entryId, 1140, 'credit'), 0, 'no shortage credit on an overage');
      assert.equal(await journalLeg(db, entryId, 7100, 'debit'), 0);
      const totals = await journalTotals(db, entryId, 2);
      assert.equal(totals.debit, totals.credit, 'the settlement journal balances');
      assert.equal(totals.debit, 20, 'both sides equal the overage cost');
      assert.equal(await vanQty(db, 1), 7, 'the found units are now system stock');
      const moves = await movementRows(db, 12, 'van_stock_overage');
      assert.equal(moves.length, 1, 'one overage stock movement is recorded');
      assert.equal(Number(moves[0].qty), 2, 'the movement carries the found units');
      const rows = await ledgerRows(db, 12);
      assert.equal(rows.length, 1, 'exactly one ledger row for the overage');
      assert.equal(rows[0].entry_type, 'stock_overage', 'the overage is visible in the rep ledger');
      assert.equal(Number(rows[0].amount), 20);
      assert.equal(rows[0].status, 'settled', 'an overage is a recorded gain, not a claim on the rep');
      assert.equal(await tripStatus(db, 12), 'settled');
      console.log('  overage is journaled, stocked and recorded passed');
    }

    // 4. Shortage unchanged: system 10, counted 8 at cost 5 — the
    // 2 missing units cost 10.00, charged to the rep by supervisor
    // decision (the admin path).
    {
      await seedTrip(db, 13);
      await setVanStock(db, [{ productId: 3, qty: 10 }]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 13,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 3, countedQty: 8 }],
          chargeStockVarianceToRep: true,
          chargeStockVarianceDecidedBySupervisor: true,
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockVarianceAmount, 10, 'the shortage is 2 units at cost 5');
      assert.equal(result.stockOverageAmount, 0, 'no overage on a shortage settle');
      const entries = await journalEntries(db, 13);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1160, 'debit'), 10, 'the shortage is charged to rep custody');
      assert.equal(await journalLeg(db, entryId, 1140, 'credit'), 10, 'inventory is credited for the missing units');
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 0, 'no overage leg on a shortage');
      const totals = await journalTotals(db, entryId, 2);
      assert.equal(totals.debit, totals.credit, 'the shortage journal balances');
      assert.equal(await vanQty(db, 3), 8, 'the missing units leave van stock');
      const rows = await ledgerRows(db, 13);
      assert.equal(rows.length, 1, 'exactly one ledger row for the shortage');
      assert.equal(rows[0].entry_type, 'stock_shortage');
      assert.equal(Number(rows[0].amount), 10);
      assert.equal(rows[0].status, 'pending', 'the shortage stays pending on the rep');
      console.log('  shortage behavior unchanged passed');
    }

    // 5. Full count, zero variance: settles clean — no journal, no
    // ledger rows, van qty unchanged.
    {
      await seedTrip(db, 14);
      await setVanStock(db, [{ productId: 4, qty: 10 }]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 14,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 4, countedQty: 10 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockVarianceAmount, 0);
      assert.equal(result.stockOverageAmount, 0);
      assert.equal((await journalEntries(db, 14)).length, 0, 'a clean settle posts no journal');
      assert.equal((await ledgerRows(db, 14)).length, 0, 'a clean settle writes no ledger row');
      assert.equal(await vanQty(db, 4), 10, 'a clean count leaves stock alone');
      console.log('  full count with zero variance settles clean passed');
    }

    // 6. KWD, 3 book digits: system 10, counted 11 at cost 10.125 —
    // the overage journals at 10.125, not at 2dp. The trip loaded
    // 12 and sold 2, so the physical ceiling is 12 and the counted
    // 11 is inside it.
    {
      await (db as any)
        .updateTable('settings')
        .set({ value: 'KWD' })
        .where('tenant_id', '=', TENANT)
        .where('key', '=', 'currency')
        .execute();
      await (db as any)
        .updateTable('currency_exchange_rates')
        .set({ is_base: false })
        .where('tenant_id', '=', TENANT)
        .execute();
      await (db as any)
        .insertInto('currency_exchange_rates')
        .values({ tenant_id: TENANT, currency_code: 'KWD', exchange_rate: 1, is_base: true })
        .execute();
      await seedTrip(db, 21);
      await setVanStock(db, [{ productId: 5, qty: 10 }]);
      await seedMovements(db, 21, [
        { productId: 5, type: 'van_load_in', qty: 12 },
        { productId: 5, type: 'van_sale', qty: -2, tripRef: true },
      ]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 21,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 5, countedQty: 11 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockOverageAmount, 10.125, 'the overage rounds at 3 book digits');
      const entries = await journalEntries(db, 21);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 10.125, 'inventory debited at book digits');
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 10.125, 'overage gain credited at book digits');
      const totals = await journalTotals(db, entryId, 3);
      assert.equal(totals.debit, totals.credit, 'the KWD journal balances');
      assert.equal(await vanQty(db, 5), 11, 'the found unit is now system stock');
      const rows = await ledgerRows(db, 21);
      assert.equal(rows.length, 1, 'exactly one ledger row for the KWD overage');
      assert.equal(Number(rows[0].amount), 10.125);
      console.log('  KWD overage at book digits passed');
    }

    // 7. Implausible count refused: system 5, ceiling 10 (loaded
    // 10, sold 5), counted 999,999 — the old code booked the
    // phantom units Dr 1140 / Cr 7100. Now the settle refuses
    // 422 VAN_STOCK_COUNT_IMPLAUSIBLE, naming the product and its
    // ceiling, and the trip stays open with nothing written.
    {
      await seedTrip(db, 31);
      await setVanStock(db, [{ productId: 6, qty: 5 }]);
      await seedMovements(db, 31, [
        { productId: 6, type: 'van_load_in', qty: 10 },
        { productId: 6, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      await assert.rejects(
        () =>
          van.settleTrip(
            4,
            TENANT,
            ACCOUNT,
            {
              tripId: 31,
              countedCash: 0,
              unloadRemainingToWarehouse: true,
              endOdometer: 120,
              countedStock: [{ productId: 6, countedQty: 999999 }],
              nightStockApproved: true,
            },
            adminAuth,
          ),
        (err: any) =>
          err.code === 'VAN_STOCK_COUNT_IMPLAUSIBLE' &&
          String(err.message).includes('Item F') &&
          String(err.message).includes('999999') &&
          String(err.message).includes('السقف المادي 10'),
        'the refusal names the product, the counted qty and its ceiling',
      );
      assert.equal(await tripStatus(db, 31), 'open', 'the refused settle leaves the trip open');
      assert.equal((await journalEntries(db, 31)).length, 0, 'no settlement journal on a refused settle');
      assert.equal((await ledgerRows(db, 31)).length, 0, 'no ledger row on a refused settle');
      assert.equal(await vanQty(db, 6), 5, 'van stock untouched by the refusal');
      assert.equal((await movementRows(db, 31, 'van_stock_overage')).length, 0, 'no phantom overage movement');
      console.log('  implausible count refused passed');
    }

    // 8. Boundary: counted exactly at the ceiling settles — system
    // 5, ceiling 10, counted 10 is an overage of 5 at cost 10.
    {
      await seedTrip(db, 32);
      await setVanStock(db, [{ productId: 7, qty: 5 }]);
      await seedMovements(db, 32, [
        { productId: 7, type: 'van_load_in', qty: 10 },
        { productId: 7, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 32,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 7, countedQty: 10 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockOverageAmount, 50, 'the boundary overage is 5 units at cost 10');
      const entries = await journalEntries(db, 32);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 50);
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 50);
      const totals = await journalTotals(db, entryId, 3);
      assert.equal(totals.debit, totals.credit, 'the boundary journal balances');
      assert.equal(await vanQty(db, 7), 10, 'the found units are now system stock');
      const moves = await movementRows(db, 32, 'van_stock_overage');
      assert.equal(moves.length, 1, 'one overage stock movement is recorded');
      assert.equal(Number(moves[0].qty), 5, 'the movement carries the found units');
      const rows = await ledgerRows(db, 32);
      assert.equal(rows.length, 1, 'exactly one ledger row for the overage');
      assert.equal(rows[0].entry_type, 'stock_overage');
      assert.equal(Number(rows[0].amount), 50);
      console.log('  counted at the ceiling settles passed');
    }

    // 9. Ceiling + 1 refused: system 5, ceiling 10, counted 11.
    {
      await seedTrip(db, 33);
      await setVanStock(db, [{ productId: 8, qty: 5 }]);
      await seedMovements(db, 33, [
        { productId: 8, type: 'van_load_in', qty: 10 },
        { productId: 8, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      await assert.rejects(
        () =>
          van.settleTrip(
            4,
            TENANT,
            ACCOUNT,
            {
              tripId: 33,
              countedCash: 0,
              unloadRemainingToWarehouse: false,
              endOdometer: 120,
              countedStock: [{ productId: 8, countedQty: 11 }],
              nightStockApproved: true,
            },
            adminAuth,
          ),
        (err: any) =>
          err.code === 'VAN_STOCK_COUNT_IMPLAUSIBLE' &&
          String(err.message).includes('Item H') &&
          String(err.message).includes('السقف المادي 10'),
        'one unit over the ceiling is refused too',
      );
      assert.equal(await tripStatus(db, 33), 'open', 'the refused settle leaves the trip open');
      assert.equal((await journalEntries(db, 33)).length, 0, 'no settlement journal on a refused settle');
      assert.equal((await ledgerRows(db, 33)).length, 0, 'no ledger row on a refused settle');
      assert.equal(await vanQty(db, 8), 5, 'van stock untouched by the refusal');
      console.log('  ceiling plus one refused passed');
    }

    // 10. Counted with no system row: loaded 4, sold 4 — no
    // van-stock row remains, so the old code silently dropped the
    // counted item entirely. Now it is audited at system 0 against
    // its ceiling 4: 999,999 is refused, 2 settles as an overage.
    {
      await seedTrip(db, 34);
      await setVanStock(db, []);
      await seedMovements(db, 34, [
        { productId: 9, type: 'van_load_in', qty: 4 },
        { productId: 9, type: 'van_sale', qty: -4, tripRef: true },
      ]);
      await assert.rejects(
        () =>
          van.settleTrip(
            4,
            TENANT,
            ACCOUNT,
            {
              tripId: 34,
              countedCash: 0,
              unloadRemainingToWarehouse: false,
              endOdometer: 120,
              countedStock: [{ productId: 9, countedQty: 999999 }],
              nightStockApproved: true,
            },
            adminAuth,
          ),
        (err: any) => err.code === 'VAN_STOCK_COUNT_IMPLAUSIBLE' && String(err.message).includes('Item I'),
        'a phantom count on a zero-system item is refused',
      );
      assert.equal(await tripStatus(db, 34), 'open', 'the refused settle leaves the trip open');
      assert.equal((await journalEntries(db, 34)).length, 0, 'no settlement journal on a refused settle');
      assert.equal(await vanQty(db, 9), 0, 'van stock untouched by the refusal');

      await seedTrip(db, 35);
      await setVanStock(db, []);
      await seedMovements(db, 35, [
        { productId: 9, type: 'van_load_in', qty: 4 },
        { productId: 9, type: 'van_sale', qty: -4, tripRef: true },
      ]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 35,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 9, countedQty: 2 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockOverageAmount, 20, 'the found units are 2 at cost 10');
      const entries = await journalEntries(db, 35);
      assert.equal(entries.length, 1, 'exactly one settlement journal');
      const entryId = Number(entries[0].id);
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 20);
      assert.equal(await journalLeg(db, entryId, 7100, 'credit'), 20);
      assert.equal(await vanQty(db, 9), 2, 'the found units are now system stock');
      const moves = await movementRows(db, 35, 'van_stock_overage');
      assert.equal(moves.length, 1, 'one overage stock movement is recorded');
      assert.equal(Number(moves[0].qty), 2, 'the movement carries the found units');
      console.log('  counted with no system row refused-or-settled passed');
    }

    // 11. Missing opened_at falls back to all movement history:
    // the trip carries no opened_at, so the ceiling reads every
    // movement for the product (this trip's load 10 / sale 5 plus
    // the earlier trip's identical load for the same product) —
    // the fallback can only loosen the ceiling, never refuse a
    // legitimate settle, so counted 7 settles.
    {
      await seedTrip(db, 36, null);
      await setVanStock(db, [{ productId: 6, qty: 5 }]);
      await seedMovements(db, 36, [
        { productId: 6, type: 'van_load_in', qty: 10 },
        { productId: 6, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 36,
          countedCash: 0,
          unloadRemainingToWarehouse: false,
          endOdometer: 120,
          countedStock: [{ productId: 6, countedQty: 7 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      assert.equal(result.stockOverageAmount, 20, 'the overage is 2 units at cost 10');
      assert.equal(await vanQty(db, 6), 7, 'the found units are now system stock');
      console.log('  missing opened_at falls back to all history passed');
    }

    // 11b. Book-empty van, counted units found, unload asked: the
    // unload decision reads the stock AFTER the overage posted, so
    // the 5 found units move to the warehouse and the van ends at
    // zero (before, a pre-count empty book skipped the unload and
    // the found units stayed on the van).
    {
      await (db as any)
        .insertInto('stock_locations')
        .values({
          id: 1,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          branch_id: 1,
          name: 'Warehouse',
          location_type: 'warehouse',
          is_active: true,
        })
        .execute();
      await seedTrip(db, 37);
      await (db as any).updateTable('van_sales_trips').set({ source_warehouse_id: 1 }).where('id', '=', 37).execute();
      await setVanStock(db, []);
      await seedMovements(db, 37, [
        { productId: 9, type: 'van_load_in', qty: 5 },
        { productId: 9, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      const result = await van.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 37,
          countedCash: 0,
          unloadRemainingToWarehouse: true,
          endOdometer: 120,
          countedStock: [{ productId: 9, countedQty: 5 }],
          nightStockApproved: true,
        },
        adminAuth,
      );
      assert.equal(result.status, 'settled');
      const warehouseRow = await (db as any)
        .selectFrom('product_location_stock')
        .select(['qty'])
        .where('product_id', '=', 9)
        .where('location_id', '=', 1)
        .executeTakeFirst();
      assert.equal(Number(warehouseRow?.qty ?? 0), 5, 'the found units are unloaded to the warehouse');
      assert.equal(await vanQty(db, 9), 0, 'the van ends empty after the unload');
      console.log('  book-empty counted units unload passed');
    }

    // 11c. Same book-empty found units kept on the van overnight
    // without approval: the night-stock gate sees the post-count
    // stock and refuses; nothing posts.
    {
      await seedTrip(db, 38);
      await (db as any).updateTable('van_sales_trips').set({ source_warehouse_id: 1 }).where('id', '=', 38).execute();
      await setVanStock(db, []);
      await seedMovements(db, 38, [
        { productId: 9, type: 'van_load_in', qty: 5 },
        { productId: 9, type: 'van_sale', qty: -5, tripRef: true },
      ]);
      await assert.rejects(
        () =>
          van.settleTrip(
            4,
            TENANT,
            ACCOUNT,
            {
              tripId: 38,
              countedCash: 0,
              unloadRemainingToWarehouse: false,
              endOdometer: 120,
              countedStock: [{ productId: 9, countedQty: 5 }],
              nightStockApproved: false,
            },
            adminAuth,
          ),
        (err: any) => err.code === 'NIGHT_STOCK_UNAPPROVED',
        'found units kept overnight need night-stock approval',
      );
      assert.equal(await tripStatus(db, 38), 'open', 'the refused settle leaves the trip open');
      assert.equal(await vanQty(db, 9), 0, 'the refusal rolls the overage stock back');
      console.log('  book-empty found units need night-stock approval passed');
    }

    // 12. Source pins: the refusal, the overage parameter, the
    // explicit uncounted surfacing, the ceiling query and the
    // Min(0) edge defence exist in the production sources.
    {
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const here = __dirname;
      const engineSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/van-trip-reconciliation/van-trip-reconciliation.types.ts'),
        'utf8',
      );
      assert.ok(engineSource.includes('hasUncountedItems'), 'the engine surfaces uncounted items');
      assert.ok(engineSource.includes('uncountedItems'), 'the engine lists the uncounted items');
      assert.ok(engineSource.includes('hasImplausibleCounts'), 'the engine surfaces over-ceiling counts');
      assert.ok(engineSource.includes('implausibleItems'), 'the engine lists the implausible items');
      const vanSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts'),
        'utf8',
      );
      assert.ok(vanSource.includes('VAN_STOCK_AUDIT_INCOMPLETE'), 'settleTrip refuses an incomplete audit');
      assert.ok(vanSource.includes('van_stock_overage'), 'settleTrip adds overage units through a named movement');
      assert.ok(vanSource.includes("entry_type: 'stock_overage'"), 'settleTrip records the overage in the rep ledger');
      assert.ok(vanSource.includes('settleDeferredAudit('), 'settleTrip audits through the single deferred-audit door');
      const ceilingSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-trip-lifecycle/van-stock-count-ceiling.slice.ts'),
        'utf8',
      );
      assert.ok(
        ceilingSource.includes('VAN_STOCK_COUNT_IMPLAUSIBLE'),
        'the shared ceiling audit refuses an over-ceiling count',
      );
      assert.ok(ceilingSource.includes('van_load_in'), 'the ceiling reads the load movements');
      assert.ok(ceilingSource.includes('physicalCountCeiling'), 'the ceiling math is a pure function');
      assert.ok(ceilingSource.includes('opened_at'), 'the ceiling window starts at the trip open');
      const dtoSource = readFileSync(resolve(here, '../../src/modules/delivery-reps/dto/van-trips.dto.ts'), 'utf8');
      const countedStockBlock = dtoSource.slice(dtoSource.indexOf('class CountedStockDto'));
      assert.ok(
        countedStockBlock.slice(0, countedStockBlock.indexOf('}')).includes('@Min(0)'),
        'CountedStockDto rejects a negative counted qty at the edge',
      );
      const vanTypesSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-trip-lifecycle/van-trip-types.ts'),
        'utf8',
      );
      assert.ok(vanTypesSource.includes('ceilingQty'), 'the van stock read carries the ceiling per item');
      const frontendTypesSource = readFileSync(
        resolve(here, '../../../frontend/src/features/delivery-reps/api/van-sales/van-sales-types-a.ts'),
        'utf8',
      );
      assert.ok(frontendTypesSource.includes('ceilingQty'), 'the driver stock item carries the ceiling');
      const adminTypesSource = readFileSync(
        resolve(here, '../../../frontend/src/features/delivery-reps/api/van-sales/van-sales-types-c.ts'),
        'utf8',
      );
      assert.ok(adminTypesSource.includes('ceilingQty'), 'the admin trip details carry the ceiling per item');
      const postingSource = readFileSync(
        resolve(here, '../../src/modules/accounting/accounting-posting.service.ts'),
        'utf8',
      );
      assert.ok(postingSource.includes('stockOverageAmount'), 'postVanTripSettlement takes the overage amount');
      console.log('  source pins passed');
    }

    // 13. Frontend (R10-P0-12): the Confirm button is disabled
    // while any counted qty is above its ceiling, on both settle
    // screens. The ceiling check used to live only in the click
    // handler, so the button stayed styled enabled and refused
    // only after the click; now the same implausible condition
    // gates the disabled prop. A cash shortage alone never
    // disables either Confirm — the shortage settles as a pending
    // custody charge, by design.
    {
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const here = __dirname;
      // Rep screen: exactly one disabled prop (the Confirm
      // Button) — it must carry the implausible condition.
      const repSource = readFileSync(
        resolve(here, '../../../frontend/src/features/delivery-reps/components/van-settle/settle-submit.tsx'),
        'utf8',
      );
      const repDisabled = repSource.slice(repSource.indexOf('disabled={'));
      assert.ok(
        repDisabled.startsWith('disabled={isSubmitting || (!deferStockCount && implausible.length > 0)}'),
        'the rep Confirm button is disabled while a counted stock is implausible',
      );
      assert.ok(
        !repDisabled.slice(0, repDisabled.indexOf('}')).includes('cash'),
        'no cash condition disables the rep Confirm (a shortage settles as custody)',
      );
      // Admin modal: the Cancel button has its own disabled prop,
      // so target the confirm button by its handler.
      const adminSource = readFileSync(
        resolve(here, '../../../frontend/src/features/delivery-reps/components/AdminSettleTripModal.tsx'),
        'utf8',
      );
      const adminConfirm = adminSource.slice(adminSource.indexOf('onClick={handleConfirmSettle}'));
      const adminDisabled = adminConfirm.slice(adminConfirm.indexOf('disabled={'));
      assert.ok(
        adminDisabled.startsWith(
          'disabled={isLoading || !details || settleMutation.isPending || stockSummary.implausibleItems.length > 0}',
        ),
        'the admin Confirm button is disabled while a counted stock is implausible',
      );
      const adminDisabledExpr = adminDisabled.slice(0, adminDisabled.indexOf('}'));
      assert.ok(
        !adminDisabledExpr.includes('cashVariance') && !adminDisabledExpr.includes('countedCash'),
        'no cash condition disables the admin Confirm (a shortage settles as custody)',
      );
      console.log('  Confirm disabled while a counted stock is implausible passed');
    }
  } finally {
    await db.destroy();
  }

  console.log('Van settle count overage tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
