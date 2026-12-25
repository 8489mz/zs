/*
 * Package 3 — Reporting & GL Parity Integration Spec (PGlite).
 *
 * Proves all 6 operational/accounting reporting parity guarantees + tenant-timezone alignment:
 * 1. Cancelled expenses (cancelled_at IS NOT NULL) are excluded from all operational reports
 *    (reportSummary, DailyCommercialRollup, employeeSummary, ManagerDashboard, OwnerAlerts,
 *    AiCopilotAsk, ImportProfitReport, DynamicPivot expenses, VanTargets paid commissions).
 * 2. GET /api/sales (SalesQueryService.listSales) excludes non-posted/cancelled invoices from
 *    summary totals and splits cash/instapay/credit tenders from sale_payments.
 * 3. employeeSummary ignores purchase returns (return_type = 'purchase'), and DynamicPivotService
 *    joins product_categories cleanly (sales + inventory), deducts approved van_field_returns,
 *    and reads sale_payments.
 * 4. VatDeclarationService deducts approved van_field_returns by exact GL-posted VAT without
 *    overlapping return_documents; VanTargetsService deducts sale return_documents + approved
 *    van_field_returns before target/commission calculation.
 * 5. AccountingReportsService.getCashMovement + getFinancialSummary include all is_cash_bank=true
 *    accounts (e.g. 1111 Safe, 1125 Sub-Bank), not only hardcoded 1110/1120.
 * 6. reportSummary, netProfitReport, salesPurchasesSeries, and ManagerDashboard exclude
 *    freelance_courier delivery_fee (2115) and tip_amount (2147) from netSales/profit while
 *    keeping store_fleet delivery_fee (4200) as revenue.
 * 7. Tenant-timezone cutoff alignment across TrialBalanceService, BalanceSheetService, and
 *    AccountingReportsService.getFinancialSummary (00:30 Cairo Oct 1 = 22:30Z Sep 30 lands on Oct 1).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Logger } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { DailyCommercialRollupService } from '../../src/modules/reports/services/daily-commercial-rollup.service';
import { DynamicPivotService } from '../../src/modules/reports/services/dynamic-pivot.service';
import { ManagerDashboardService } from '../../src/modules/manager-actions/manager-dashboard.service';
import { OwnerAlertQueriesService } from '../../src/core/owner-alerts/services/owner-alert-queries.service';
import { OwnerAlertReportQueriesService } from '../../src/core/owner-alerts/services/owner-alert-report-queries.service';
import { AiCopilotAsk } from '../../src/modules/ai-copilot/ai-copilot/ai-copilot-ask';
import { ImportProfitReportService } from '../../src/modules/import-sales/services/import-profit-report.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { VatDeclarationService } from '../../src/modules/tax-integration/services/vat-declaration/vat-declaration.service';
import { VanTargetsService } from '../../src/modules/delivery-reps/services/van-targets.service';
import { AccountingReportsService } from '../../src/modules/accounting/services/accounting-reports.service';
import { TrialBalanceService } from '../../src/modules/accounting/services/trial-balance.service';
import { BalanceSheetService } from '../../src/modules/accounting/services/balance-sheet.service';
import { roundMoney, type MoneyDigits } from '../../src/modules/accounting/engines/money-minor-units.engine';

const TENANT = 't-pack3';
const ACCOUNT = 'a-pack3';
const AUTH = {
  userId: 1,
  sessionId: 'pack3',
  username: 'admin',
  role: 'admin',
  permissions: ['reports', 'sales', 'accounting', 'deliveryReps'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

function makeAccountingReportsService(db: Kysely<Database>): AccountingReportsService {
  return new AccountingReportsService({
    db,
    assertAccountingAccess: () => {},
    inCodes: (code, codes) => codes.includes(code),
    mapPeriod: (from, to) => ({ from: from ?? null, to: to ?? null }),
    tenantPredicate: (auth, alias) => {
      const tid = String(auth.tenantId || TENANT);
      return alias ? sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${tid}` : sql<boolean>`tenant_id = ${tid}`;
    },
    toMoney: (value: unknown, digits: MoneyDigits) => {
      const n = Number(value || 0);
      return Number.isFinite(n) ? roundMoney(n, digits) : 0;
    },
  });
}

async function testCancelledExpensesExclusion(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    const now = new Date();
    const todayIso = now.toISOString();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const startOfDay = new Date(now.getTime() - 3_600_000).toISOString();
    const fromIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const toIso = new Date(now.getTime() + 24 * 3_600_000).toISOString();

    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, location_type text, branch_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE IF NOT EXISTS customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, total_amount numeric DEFAULT 0, items_json jsonb, approved_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, status text, source_type text, entry_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, account_id bigint, journal_entry_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, display_name text, role text, is_active boolean DEFAULT true, last_login_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_active boolean DEFAULT true, address text, metadata text, customer_type text);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, phone text, balance numeric DEFAULT 0, is_active boolean DEFAULT true);
      CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, category_id bigint, stock_qty numeric DEFAULT 0, min_stock_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, is_active boolean DEFAULT true);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, tax_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, payment_type text, payment_channel text, delivery_rep_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text, prices_include_tax boolean DEFAULT false, note text);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, qty numeric, line_total numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric DEFAULT 0, unit_multiplier numeric DEFAULT 1);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text, note text);
      CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric DEFAULT 0, branch_id bigint, location_id bigint, created_by bigint, service_date timestamptz, is_active boolean DEFAULT true);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, account_id text, title text, note text, amount numeric, cash_source text DEFAULT 'cash_drawer', branch_id bigint, location_id bigint, created_by bigint, expense_date timestamptz, created_at timestamptz, cancelled_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, total_cost numeric, movement_type text, reason text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, invoice_id bigint, return_type text, total numeric, refund_method text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, note text);
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, product_name text, qty numeric, cost_price numeric, allocated_tax numeric, line_total numeric DEFAULT 0);
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, action text, details text, created_by bigint, created_at timestamptz);
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, doc_no text, opened_by bigint, opening_cash numeric DEFAULT 0, opening_note text, status text, variance numeric DEFAULT 0, created_at timestamptz, closed_at timestamptz);
      CREATE TABLE daily_commercial_rollups (id bigserial PRIMARY KEY, tenant_id text, rollup_date date, branch_id bigint, branch_key int, sales_count int, sales_total numeric, cash_sales_total numeric, credit_sales_total numeric, cogs_total numeric, gross_profit numeric, returns_count int, returns_total numeric, expenses_total numeric, net_profit numeric, updated_at timestamptz);
      CREATE UNIQUE INDEX uq_rollup_pack3 ON daily_commercial_rollups (tenant_id, rollup_date, branch_key);
      CREATE TABLE customer_installments (id bigserial PRIMARY KEY, tenant_id text, status text, amount numeric, paid_amount numeric, due_date timestamptz);
      CREATE TABLE import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE import_partners (id text PRIMARY KEY, tenant_id text, name text, profit_share_percentage numeric, withdrawn_profit numeric);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, phone text, vehicle_plate text, rep_type text, is_active boolean DEFAULT true, branch_id bigint, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, period_month text, target_amount numeric, collection_target numeric, visits_target numeric);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, van_location_id bigint, cash_collected numeric DEFAULT 0, opened_at timestamptz);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, visited_at timestamptz);
      CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, check_in_at timestamptz);
      CREATE TABLE hr_holidays (id bigserial PRIMARY KEY, tenant_id text, start_date date, end_date date);
    `);

    const anyDb = db as any;
    await anyDb
      .insertInto('settings')
      .values([
        { tenant_id: TENANT, key: 'currency', value: '"EGP"' },
        { tenant_id: TENANT, key: 'timezone', value: '"UTC"' },
      ])
      .execute();
    await anyDb
      .insertInto('currency_exchange_rates')
      .values({ tenant_id: TENANT, currency_code: 'EGP', is_base: true, exchange_rate: 1 })
      .execute();
    await anyDb
      .insertInto('users')
      .values({ id: 1, tenant_id: TENANT, username: 'admin', display_name: 'Admin', role: 'admin' })
      .execute();
    await anyDb
      .insertInto('cashier_shifts')
      .values({
        id: 1,
        tenant_id: TENANT,
        doc_no: 'CS-1',
        opened_by: 1,
        opening_cash: 500,
        status: 'open',
        created_at: startOfDay,
      })
      .execute();
    await anyDb
      .insertInto('delivery_representatives')
      .values({ id: 1, tenant_id: TENANT, name: 'Rep A', is_active: true })
      .execute();
    await anyDb
      .insertInto('delivery_rep_targets')
      .values({ tenant_id: TENANT, rep_id: 1, period_month: monthKey, target_amount: 1000 })
      .execute();
    await anyDb
      .insertInto('sales')
      .values({
        id: 1,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'S-1',
        total: 1000,
        subtotal: 1000,
        paid_amount: 1000,
        payment_type: 'cash',
        payment_channel: 'cash',
        delivery_rep_id: 1,
        created_by: 1,
        created_at: todayIso,
        status: 'posted',
      })
      .execute();
    // Active expense (120) + cancelled expense (400) + active commission (10) + cancelled commission (90)
    await anyDb
      .insertInto('expenses')
      .values([
        {
          id: 1,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          title: 'كهرباء',
          note: 'active',
          amount: 120,
          cash_source: 'cash_drawer',
          created_by: 1,
          expense_date: todayIso,
          created_at: todayIso,
          cancelled_at: null,
        },
        {
          id: 2,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          title: 'مصروف ملغى',
          note: 'cancelled',
          amount: 400,
          cash_source: 'cash_drawer',
          created_by: 1,
          expense_date: todayIso,
          created_at: todayIso,
          cancelled_at: todayIso,
        },
        {
          id: 3,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          title: 'عمولة',
          note: `[REP_COMM:1:${monthKey}]`,
          amount: 10,
          cash_source: 'main_treasury',
          created_by: 1,
          expense_date: todayIso,
          created_at: todayIso,
          cancelled_at: null,
        },
        {
          id: 4,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          title: 'عمولة ملغاة',
          note: `[REP_COMM:1:${monthKey}]`,
          amount: 90,
          cash_source: 'main_treasury',
          created_by: 1,
          expense_date: todayIso,
          created_at: todayIso,
          cancelled_at: todayIso,
        },
      ])
      .execute();

    // 1a. ReportsService.reportSummary
    const reports = new ReportsService(db);
    const summary = (await reports.reportSummary({ from: fromIso, to: toIso }, AUTH)) as any;
    assert.equal(summary.expenses.count, 2, 'only non-cancelled expenses counted');
    assert.equal(summary.expenses.total, 130, '120 + 10 = 130 (cancelled 400 & 90 excluded)');

    // 1b. DailyCommercialRollupService
    const rollup = new DailyCommercialRollupService(db);
    const dayKey = todayIso.slice(0, 10);
    const dayRollup = await rollup.computeAndStoreDailyRollup(TENANT, dayKey);
    assert.equal(dayRollup.expensesTotal, 130, 'daily rollup excludes cancelled expenses');

    // 1c. ReportsAdminService.employeeSummary + employeeDetails
    const empSummary = (await reports.employeeSummary({ from: fromIso, to: toIso }, AUTH)) as any;
    assert.equal(empSummary.rows[0].expensesCount, 2);
    assert.equal(empSummary.rows[0].expensesTotal, 130);
    const empDetails = (await reports.employeeDetails(
      1,
      { from: fromIso, to: toIso, activityType: 'expenses' },
      AUTH,
    )) as any;
    assert.equal(empDetails.activities.length, 2, 'employeeDetails omits cancelled expenses');

    // 1d. ManagerDashboardService
    const mgr = new ManagerDashboardService(db);
    const overview = await mgr.overview(AUTH);
    assert.equal(overview.profitSummary.expenses, 130, 'manager dashboard excludes cancelled expenses');

    // 1e. OwnerAlertQueriesService + OwnerAlertReportQueriesService
    const alertQueries = new OwnerAlertQueriesService(db);
    const shiftSnap = await alertQueries.cashAndShift(TENANT);
    assert.equal(shiftSnap.openShifts[0].expenses, 120, 'open shift drawer expenses exclude cancelled 400');
    const alertReports = new OwnerAlertReportQueriesService(db);
    const digest = await alertReports.dailyDigest(TENANT, 'UTC', dayKey, new Date(now.getTime() + 60_000));
    assert.equal(digest.expensesTotal, 130, 'owner daily digest excludes cancelled expenses');

    // 1f. AiCopilotAsk
    const copilot = new AiCopilotAsk(db, new Logger('test'), {
      getEffectiveAiConfig: async () => ({ provider: 'gemini', apiKey: null, model: 'gemini' }),
      askOpenAi: async () => null,
    });
    const aiRes = await copilot.ask('صرفنا كام مصاريف؟', AUTH);
    assert.equal((aiRes.metrics as any).todayExpenses, 130, 'copilot todayExpenses excludes cancelled');
    assert.equal((aiRes.metrics as any).monthExpenses, 130, 'copilot monthExpenses excludes cancelled');
    assert.equal((aiRes.metrics as any).recentExpenses.length, 2, 'copilot recentExpenses excludes cancelled');

    // 1g. ImportProfitReportService
    const importReport = new ImportProfitReportService({ db, accountingFoundation: {} as never } as never);
    const impRes = await importReport.generatePeriodProfitReport(TENANT, dayKey, dayKey);
    assert.equal(impRes.data.totalExpenses, 130, 'import profit report excludes cancelled expenses');

    // 1h. DynamicPivotService (expenses dataset)
    const pivot = new DynamicPivotService(db);
    const pivotExp = await pivot.executePivot(AUTH, {
      dataset: 'expenses',
      rowDimension: 'category',
      metric: 'total_amount',
    } as never);
    assert.equal(pivotExp.grandTotal.value, 130, 'dynamic pivot expenses dataset excludes cancelled');

    // 1i. VanTargetsService paid commissions exclude cancelled expense
    const vanTargets = new VanTargetsService(db);
    const repTarget = await vanTargets.getRepTarget(TENANT, 1, monthKey);
    assert.equal(repTarget.alreadyPaidCommission, 10, 'cancelled commission payout expense must not count as paid');

    console.log('  ✓ 1. Cancelled expenses excluded across all operational reports & services');
  } finally {
    await db.destroy();
  }
}

async function testSalesListTotalsAndPayments(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    const nowIso = new Date().toISOString();
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, van_location_id bigint, cash_collected numeric DEFAULT 0, opened_at timestamptz);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, total_amount numeric DEFAULT 0, items_json jsonb, approved_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, status text, source_type text, entry_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, account_id bigint, journal_entry_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, phone text, address text, credit_limit numeric DEFAULT 0, metadata text, customer_type text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, status text, note text, table_number text, order_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, collection_status text, delivery_status text, delivery_fee_mode text, created_at timestamptz);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric, net_line_total numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, price_type text, modifiers text, serials text);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric);
      CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, doc_no text, invoice_id bigint, total numeric, created_at timestamptz, settlement_mode text, refund_method text, return_type text);
    `);
    const anyDb = db as any;
    await anyDb
      .insertInto('settings')
      .values([
        { tenant_id: TENANT, key: 'currency', value: '"EGP"' },
        { tenant_id: TENANT, key: 'timezone', value: '"UTC"' },
      ])
      .execute();
    await anyDb
      .insertInto('currency_exchange_rates')
      .values({ tenant_id: TENANT, currency_code: 'EGP', is_base: true, exchange_rate: 1 })
      .execute();
    // Sale 1: posted mixed (total 200 -> 120 cash + 80 instapay in sale_payments)
    // Sale 2: posted partial credit (total 300 -> 100 cash in sale_payments, 200 credit)
    // Sale 3: CANCELLED cash sale (total 500 -> must NOT inflate totalSales / today / cash)
    // Sale 4: DRAFT sale (total 400 -> must NOT inflate totalSales / today)
    await anyDb
      .insertInto('sales')
      .values([
        {
          id: 1,
          tenant_id: TENANT,
          doc_no: 'S-1',
          total: 200,
          paid_amount: 200,
          payment_type: 'cash',
          payment_channel: 'mixed',
          status: 'posted',
          created_at: nowIso,
        },
        {
          id: 2,
          tenant_id: TENANT,
          doc_no: 'S-2',
          total: 300,
          paid_amount: 100,
          payment_type: 'credit',
          payment_channel: 'credit',
          status: 'posted',
          created_at: nowIso,
        },
        {
          id: 3,
          tenant_id: TENANT,
          doc_no: 'S-3',
          total: 500,
          paid_amount: 500,
          payment_type: 'cash',
          payment_channel: 'cash',
          status: 'cancelled',
          created_at: nowIso,
        },
        {
          id: 4,
          tenant_id: TENANT,
          doc_no: 'S-4',
          total: 400,
          paid_amount: 0,
          payment_type: 'cash',
          payment_channel: 'cash',
          status: 'draft',
          created_at: nowIso,
        },
      ])
      .execute();
    await anyDb
      .insertInto('sale_payments')
      .values([
        { tenant_id: TENANT, sale_id: 1, payment_channel: 'cash', amount: 120 },
        { tenant_id: TENANT, sale_id: 1, payment_channel: 'instapay', amount: 80 },
        { tenant_id: TENANT, sale_id: 2, payment_channel: 'cash', amount: 100 },
        { tenant_id: TENANT, sale_id: 3, payment_channel: 'cash', amount: 500 },
      ])
      .execute();

    const salesQuery = new SalesQueryService(db, new SalesAuthorizationService(db));
    const res = (await salesQuery.listSales({}, AUTH)) as any;
    assert.equal(res.summary.totalSales, 500, 'only posted sales (200 + 300), excludes cancelled 500 & draft 400');
    assert.equal(res.summary.todaySalesCount, 2, 'only 2 posted sales today');
    assert.equal(res.summary.todaySalesTotal, 500);
    assert.equal(res.summary.cashTotal, 220, 'sale_payments cash: 120 + 100');
    assert.equal(res.summary.instapayTotal, 80, 'sale_payments instapay: 80');
    assert.equal(res.summary.creditTotal, 200, 'unpaid credit portion on sale 2: 300 - 100');
    assert.equal(res.summary.cancelledCount, 1);
    console.log('  ✓ 2. GET /api/sales excludes non-posted invoices & uses sale_payments');
  } finally {
    await db.destroy();
  }
}

async function testEmployeeSummaryAndDynamicPivot(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, status text, source_type text, entry_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, account_id bigint, journal_entry_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, display_name text, role text, is_active boolean DEFAULT true, last_login_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, category_id bigint, cost_price numeric DEFAULT 0);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, location_id bigint, qty numeric DEFAULT 0);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, total numeric, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, payment_type text, order_type text, status text, branch_id bigint, customer_id bigint, created_by bigint, delivery_rep_id bigint, created_at timestamptz);
      CREATE TABLE sale_items (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, qty numeric, line_total numeric, net_line_total numeric, cost_price numeric DEFAULT 0);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric, status text, created_by bigint, created_at timestamptz);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, return_type text, invoice_id bigint, total numeric, created_by bigint, created_at timestamptz);
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, qty numeric, line_total numeric, allocated_tax numeric DEFAULT 0, cost_price numeric);
      CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, rep_id bigint, trip_id bigint, status text, total_amount numeric, items_json jsonb, approved_at timestamptz, created_at timestamptz);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, amount numeric, created_by bigint, expense_date timestamptz, cancelled_at timestamptz);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz);
      CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, opened_by bigint, status text, created_at timestamptz);
      CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, van_location_id bigint);
    `);
    const anyDb = db as any;
    await anyDb
      .insertInto('settings')
      .values([
        { tenant_id: TENANT, key: 'currency', value: '"EGP"' },
        { tenant_id: TENANT, key: 'timezone', value: '"UTC"' },
      ])
      .execute();
    await anyDb
      .insertInto('currency_exchange_rates')
      .values({ tenant_id: TENANT, currency_code: 'EGP', is_base: true, exchange_rate: 1 })
      .execute();
    await anyDb
      .insertInto('users')
      .values({ id: 1, tenant_id: TENANT, username: 'emp1', display_name: 'Emp 1', role: 'cashier' })
      .execute();
    await anyDb.insertInto('product_categories').values({ id: 10, tenant_id: TENANT, name: 'مشروبات' }).execute();
    await anyDb
      .insertInto('products')
      .values({ id: 100, tenant_id: TENANT, name: 'عصير', category_id: 10, cost_price: 50 })
      .execute();
    await anyDb.insertInto('stock_locations').values({ id: 1, tenant_id: TENANT, name: 'مخزن رئيسي' }).execute();
    await anyDb
      .insertInto('product_location_stock')
      .values({ tenant_id: TENANT, product_id: 100, location_id: 1, qty: 20 })
      .execute();
    await anyDb
      .insertInto('sales')
      .values({
        id: 1,
        tenant_id: TENANT,
        total: 1000,
        tax_amount: 0,
        paid_amount: 0,
        payment_type: 'cash',
        status: 'posted',
        created_by: 1,
        created_at: '2026-10-10T10:00:00Z',
      })
      .execute();
    await anyDb
      .insertInto('sale_items')
      .values({
        id: 10,
        tenant_id: TENANT,
        sale_id: 1,
        product_id: 100,
        product_name: 'عصير',
        qty: 10,
        line_total: 1000,
        net_line_total: 1000,
        cost_price: 50,
      })
      .execute();
    await anyDb
      .insertInto('sale_payments')
      .values([
        { tenant_id: TENANT, sale_id: 1, payment_channel: 'cash', amount: 600 },
        { tenant_id: TENANT, sale_id: 1, payment_channel: 'instapay', amount: 400 },
      ])
      .execute();
    // Purchase return of 300 by emp1 — must NOT be subtracted from employee sales profit!
    await anyDb
      .insertInto('return_documents')
      .values({
        id: 1,
        tenant_id: TENANT,
        return_type: 'purchase',
        invoice_id: null,
        total: 300,
        created_by: 1,
        created_at: '2026-10-10T11:00:00Z',
      })
      .execute();
    // Approved van field return of 2 units (200 total, cost 100)
    await anyDb
      .insertInto('van_field_returns')
      .values({
        id: 1,
        tenant_id: TENANT,
        sale_id: 1,
        rep_id: null,
        status: 'approved',
        total_amount: 200,
        items_json: JSON.stringify([{ productId: 100, saleItemId: 10, qty: 2, unitPrice: 100, costPrice: 50 }]),
        approved_at: '2026-10-10T12:00:00Z',
        created_at: '2026-10-10T12:00:00Z',
      })
      .execute();

    // 3a. employeeSummary ignores purchase return (300) and deducts approved van_field_return (200, COGS 100)
    const reports = new ReportsService(db);
    const empRes = (await reports.employeeSummary(
      { from: '2026-10-01T00:00:00Z', to: '2026-10-31T23:59:59Z' },
      AUTH,
    )) as any;
    const empRow = empRes.rows[0];
    assert.equal(empRow.returnsTotal, 200, 'only sale/van return 200 counted; purchase return 300 excluded');
    assert.equal(empRow.salesCogs, 400, '500 - 100 returned COGS');
    assert.equal(empRow.salesProfit, 400, '(1000 - 200) - 400 = 400; purchase return 300 never deducted');

    // 3b. DynamicPivotService works with product_categories (sales + inventory), van_field_returns & sale_payments
    const pivot = new DynamicPivotService(db);
    const byCategory = await pivot.executePivot(AUTH, {
      dataset: 'sales',
      rowDimension: 'category',
      metric: 'total_amount',
    } as never);
    assert.equal(
      byCategory.rowTotals['مشروبات'].value,
      800,
      '1000 - 200 approved van return on product_categories join',
    );

    const byPayment = await pivot.executePivot(AUTH, {
      dataset: 'sales',
      rowDimension: 'payment_type',
      metric: 'net_profit',
    } as never);
    assert.ok(byPayment.rowTotals['mixed'], 'payment_type derived as mixed from multi-channel sale_payments');
    assert.equal(byPayment.rowTotals['mixed'].value, 400, 'header net_profit deducts van field return (500 - 100)');

    const invByCategory = await pivot.executePivot(AUTH, {
      dataset: 'inventory',
      rowDimension: 'category',
      metric: 'total_amount',
    } as never);
    assert.equal(
      invByCategory.rowTotals['مشروبات'].value,
      1000,
      'inventory pivot joins product_categories cleanly (20 * 50)',
    );

    console.log(
      '  ✓ 3. employeeSummary excludes purchase returns & DynamicPivotService joins product_categories + van returns + sale_payments',
    );
  } finally {
    await db.destroy();
  }
}

async function testVatDeclarationAndVanTargets(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, location_type text, branch_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE IF NOT EXISTS customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, status text, source_type text, entry_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, account_id bigint, journal_entry_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE tenants (id text PRIMARY KEY, business_name text, owner_name text, owner_phone text);
      CREATE TABLE tenant_tax_settings (id serial PRIMARY KEY, tenant_id text, account_id text, provider text, tax_id text, is_active boolean);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, status text, created_at timestamptz, subtotal numeric, discount numeric, service_charge numeric, tax_amount numeric, total numeric, tax_rate numeric, prices_include_tax boolean, delivery_rep_id bigint);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, status text, created_at timestamptz, subtotal numeric, discount numeric, tax_amount numeric, total numeric, tax_rate numeric, prices_include_tax boolean);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, invoice_id bigint, return_type text, created_at timestamptz, total numeric);
      CREATE TABLE return_items (id bigint PRIMARY KEY, tenant_id text, return_document_id bigint, allocated_tax numeric);
      CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, rep_id bigint, status text, total_amount numeric, approved_at timestamptz, created_at timestamptz);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, phone text, vehicle_plate text, rep_type text, is_active boolean DEFAULT true, branch_id bigint, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, period_month text, target_amount numeric, collection_target numeric, visits_target numeric);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, van_location_id bigint, cash_collected numeric DEFAULT 0, opened_at timestamptz);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, visited_at timestamptz);
      CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, check_in_at timestamptz);
      CREATE TABLE hr_holidays (id bigserial PRIMARY KEY, tenant_id text, start_date date, end_date date);
      CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, amount numeric, note text, cancelled_at timestamptz);
    `);

    const anyDb = db as any;
    await anyDb
      .insertInto('tenants')
      .values({ id: TENANT, business_name: 'Co', owner_name: 'O', owner_phone: '010' })
      .execute();
    await anyDb
      .insertInto('settings')
      .values([
        { tenant_id: TENANT, key: 'country', value: 'EG' },
        { tenant_id: TENANT, key: 'currency', value: 'EGP' },
        { tenant_id: TENANT, key: 'timezone', value: 'UTC' },
      ])
      .execute();
    await anyDb
      .insertInto('currency_exchange_rates')
      .values({ tenant_id: TENANT, currency_code: 'EGP', is_base: true, exchange_rate: 1 })
      .execute();
    await anyDb
      .insertInto('tenant_tax_settings')
      .values({ tenant_id: TENANT, account_id: ACCOUNT, provider: 'ETA_EGYPT', tax_id: '123456789', is_active: true })
      .execute();
    await anyDb
      .insertInto('delivery_representatives')
      .values({ id: 1, tenant_id: TENANT, name: 'Rep 1', is_active: true })
      .execute();
    await anyDb
      .insertInto('delivery_rep_targets')
      .values({ tenant_id: TENANT, rep_id: 1, period_month: '2026-10', target_amount: 1000 })
      .execute();

    // Sale 1: subtotal 1000 + 14% VAT (140) = total 1140, owned by rep 1
    await anyDb
      .insertInto('sales')
      .values({
        id: 1,
        tenant_id: TENANT,
        status: 'posted',
        created_at: '2026-10-10T10:00:00Z',
        subtotal: 1000,
        discount: 0,
        service_charge: 0,
        tax_amount: 140,
        total: 1140,
        tax_rate: 14,
        prices_include_tax: false,
        delivery_rep_id: 1,
      })
      .execute();
    // Standard sale return_document: 114 gross (14 tax, 100 base)
    await anyDb
      .insertInto('return_documents')
      .values({
        id: 1,
        tenant_id: TENANT,
        invoice_id: 1,
        return_type: 'sale',
        created_at: '2026-10-11T10:00:00Z',
        total: 114,
      })
      .execute();
    await anyDb
      .insertInto('return_items')
      .values({ id: 1, tenant_id: TENANT, return_document_id: 1, allocated_tax: 14 })
      .execute();
    // Approved van field return: 228 gross -> GL VAT = 228 * (140/1140) = 28, base = 200
    // Pending van field return: 570 gross -> MUST BE IGNORED
    await anyDb
      .insertInto('van_field_returns')
      .values([
        {
          id: 1,
          tenant_id: TENANT,
          sale_id: 1,
          rep_id: 1,
          status: 'approved',
          total_amount: 228,
          approved_at: '2026-10-12T10:00:00Z',
          created_at: '2026-10-12T09:00:00Z',
        },
        {
          id: 2,
          tenant_id: TENANT,
          sale_id: 1,
          rep_id: 1,
          status: 'pending',
          total_amount: 570,
          approved_at: null,
          created_at: '2026-10-13T09:00:00Z',
        },
      ])
      .execute();

    // 4a. VAT declaration includes both return_documents (tax 14) + approved van_field_returns (tax 28) = 42
    const vat = new VatDeclarationService(db);
    const decl = await vat.getDeclaration({ from: '2026-10-01', to: '2026-10-31' }, AUTH);
    assert.equal(decl.output_tax.returns_tax, 42, '14 (return_documents) + 28 (approved van_field_return)');
    assert.equal(decl.output_tax.returns_base, 300, '100 + 200');
    assert.equal(decl.output_tax.total_output_vat, 98, '140 - 42');
    assert.equal(decl.summary.net_vat_due, 98);
    assert.equal(decl.egypt_form_10.sales_credit_notes_tax, 42);

    // 4b. VanTargetsService deducts return_documents (114) + approved van_field_returns (228) from 1140 -> 798
    const targets = new VanTargetsService(db);
    const single = await targets.getRepTarget(TENANT, 1, '2026-10');
    assert.equal(single.metrics.actualSalesMTD, 798, '1140 - 114 - 228 = 798 (pending 570 ignored)');
    assert.equal(single.salesCommissionAmount, 7.98, '1% commission on net sales 798');
    const all = await targets.listAllRepTargets(TENANT, '2026-10');
    assert.equal(all[0].actualSales, 798);
    assert.equal(all[0].salesCommissionAmount, 7.98);

    console.log('  ✓ 4. VatDeclarationService & VanTargetsService accurately deduct approved van_field_returns');
  } finally {
    await db.destroy();
  }
}

async function testCashMovementSubAccountsAndTimezoneAlignment(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const cairoTenant = 't-pack3-cairo';
  const cairoAuth: AuthContext = { ...AUTH, tenantId: cairoTenant };
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, van_location_id bigint, cash_collected numeric DEFAULT 0, opened_at timestamptz);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, location_type text, branch_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE IF NOT EXISTS customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, total_amount numeric DEFAULT 0, items_json jsonb, approved_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_cash_bank boolean DEFAULT false);
      CREATE TABLE journal_entries (id bigint PRIMARY KEY, tenant_id text, entry_date timestamptz, status text, source_type text, branch_id bigint, location_id bigint);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, debit numeric, credit numeric, partner_type text DEFAULT 'none', partner_id bigint, branch_id bigint, location_id bigint);
    `);
    const anyDb = db as any;
    await anyDb
      .insertInto('settings')
      .values([
        { tenant_id: cairoTenant, key: 'currency', value: '"EGP"' },
        { tenant_id: cairoTenant, key: 'timezone', value: '"Africa/Cairo"' },
      ])
      .execute();
    await anyDb
      .insertInto('currency_exchange_rates')
      .values({ tenant_id: cairoTenant, currency_code: 'EGP', is_base: true, exchange_rate: 1 })
      .execute();
    await anyDb
      .insertInto('accounting_accounts')
      .values([
        {
          id: 1,
          tenant_id: cairoTenant,
          code: '1110',
          name_ar: 'الخزينة الرئيسية',
          name_en: 'Main Cash',
          account_type: 'asset',
          account_group: 'cash_bank',
          is_cash_bank: true,
        },
        {
          id: 2,
          tenant_id: cairoTenant,
          code: '1111',
          name_ar: 'الخزينة الآمنة',
          name_en: 'Safe',
          account_type: 'asset',
          account_group: 'cash_bank',
          is_cash_bank: true,
        },
        {
          id: 3,
          tenant_id: cairoTenant,
          code: '1125',
          name_ar: 'بنك فرعي',
          name_en: 'Sub Bank',
          account_type: 'asset',
          account_group: 'current_assets',
          is_cash_bank: true,
        },
        {
          id: 4,
          tenant_id: cairoTenant,
          code: '4100',
          name_ar: 'إيرادات المبيعات',
          name_en: 'Sales',
          account_type: 'revenue',
          account_group: 'revenue',
          is_cash_bank: false,
        },
      ])
      .execute();

    // Winter Cairo (UTC+2, no DST):
    // JE1 at 2026-01-15 21:30Z = 2026-01-15 23:30 Cairo (still Jan 15 in Cairo!) -> Dr 1125 Sub-Bank 250 / Cr 4100 250
    // JE2 at 2026-01-15 22:30Z = 2026-01-16 00:30 Cairo (Jan 16 in Cairo!) -> Dr 1111 Safe 400 / Cr 4100 400
    await anyDb
      .insertInto('journal_entries')
      .values([
        { id: 1, tenant_id: cairoTenant, entry_date: '2026-01-15T21:30:00Z', status: 'posted', source_type: 'sale' },
        { id: 2, tenant_id: cairoTenant, entry_date: '2026-01-15T22:30:00Z', status: 'posted', source_type: 'sale' },
      ])
      .execute();
    await anyDb
      .insertInto('journal_entry_lines')
      .values([
        { tenant_id: cairoTenant, journal_entry_id: 1, account_id: 3, debit: 250, credit: 0 },
        { tenant_id: cairoTenant, journal_entry_id: 1, account_id: 4, debit: 0, credit: 250 },
        { tenant_id: cairoTenant, journal_entry_id: 2, account_id: 2, debit: 400, credit: 0 },
        { tenant_id: cairoTenant, journal_entry_id: 2, account_id: 4, debit: 0, credit: 400 },
      ])
      .execute();

    // 5. getCashMovement includes 1111 & 1125 (is_cash_bank = true) and excludes 4100
    const accReports = makeAccountingReportsService(db);
    const cashMov = (await accReports.getCashMovement(
      { date_from: '2026-01-15', date_to: '2026-01-16' },
      cairoAuth,
    )) as any;
    assert.deepEqual(
      cashMov.accounts.map((a: any) => a.accountCode),
      ['1111', '1125'],
      'sub-treasury 1111 and sub-bank 1125 appear via is_cash_bank = true',
    );
    assert.equal(cashMov.totals.totalIn, 650);

    // 7. Tenant timezone boundaries: Jan 15 Cairo sees ONLY JE1 (250); Jan 16 Cairo sees JE2 (400)
    const finJan15 = (await accReports.getFinancialSummary(
      { date_from: '2026-01-15', date_to: '2026-01-15' },
      cairoAuth,
    )) as any;
    assert.equal(finJan15.cards.grossSales, 250, 'Jan 15 Cairo includes 23:30 Cairo, excludes 00:30 Jan 16 Cairo');
    assert.equal(finJan15.cards.netCashMovement, 250, '1125 Sub-Bank counted in netCashMovement via is_cash_bank');

    const finJan16 = (await accReports.getFinancialSummary(
      { date_from: '2026-01-16', date_to: '2026-01-16' },
      cairoAuth,
    )) as any;
    assert.equal(finJan16.cards.grossSales, 400, 'Jan 16 Cairo captures 00:30 Cairo (22:30Z Jan 15)');

    const tb = new TrialBalanceService(db);
    const tbJan15 = await tb.getTrialBalance(cairoAuth, { asOfDate: '2026-01-15' });
    assert.equal(tbJan15.totalDebit, 250, 'TrialBalance asOf 2026-01-15 Cairo excludes 2026-01-16 00:30 Cairo');
    const tbJan16 = await tb.getTrialBalance(cairoAuth, { asOfDate: '2026-01-16' });
    assert.equal(tbJan16.totalDebit, 650, 'TrialBalance asOf 2026-01-16 Cairo includes both');

    const bs = new BalanceSheetService(db);
    const bsJan15 = await bs.getBalanceSheet(cairoAuth, { asOfDate: '2026-01-15' });
    assert.equal(bsJan15.assets.totalAssets, 250, 'BalanceSheet asOf 2026-01-15 Cairo matches TrialBalance');
    const bsJan16 = await bs.getBalanceSheet(cairoAuth, { asOfDate: '2026-01-16' });
    assert.equal(bsJan16.assets.totalAssets, 650, 'BalanceSheet asOf 2026-01-16 Cairo matches TrialBalance');

    console.log('  ✓ 5 & 7. getCashMovement includes is_cash_bank sub-accounts & GL reports align on tenant timezone');
  } finally {
    await db.destroy();
  }
}

async function testPassThroughLiabilitiesExcludedFromRevenueAndProfit(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    const now = new Date();
    const saleIso = new Date(now.getTime() - 2 * 3_600_000).toISOString();
    const fromIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const toIso = new Date(now.getTime() + 24 * 3_600_000).toISOString();

    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, van_location_id bigint, cash_collected numeric DEFAULT 0, opened_at timestamptz);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, location_type text, branch_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE IF NOT EXISTS customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, total_amount numeric DEFAULT 0, items_json jsonb, approved_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, status text, source_type text, entry_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, account_id bigint, journal_entry_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, total numeric, tax_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0, delivery_rep_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text, prices_include_tax boolean DEFAULT false);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text);
      CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, service_date timestamptz, is_active boolean DEFAULT true);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, expense_date timestamptz, cancelled_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, total_cost numeric, movement_type text, reason text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, return_type text, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, product_name text, qty numeric, line_total numeric, cost_price numeric, allocated_tax numeric);
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, qty numeric, line_total numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, unit_multiplier numeric DEFAULT 1);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, category_id bigint, stock_qty numeric DEFAULT 0, min_stock_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, is_active boolean DEFAULT true);
      CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_active boolean DEFAULT true, address text, metadata text, customer_type text);
    `);

    const anyDb = db as any;
    await anyDb
      .insertInto('settings')
      .values([{ tenant_id: TENANT, key: 'timezone', value: '"UTC"' }])
      .execute();
    await anyDb
      .insertInto('products')
      .values({ id: 1, tenant_id: TENANT, name: 'Meal', cost_price: 40, retail_price: 100 })
      .execute();

    // Sale 1: goods 100 + freelance courier delivery 30 (2115 liability) + tip 20 (2147 liability) = total 150, COGS 40
    // Sale 2: goods 100 + store_fleet delivery 25 (4200 revenue!) + tip 10 (2147 liability) = total 135, COGS 40
    // Expected netSales: (150 + 135) - 30 (freelance) - 30 (tips) = 225 (matches GL: 200 goods + 25 store_fleet delivery!)
    // Expected grossProfit = 225 - 80 = 145
    await anyDb
      .insertInto('sales')
      .values([
        {
          id: 1,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          total: 150,
          tax_amount: 0,
          discount: 0,
          delivery_fee: 30,
          delivery_fee_mode: 'freelance_courier',
          tip_amount: 20,
          created_by: 1,
          created_at: saleIso,
          status: 'posted',
        },
        {
          id: 2,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          total: 135,
          tax_amount: 0,
          discount: 0,
          delivery_fee: 25,
          delivery_fee_mode: 'store_fleet',
          tip_amount: 10,
          created_by: 1,
          created_at: saleIso,
          status: 'posted',
        },
      ])
      .execute();
    await anyDb
      .insertInto('sale_items')
      .values([
        {
          tenant_id: TENANT,
          sale_id: 1,
          product_id: 1,
          product_name: 'Meal',
          qty: 1,
          line_total: 100,
          net_line_total: 100,
          cost_price: 40,
          unit_multiplier: 1,
        },
        {
          tenant_id: TENANT,
          sale_id: 2,
          product_id: 1,
          product_name: 'Meal',
          qty: 1,
          line_total: 100,
          net_line_total: 100,
          cost_price: 40,
          unit_multiplier: 1,
        },
      ])
      .execute();

    const reports = new ReportsService(db);
    const summary = (await reports.reportSummary({ from: fromIso, to: toIso }, AUTH)) as any;
    assert.equal(summary.sales.total, 285, 'gross invoice total remains 285');
    assert.equal(
      summary.sales.netSales,
      225,
      'freelance delivery (30) + tips (30) excluded; store_fleet delivery (25) kept',
    );
    assert.equal(summary.commercial.cogs, 80);
    assert.equal(summary.commercial.grossProfit, 145);
    assert.equal(summary.commercial.netOperatingProfit, 145);
    assert.equal(summary.tips.total, 30);

    const seriesSum = (summary.salesPurchasesSeries.points as Array<{ sales: number }>).reduce(
      (s, p) => s + p.sales,
      0,
    );
    assert.equal(seriesSum, 225, 'salesPurchasesSeries sums to netSales (225)');

    const netProfit = (await reports.netProfitReport({ from: fromIso, to: toIso }, AUTH)) as any;
    assert.equal(netProfit.lines.netSales, 225);
    assert.equal(netProfit.lines.netOperatingProfit, 145);
    assert.equal(
      netProfit.reconciliation.expectedNetOperatingProfit,
      145,
      'net-profit reconciliation holds to the piastre',
    );

    const mgr = new ManagerDashboardService(db);
    const overview = await mgr.overview(AUTH);
    assert.equal(overview.profitSummary.netSales, 225, 'ManagerDashboard excludes freelance delivery + tips');
    assert.equal(overview.profitSummary.grossProfit, 145);
    assert.equal(overview.profitSummary.netProfit, 145);

    console.log(
      '  ✓ 6. Freelance delivery (2115) & tips (2147) excluded from netSales/profit in reportSummary & ManagerDashboard',
    );
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await testCancelledExpensesExclusion();
  await testSalesListTotalsAndPayments();
  await testEmployeeSummaryAndDynamicPivot();
  await testVatDeclarationAndVanTargets();
  await testCashMovementSubAccountsAndTimezoneAlignment();
  await testPassThroughLiabilitiesExcludedFromRevenueAndProfit();
  console.log('reporting-gl-parity-pack3.spec: all cases passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
