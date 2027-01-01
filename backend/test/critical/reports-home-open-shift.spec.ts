/*
 * INV-HOME-PROFITS-OPEN-SHIFT: the home "today" figures follow the open
 * cashier shift. A clothes client closes at 2am and sells for weeks on
 * one open shift; after the midnight business-day change the home page
 * showed zero after 00:00 because the "today" snapshot kept only rows
 * whose tenant dateKey equals today's key.
 *
 * RULES PINNED HERE, driving the REAL ReportsService.dashboardOverview
 * on PGlite (tenant Africa/Cairo, branch 1 / location 1):
 * 1. An open shift spanning midnight extends "today" back to the shift's
 *    open instant (cashier_shifts.created_at — there is no opened_at
 *    column): a 300 sale from yesterday 22:00 plus 100 + 50 today read
 *    as todaySalesAmount 450, count 3; purchases 70 + 40 read as 110,
 *    count 2; topToday carries the prior-day product (Shirt 400).
 * 2. The 30-day trends stay calendar-day: yesterday's trend point is
 *    300, today's is 150 — the extension never moves a sale's day.
 * 3. A sale from before the shift opened (999, two days ago) is NOT in
 *    "today": the window starts at the shift, not at the dawn of time.
 * 4. A closed shift, or no shift at all, keeps calendar-day behaviour:
 *    todaySalesAmount 150, count 2; purchases 40, count 1.
 * 5. The branch/location filter scopes the shift like the sales: an
 *    open shift on branch 2 does NOT extend a branch-1 view; with no
 *    branch filter the same shift DOES extend (the view covers all
 *    branches then).
 * 6. Pure window rule: null / opened-after-midnight never extends;
 *    opened-before-midnight extends back to the open instant.
 * 7. INV-DASHBOARD-TODAY-EXPENSES-WINDOW: the overview also carries a
 *    today-scoped summary (`todaySummary`) for the figures rendered
 *    under a "today" label. Live case on emad 2026-12-03: a 760.00
 *    expense dated Dec 2 showed as "مصروفات اليوم" on Dec 3 (Dec-3
 *    sales 0.00) because the strip read the 30-day `summary`. With no
 *    open shift, todaySummary holds only today (expenses 60.00,
 *    returns 25.00, net operating profit 45.00) while the 30-day
 *    summary still holds all three days (1,320.00 / 165.00 / -86.00);
 *    with the shift open, the Dec-2 22:00 rows join "today"
 *    (820.00 / 65.00 / -475.00) and the two-days-ago rows stay out.
 * 9. INV-MONEY-4-INDICATORS (4a): the "today" sale issued 00:25 EET
 *    (Dec 2 22:25 UTC) belongs to the tenant day it was issued on.
 *    Live case on emad 2026-12-03: home showed today-sales 1,820/3
 *    while the log held 2,680/4 — the 860 invoice issued 00:25 EET
 *    dropped out of "today" on the UTC-day boundary. The dashboard
 *    and the sales-log summary must agree on it: a sale at 00:25
 *    today (860) plus the 10:00/11:00 sales (100 + 50) plus a 70 sale
 *    read as today 1,080 / 4 on BOTH surfaces, while the yesterday
 *    22:00 sale (300) stays out of both. The sales-log side is the
 *    backend agg_today_* window aggregate on the tenant day, and the
 *    list service passes that same tenant day into summarizeSales so
 *    the helper never falls back to the UTC day.
 * 10. INV-DASHBOARD-TOP-SELLERS-MERGED: the dashboard top-sellers
 *    list shows ONE line per product, like the sales report: the same
 *    product sold under two branches/locations (or in two unit
 *    variants) merges into a single line, qty in base units (the pack
 *    multiplier applied) and total the sum of the line totals. The
 *    merge happens after the branch/location scope filter, so a scoped
 *    view merges only its own rows.
 *
 * Prospective only; PGlite only.
 */

import 'reflect-metadata';
import { GUARD_TAIL_INV } from '../pins';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { dateKey, getBusinessDayBounds } from '../../src/modules/reports/helpers/reports-range.helper';
import {
  buildTodayWindowMeta,
  resolveOpenShiftTodayWindow,
  type DashboardTodayWindowMeta,
} from '../../src/modules/reports/helpers/reports-dashboard.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const AUTH = {
  userId: 1,
  sessionId: 'sess-spec',
  username: 'actor-1',
  role: 'admin',
  permissions: [],
  tenantId: 't1',
  accountId: 'a1',
} as unknown as AuthContext;

const TZ = 'Africa/Cairo';
const HOUR = 60 * 60 * 1000;

type OverviewResult = {
  todayWindow?: DashboardTodayWindowMeta;
  stats: {
    todaySalesAmount: number;
    todaySalesCount: number;
    todayPurchasesAmount: number;
    todayPurchasesCount: number;
  };
  // INV-DASHBOARD-TODAY-EXPENSES-WINDOW: the 30-day range summary and
  // the today-scoped summary, side by side — the spec asserts they
  // differ exactly by the out-of-window rows.
  summary: SummaryShape;
  todaySummary: SummaryShape;
  topToday: Array<{ productId: string; name: string; qty: number; total: number }>;
  trends: { sales: Array<{ key: string; value: number }>; purchases: Array<{ key: string; value: number }> };
};

type SummaryShape = {
  sales: { total: number; netSales: number };
  expenses: { count: number; total: number };
  returns: { count: number; total: number };
  commercial: { grossProfit: number; netOperatingProfit: number };
};

async function overview(db: Kysely<Database>, query: Record<string, unknown>): Promise<OverviewResult> {
  // A fresh service per call: dashboardOverview caches for 30s per
  // instance, and the cases below mutate the shift between calls.
  const service = new ReportsService(db as never);
  return (await service.dashboardOverview(query as never, AUTH)) as unknown as OverviewResult;
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  try {
    await pg.exec(`
      CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, parent_account_id bigint, is_posting boolean DEFAULT true, is_active boolean DEFAULT true);
      CREATE TABLE IF NOT EXISTS van_field_returns (approved_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, refund_method text, total_amount numeric DEFAULT 0, items_json jsonb, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, shift_name text, van_location_id bigint, source_warehouse_id bigint, status text, opened_at timestamptz, closed_at timestamptz, start_odometer numeric DEFAULT 0, end_odometer numeric DEFAULT 0, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, variance numeric DEFAULT 0, settlement_status text, submitted_at timestamptz, business_day text, submitted_per_day_cash text, supervisor_id bigint, settled_by bigint, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean DEFAULT false, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric, subtotal numeric, tax_amount numeric, tax_rate numeric, discount numeric, delivery_fee numeric, delivery_fee_mode text, delivery_rep_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text, paid_amount numeric, tendered_amount numeric, change_amount numeric, store_credit_used numeric, payment_type text, payment_channel text, customer_id bigint, customer_name text, customer_phone text, customer_address text, prices_include_tax boolean, note text, table_number text, order_type text, delivery_status text, collection_status text, van_trip_id bigint, sale_origin text);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, supplier_id bigint);
      CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, amount numeric, is_active boolean, service_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, amount numeric, expense_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE stock_movements (id bigint PRIMARY KEY, tenant_id text, total_cost numeric, movement_type text, reason text, created_at timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, return_type text, doc_no text, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, invoice_id bigint, refund_allocations jsonb, settlement_mode text, refund_method text);
      CREATE TABLE return_items (id bigint PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, qty numeric, allocated_tax numeric, cost_price numeric, created_at timestamptz);
      CREATE TABLE treasury_transactions (id bigint PRIMARY KEY, tenant_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE sale_items (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric, net_line_total numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, price_type text, modifiers jsonb, serials jsonb);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, retail_price numeric, stock_qty numeric, min_stock_qty numeric, cost_price numeric, is_active boolean, category_id bigint, supplier_id bigint);
      CREATE TABLE customers (balance numeric DEFAULT 0, id bigint PRIMARY KEY, tenant_id text, name text, phone text, address text, is_active boolean, credit_limit numeric, metadata text, customer_type text);
      CREATE TABLE suppliers (balance numeric DEFAULT 0, id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean);
      CREATE TABLE customer_ledger (id bigint PRIMARY KEY, tenant_id text, customer_id bigint, amount numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE supplier_ledger (id bigint PRIMARY KEY, tenant_id text, supplier_id bigint, amount numeric);
      CREATE TABLE product_offers (id bigint PRIMARY KEY, tenant_id text, is_active boolean, start_date date, end_date date);
      CREATE TABLE sale_payments (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, amount numeric, payment_channel text);
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, account_id text, opened_by bigint, status text, branch_id bigint, location_id bigint, created_at timestamptz, closed_at timestamptz, closed_by bigint, expected_cash numeric, counted_cash numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE stock_locations (branch_id bigint, id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, phone text, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
    `);

    // All instants derive from Cairo midnight today, so the spec holds
    // at any run hour and across the Cairo DST change: todayStart - 2h
    // is always yesterday 22:00 Cairo, todayStart + 10h today 10:00.
    const todayStart = getBusinessDayBounds(new Date(), TZ).start;
    const shiftOpenedAt = new Date(todayStart.getTime() - 3 * HOUR);
    const saleAAt = new Date(todayStart.getTime() - 2 * HOUR);
    const saleBAt = new Date(todayStart.getTime() + 10 * HOUR);
    const saleCAt = new Date(todayStart.getTime() + 11 * HOUR);
    const saleDAt = new Date(todayStart.getTime() - 26 * HOUR);
    const todayKey = dateKey(todayStart, TZ);
    const yesterdayKey = dateKey(saleAAt, TZ);
    const twoDaysAgoKey = dateKey(saleDAt, TZ);
    assert.notEqual(yesterdayKey, todayKey);
    assert.notEqual(twoDaysAgoKey, yesterdayKey);

    await pg.query(
      `INSERT INTO settings (tenant_id, key, value) VALUES ('t1', 'timezone', '"${TZ}"'), ('t1', 'currency', 'EGP')`,
    );
    await pg.query(
      `INSERT INTO products (id, tenant_id, name, retail_price, stock_qty, min_stock_qty, cost_price, is_active) VALUES (1, 't1', 'Shirt', 30, 10, 2, 10, true)`,
    );
    await pg.query(`
      INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_fee_mode, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id) VALUES
        (1, 't1', 'a1', 300, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleAAt.toISOString()}', 'posted', 300, 0, 'cash', 'cash', NULL),
        (2, 't1', 'a1', 100, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleBAt.toISOString()}', 'posted', 100, 0, 'cash', 'cash', NULL),
        (3, 't1', 'a1', 50, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleCAt.toISOString()}', 'posted', 50, 0, 'cash', 'cash', NULL),
        (4, 't1', 'a1', 999, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleDAt.toISOString()}', 'posted', 999, 0, 'cash', 'cash', NULL)
    `);
    await pg.query(`
      INSERT INTO purchases (id, tenant_id, total, status, branch_id, location_id, created_by, created_at, supplier_id) VALUES
        (1, 't1', 70, 'posted', 1, 1, 1, '${saleAAt.toISOString()}', NULL),
        (2, 't1', 40, 'posted', 1, 1, 1, '${saleBAt.toISOString()}', NULL)
    `);
    await pg.query(`
      INSERT INTO sale_items (id, tenant_id, sale_id, product_id, product_name, qty, line_total, cost_price, unit_multiplier) VALUES
        (1, 't1', 1, 1, 'Shirt', 2, 300, 10, 1),
        (2, 't1', 2, 1, 'Shirt', 1, 100, 10, 1),
        (3, 't1', 3, 2, 'Pants', 1, 50, 10, 1),
        (4, 't1', 4, 1, 'Shirt', 1, 999, 10, 1)
    `);
    // INV-DASHBOARD-TODAY-EXPENSES-WINDOW: the live emad shape — a
    // 760.00 expense (and a 40.00 sale return) dated yesterday 22:00,
    // a 60.00 expense (25.00 return) today, and a 500.00 expense
    // (100.00 return) two days ago. No return_items rows, so returned
    // COGS stays 0 and the hand-computed profits below hold exactly.
    await pg.query(`
      INSERT INTO expenses (id, tenant_id, amount, expense_date, branch_id, location_id, created_by) VALUES
        (1, 't1', 760, '${saleAAt.toISOString()}', 1, 1, 1),
        (2, 't1', 60, '${saleBAt.toISOString()}', 1, 1, 1),
        (3, 't1', 500, '${saleDAt.toISOString()}', 1, 1, 1)
    `);
    await pg.query(`
      INSERT INTO return_documents (id, tenant_id, return_type, total, branch_id, location_id, created_by, created_at, invoice_id, refund_allocations) VALUES
        (1, 't1', 'sale', 40, 1, 1, 1, '${saleAAt.toISOString()}', 1, NULL),
        (2, 't1', 'sale', 25, 1, 1, 1, '${saleBAt.toISOString()}', 2, NULL),
        (3, 't1', 'sale', 100, 1, 1, 1, '${saleDAt.toISOString()}', 4, NULL)
    `);

    // 1. Open shift spanning midnight: "today" reaches back to the shift.
    await pg.query(
      `INSERT INTO cashier_shifts (id, tenant_id, account_id, opened_by, status, branch_id, location_id, created_at, closed_at, closed_by, expected_cash, counted_cash) VALUES (1, 't1', 'a1', 1, 'open', 1, 1, '${shiftOpenedAt.toISOString()}', NULL, NULL, NULL, NULL)`,
    );
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.stats.todaySalesAmount, 450, '300 (yesterday 22:00, in shift) + 100 + 50');
      assert.equal(result.stats.todaySalesCount, 3);
      assert.equal(
        result.todayWindow?.extendedByOpenShift,
        true,
        'open shift spanning midnight must flag extendedByOpenShift',
      );
      assert.equal(result.todayWindow?.openShiftOpenedAt, shiftOpenedAt.toISOString());
      // The shift opened yesterday 21:00 Cairo, so its age at run time
      // is 3h..27h depending on the wall-clock hour: before 21:00 today
      // it is a normal overnight shift, after 21:00 it really is >= 24h
      // old and stale. Pin consistency with the reported age instead of
      // assuming the run hour (the exact 24h threshold is pinned by the
      // pure-rule cases in section 5).
      assert.ok((result.todayWindow?.openShiftAgeHours ?? 0) >= 3, 'age counts from yesterday 21:00');
      assert.equal(
        result.todayWindow?.isStaleOpenShift,
        (result.todayWindow?.openShiftAgeHours ?? 0) >= 24,
        'stale exactly when the open shift is >= 24h old',
      );
      assert.equal(result.stats.todayPurchasesAmount, 110, '70 (yesterday, in shift) + 40');
      assert.equal(result.stats.todayPurchasesCount, 2);
      assert.equal(result.topToday[0]?.name, 'Shirt');
      assert.equal(result.topToday[0]?.total, 400, '300 prior-day + 100 today');
      assert.equal(result.topToday[0]?.qty, 3);
      assert.ok(result.topToday.some((row) => row.name === 'Pants' && row.total === 50));
      // Trends stay calendar-day: the extension never moves a sale's day.
      assert.equal(result.trends.sales.find((p) => p.key === yesterdayKey)?.value, 300);
      assert.equal(result.trends.sales.find((p) => p.key === todayKey)?.value, 150);
      assert.equal(result.trends.sales.find((p) => p.key === twoDaysAgoKey)?.value, 999);
      assert.equal(result.trends.purchases.find((p) => p.key === yesterdayKey)?.value, 70);
      assert.equal(result.trends.purchases.find((p) => p.key === todayKey)?.value, 40);
      console.log(
        '1. open shift spanning midnight extends today (450 / 3, purchases 110 / 2), trends stay calendar-day, passed',
      );
    }

    // 2. The same shift closed: calendar-day behaviour returns.
    await pg.query(`UPDATE cashier_shifts SET status = 'closed', closed_at = NOW(), closed_by = 1 WHERE id = 1`);
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.stats.todaySalesAmount, 150);
      assert.equal(result.stats.todaySalesCount, 2);
      assert.equal(result.todayWindow?.extendedByOpenShift, false, 'closed shift must not flag extendedByOpenShift');
      assert.equal(result.todayWindow?.openShiftOpenedAt, null);
      assert.equal(result.todayWindow?.isStaleOpenShift, false);
      assert.equal(result.stats.todayPurchasesAmount, 40);
      assert.equal(result.stats.todayPurchasesCount, 1);
      assert.equal(result.topToday[0]?.name, 'Shirt');
      assert.equal(result.topToday[0]?.total, 100);
      console.log('2. closed shift keeps calendar-day figures (150 / 2, purchases 40 / 1), passed');
    }

    // 3. No shift at all: same calendar-day figures.
    await pg.query(`DELETE FROM cashier_shifts WHERE id = 1`);
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.stats.todaySalesAmount, 150);
      assert.equal(result.stats.todaySalesCount, 2);
      assert.equal(result.todayWindow?.extendedByOpenShift, false, 'closed shift must not flag extendedByOpenShift');
      assert.equal(result.todayWindow?.openShiftOpenedAt, null);
      assert.equal(result.todayWindow?.isStaleOpenShift, false);
      assert.equal(result.stats.todayPurchasesAmount, 40);
      assert.equal(result.stats.todayPurchasesCount, 1);
      console.log('3. no shift keeps calendar-day figures, passed');
    }

    // 7. INV-DASHBOARD-TODAY-EXPENSES-WINDOW (no shift): the today
    // figures exclude yesterday. Live shape: the Dec-2 760.00 expense
    // must NOT appear in todaySummary on Dec 3, and neither must the
    // Dec-2 40.00 return. Today only: expenses 60.00, returns 25.00,
    // sales 150.00, net sales 125.00 (150 - 25), COGS 20.00 (two
    // today items at cost 10 each), gross profit 105.00, net
    // operating profit 45.00 (105 - 60). The 30-day summary still
    // holds all three days: expenses 1,320.00, returns 165.00, sales
    // 1,449.00, net sales 1,284.00, COGS 50.00, gross 1,234.00, net
    // operating profit -86.00 (1,234 - 1,320).
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.todaySummary.sales.total, 150);
      assert.equal(result.todaySummary.sales.netSales, 125);
      assert.equal(result.todaySummary.expenses.count, 1);
      assert.equal(result.todaySummary.expenses.total, 60);
      assert.equal(result.todaySummary.returns.count, 1);
      assert.equal(result.todaySummary.returns.total, 25);
      assert.equal(result.todaySummary.commercial.grossProfit, 105);
      assert.equal(result.todaySummary.commercial.netOperatingProfit, 45);
      assert.equal(result.summary.sales.total, 1449);
      assert.equal(result.summary.sales.netSales, 1284);
      assert.equal(result.summary.expenses.count, 3);
      assert.equal(result.summary.expenses.total, 1320);
      assert.equal(result.summary.returns.count, 3);
      assert.equal(result.summary.returns.total, 165);
      assert.equal(result.summary.commercial.grossProfit, 1234);
      assert.equal(result.summary.commercial.netOperatingProfit, -86);
      console.log(
        '7. todaySummary excludes yesterday (60 / 25 / +45) while the 30-day summary keeps all three days (1320 / 165 / -86), passed',
      );
    }

    // 9. INV-MONEY-4-INDICATORS (4a): the 00:25 EET sale belongs to
    // today on BOTH surfaces. No shift is open here (case 3 deleted
    // it), so the dashboard keeps calendar-day behaviour and the two
    // surfaces must agree exactly: 860 (00:25) + 100 + 50 + 70 read
    // as today 1,080 / 4 on the dashboard AND in the sales-log
    // summary, while the yesterday-22:00 sale (300) stays out of
    // both. Under UTC bucketing the 00:25 sale would fall on
    // yesterday and both would read 220 / 3 — the live emad shape
    // (home 1,820/3 vs log 2,680/4, one 860 invoice missing).
    await pg.query(`INSERT INTO branches (id, tenant_id, name) VALUES (1, 't1', 'Main')`);
    await pg.query(`INSERT INTO stock_locations (id, tenant_id, name) VALUES (1, 't1', 'Main')`);
    await pg.query(`INSERT INTO users (id, tenant_id, username, phone) VALUES (1, 't1', 'actor-1', '01000000001')`);
    {
      const saleEAt = new Date(todayStart.getTime() + 25 * 60 * 1000);
      const saleFAt = new Date(todayStart.getTime() + 12 * HOUR);
      await pg.query(`
        INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_fee_mode, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id) VALUES
          (5, 't1', 'a1', 860, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleEAt.toISOString()}', 'posted', 860, 0, 'cash', 'cash', NULL),
          (6, 't1', 'a1', 70, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleFAt.toISOString()}', 'posted', 70, 0, 'cash', 'cash', NULL)
      `);
      const dashboard = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(dashboard.stats.todaySalesAmount, 1080, '860 (00:25) + 100 + 50 + 70');
      assert.equal(dashboard.stats.todaySalesCount, 4);
      // The sales log reads the same tenant day through the backend
      // agg_today_* aggregates (the list service passes the tenant
      // day into summarizeSales, so the helper never UTC-buckets).
      // The stub authorizer only needs assertCanViewSales; the auth
      // carries the 'reports' permission the real authorizer wants.
      const salesService = new SalesQueryService(db as never, { assertCanViewSales: () => {} } as never);
      const listed = (await salesService.listSales({}, { ...AUTH, permissions: ['reports'] } as never)) as unknown as {
        summary: { todaySalesTotal: number; todaySalesCount: number; totalSales: number };
      };
      assert.equal(listed.summary.todaySalesCount, 4, 'the 00:25 sale counts in the log today');
      assert.equal(listed.summary.todaySalesTotal, 1080);
      assert.equal(listed.summary.totalSales, 2379, 'all six rows: 300 + 100 + 50 + 999 + 860 + 70');
      assert.equal(
        listed.summary.todaySalesTotal,
        dashboard.stats.todaySalesAmount,
        'home and log agree on today to the piastre',
      );
      console.log('9. 00:25 EET sale counts in today on both surfaces (1,080 / 4, home == log), passed');
    }

    // 4. An open shift on another branch does NOT extend a branch-1 view;
    //    with no branch filter the same shift DOES extend (whole-tenant view).
    await pg.query(
      `INSERT INTO cashier_shifts (id, tenant_id, account_id, opened_by, status, branch_id, location_id, created_at, closed_at, closed_by, expected_cash, counted_cash) VALUES (2, 't1', 'a1', 1, 'open', 2, 1, '${shiftOpenedAt.toISOString()}', NULL, NULL, NULL, NULL)`,
    );
    {
      // Case 9's rows (860 + 70 today) are in the table now, so the
      // scoped calendar-day figure is 1,080 / 4, not 150 / 2.
      const scoped = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(scoped.stats.todaySalesAmount, 1080, 'branch-2 shift must not extend a branch-1 view');
      assert.equal(scoped.stats.todaySalesCount, 4);
      const unscoped = await overview(db, {});
      assert.equal(
        unscoped.stats.todaySalesAmount,
        1380,
        'no branch filter: the open shift extends the whole-tenant view',
      );
      assert.equal(unscoped.stats.todaySalesCount, 5);
      console.log('4. other-branch shift does not extend a scoped view but extends the unscoped view, passed');
    }

    // 8. INV-DASHBOARD-TODAY-EXPENSES-WINDOW (open shift, branch 1):
    // the shift extension applies to the today summary exactly like it
    // applies to the sales figures. Yesterday 22:00 is inside the
    // shift, so todaySummary takes the 760.00 expense and the 40.00
    // return: expenses 820.00, returns 65.00, sales 1,380.00 (case 9's
    // 860 + 70 join the 450), net sales 1,315.00 (1,380 - 65), COGS
    // 40.00 (case 9's sales carry no items), gross 1,275.00, net
    // operating profit 455.00 (1,275 - 820). Two days ago stays out
    // of both windows; the 30-day summary moved only by case 9's
    // +930 sales (expenses 1,320 / returns 165 unchanged, net
    // operating profit 844.00).
    await pg.query(
      `INSERT INTO cashier_shifts (id, tenant_id, account_id, opened_by, status, branch_id, location_id, created_at, closed_at, closed_by, expected_cash, counted_cash) VALUES (3, 't1', 'a1', 1, 'open', 1, 1, '${shiftOpenedAt.toISOString()}', NULL, NULL, NULL, NULL)`,
    );
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.stats.todaySalesAmount, 1380);
      assert.equal(result.todaySummary.sales.total, 1380);
      assert.equal(result.todaySummary.sales.netSales, 1315);
      assert.equal(result.todaySummary.expenses.count, 2);
      assert.equal(result.todaySummary.expenses.total, 820);
      assert.equal(result.todaySummary.returns.count, 2);
      assert.equal(result.todaySummary.returns.total, 65);
      assert.equal(result.todaySummary.commercial.grossProfit, 1275);
      assert.equal(result.todaySummary.commercial.netOperatingProfit, 455);
      assert.equal(result.summary.expenses.total, 1320);
      assert.equal(result.summary.returns.total, 165);
      assert.equal(result.summary.commercial.netOperatingProfit, 844);
      console.log(
        '8. open shift extends todaySummary to the shift (820 / 65 / +455), two-days-ago rows stay out, 30-day net +844, passed',
      );
    }

    // 10. INV-DASHBOARD-TOP-SELLERS-MERGED: the same product sold
    // under two branches/locations, in two unit variants, merges into
    // ONE topToday line with qty in base units and summed total.
    // Sugar: 2 cartons x24 on branch 1 (480) + 3 pieces on branch 2
    // (90) read as one line, qty 48 + 3 = 51, total 570. Shirt also
    // sells on branch 2 (120), so its branch-1 line (300 + 100) merges
    // with it: one line, qty 4, total 520. The unscoped view sees all
    // of it; each scoped view merges only its own rows.
    await pg.query(
      `INSERT INTO products (id, tenant_id, name, retail_price, stock_qty, min_stock_qty, cost_price, is_active) VALUES (3, 't1', 'Sugar', 20, 100, 2, 10, true)`,
    );
    await pg.query(`
      INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_fee_mode, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id) VALUES
        (7, 't1', 'a1', 480, 0, 0, 0, NULL, NULL, 1, 1, 1, '${saleBAt.toISOString()}', 'posted', 480, 0, 'cash', 'cash', NULL),
        (8, 't1', 'a1', 210, 0, 0, 0, NULL, NULL, 2, 1, 1, '${saleCAt.toISOString()}', 'posted', 210, 0, 'cash', 'cash', NULL)
    `);
    await pg.query(`
      INSERT INTO sale_items (id, tenant_id, sale_id, product_id, product_name, qty, line_total, cost_price, unit_multiplier) VALUES
        (5, 't1', 7, 3, 'Sugar', 2, 480, 10, 24),
        (6, 't1', 8, 3, 'Sugar', 3, 90, 10, 1),
        (7, 't1', 8, 1, 'Shirt', 1, 120, 10, 1)
    `);
    {
      const unscoped = await overview(db, {});
      const sugar = unscoped.topToday.filter((row) => row.name === 'Sugar');
      assert.equal(sugar.length, 1, 'Sugar sold on two branches must appear once');
      assert.equal(sugar[0]?.qty, 51, '2 cartons x24 + 3 pieces = 51 base units');
      assert.equal(sugar[0]?.total, 570, '480 + 90');
      const shirt = unscoped.topToday.filter((row) => row.name === 'Shirt');
      assert.equal(shirt.length, 1, 'Shirt sold on two branches must appear once');
      assert.equal(shirt[0]?.qty, 4, '2 + 1 (branch 1) + 1 (branch 2)');
      assert.equal(shirt[0]?.total, 520, '300 + 100 + 120');
      assert.equal(unscoped.topToday[0]?.name, 'Sugar', 'merged Sugar (570) outranks merged Shirt (520)');
      assert.equal(unscoped.topToday.length, 3, 'Sugar, Shirt, Pants — no duplicate lines');

      const branch1 = await overview(db, { branchId: 1, locationId: 1 });
      const sugar1 = branch1.topToday.filter((row) => row.name === 'Sugar');
      assert.equal(sugar1.length, 1);
      assert.equal(sugar1[0]?.qty, 48, 'branch-1 view merges only its own rows: 2 cartons x24');
      assert.equal(sugar1[0]?.total, 480);
      const shirt1 = branch1.topToday.filter((row) => row.name === 'Shirt');
      assert.equal(shirt1.length, 1);
      assert.equal(shirt1[0]?.qty, 3);
      assert.equal(shirt1[0]?.total, 400);

      const branch2 = await overview(db, { branchId: 2, locationId: 1 });
      const sugar2 = branch2.topToday.filter((row) => row.name === 'Sugar');
      assert.equal(sugar2.length, 1);
      assert.equal(sugar2[0]?.qty, 3);
      assert.equal(sugar2[0]?.total, 90);
      const shirt2 = branch2.topToday.filter((row) => row.name === 'Shirt');
      assert.equal(shirt2.length, 1);
      assert.equal(shirt2[0]?.qty, 1);
      assert.equal(shirt2[0]?.total, 120);
      console.log(
        '10. same product on two branches merges into one topToday line (Sugar 51 / 570, Shirt 4 / 520), scoped views merge only their own rows, passed',
      );
    }

    // 11. The invariant entry exists exactly once, and the guard tail
    // holds the newest id exactly once (literal names, never
    // interpolated, so the next repin can replace them).
    {
      const NEW_INV = 'INV-DASHBOARD-TOP-SELLERS-MERGED';
      const invariants = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
      const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
      assert.equal(invCount, 1, `${NEW_INV} must appear exactly once in ARCHITECTURE_INVARIANTS.md`);
      const guard = fs.readFileSync(path.join(__dirname, 'architecture-guard.spec.ts'), 'utf8');
      const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
      assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
      assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');
      console.log('11. invariant entry and guard tail pin the new INV exactly once, passed');
    }

    // 5. Pure window rule.
    {
      const bounds = getBusinessDayBounds(new Date(), TZ);
      assert.deepEqual(resolveOpenShiftTodayWindow(bounds, null), {
        start: bounds.start,
        end: bounds.end,
        extended: false,
      });
      assert.deepEqual(
        resolveOpenShiftTodayWindow(bounds, new Date(bounds.start.getTime() + HOUR)),
        { start: bounds.start, end: bounds.end, extended: false },
        'a shift opened after midnight does not extend',
      );
      const opened = new Date(bounds.start.getTime() - 3 * HOUR);
      assert.deepEqual(resolveOpenShiftTodayWindow(bounds, opened), { start: opened, end: bounds.end, extended: true });
      const nowRef = new Date(bounds.start.getTime() + 12 * HOUR);
      const overnightMeta = buildTodayWindowMeta({ start: opened, end: bounds.end, extended: true }, nowRef);
      assert.equal(overnightMeta.extendedByOpenShift, true);
      assert.equal(overnightMeta.openShiftAgeHours, 15);
      assert.equal(overnightMeta.isStaleOpenShift, false);
      const staleOpened = new Date(nowRef.getTime() - 33 * 24 * HOUR);
      const staleMeta = buildTodayWindowMeta({ start: staleOpened, end: bounds.end, extended: true }, nowRef);
      assert.equal(staleMeta.extendedByOpenShift, true);
      assert.equal(staleMeta.openShiftOpenedAt, staleOpened.toISOString());
      assert.equal(staleMeta.openShiftAgeHours, 33 * 24);
      assert.equal(staleMeta.isStaleOpenShift, true);
      console.log('5. pure window rule + open-shift metadata (null / overnight / stale >= 24h), passed');
    }

    // 6. This spec is wired into both critical lists, in identical order
    // (the purchases-writer spec is the last entry).
    {
      const specs = JSON.parse(fs.readFileSync(path.join(__dirname, '../../scripts/critical-specs.json'), 'utf8'))
        .specs as string[];
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
      const serial = String(pkg.scripts['test:critical:serial']);
      const chain = serial.split(' ').filter((t: string) => t.endsWith('.spec.ts'));
      assert.equal(specs.length, chain.length);
      assert.deepEqual(chain, specs);
      assert.ok(specs.includes('test/critical/reports-home-open-shift.spec.ts'));
      console.log('6. evidence spec wired into both critical lists (identical order), passed');
    }

    console.log('reports-home-open-shift: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
