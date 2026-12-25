/*
 * INV-REPORTS-OPERATING-MATERIALS-6900: a real posted expense that never
 * reaches the expenses table must still be visible as its own line.
 *
 * Fixture (live emad case, 2026-12-03): one Ozmo carton final-issued for
 * operations posts Dr 6900 / Cr 1140 for 760.00 — a stock_movements
 * transfer_final_issue row with total_cost 760, and NO row in expenses.
 * The financial summary must show expenses.total 910.00 = 150.00 recorded
 * expenses + 760.00 operating materials, with the 760.00 broken out as
 * expenses.operatingMaterialsTotal under account code 6900, and the
 * net-profit report must show the same 760.00 as
 * lines.operatingMaterialsTotal, so both reports agree to the piastre
 * for the same range. The original journal is never edited; a mistaken
 * issue is corrected prospectively via reverseFinalIssue only.
 * With no final-issue row the split is 0 and the old totals stand.
 *
 * Case 3 — R10-P0-9 A2 (frontend render): the backend split above is
 * invisible until the two report sections render it. Source pins on the
 * real frontend files (this ts-node spec has no DOM; the vitest
 * ReportsPartialTotals spec drives the real Treasury component). The
 * treasury section renders recorded + 6900 = total with a cross-link to
 * the net-profit tab, the net-profit rows break out the same split with
 * a cross-link back, both ReportSummary types and NetProfitReport carry
 * the split under the backend field names, and the summary query runs
 * on the treasury + net-profit tabs — it did not, so on a direct landing
 * the report was null: the treasury tab showed its empty state
 * ("لا توجد بيانات كافية") and the net-profit tab showed its error
 * state ("تعذر تحميل تقرير صافي الربح") with no range to fetch.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReportsService } from '../../src/modules/reports/reports.service';

type RowMap = Record<string, unknown[]>;

class FakeQuery {
  constructor(private readonly rows: unknown[]) {}
  select(): this {
    return this;
  }
  where(): this {
    return this;
  }
  innerJoin(): this {
    return this;
  }
  leftJoin(): this {
    return this;
  }
  orderBy(): this {
    return this;
  }
  limit(): this {
    return this;
  }
  execute(): Promise<unknown[]> {
    return Promise.resolve(this.rows);
  }
  executeTakeFirst(): Promise<unknown> {
    return Promise.resolve(this.rows[0]);
  }
}

class FakeDb {
  constructor(private readonly data: RowMap) {}
  selectFrom(table: string): FakeQuery {
    return new FakeQuery(this.data[table] || []);
  }
}

function baseFixture(): RowMap {
  return {
    sales: [
      { id: 1, total: 1000, discount: 0, branch_id: 1, location_id: 1, created_at: '2026-04-01T10:00:00.000Z' },
      { id: 2, total: 500, discount: 20, branch_id: 1, location_id: 1, created_at: '2026-04-02T10:00:00.000Z' },
    ],
    purchases: [{ id: 1, total: 700, branch_id: 1, location_id: 1, created_at: '2026-04-01T10:00:00.000Z' }],
    expenses: [
      { id: 1, amount: 120, branch_id: 1, location_id: 1, expense_date: '2026-04-03T10:00:00.000Z' },
      { id: 2, amount: 30, branch_id: 1, location_id: 1, expense_date: '2026-04-04T10:00:00.000Z' },
    ],
    return_documents: [
      { id: 1, return_type: 'sale', total: 80, branch_id: 1, location_id: 1, created_at: '2026-04-03T10:00:00.000Z' },
      {
        id: 2,
        return_type: 'purchase',
        total: 50,
        branch_id: 1,
        location_id: 1,
        created_at: '2026-04-04T10:00:00.000Z',
      },
    ],
    treasury_transactions: [
      { amount: 1000, branch_id: 1, location_id: 1, created_at: '2026-04-01T10:00:00.000Z' },
      { amount: -150, branch_id: 1, location_id: 1, created_at: '2026-04-03T10:00:00.000Z' },
      { amount: -50, branch_id: 1, location_id: 1, created_at: '2026-04-04T10:00:00.000Z' },
    ],
    'sale_items as si': [
      {
        product_id: 1,
        product_name: 'A',
        qty: 2,
        line_total: 400,
        cost_price: 100,
        branch_id: 1,
        location_id: 1,
        created_at: '2026-04-01T10:00:00.000Z',
      },
      {
        product_id: 2,
        product_name: 'B',
        qty: 1,
        line_total: 300,
        cost_price: 150,
        branch_id: 1,
        location_id: 1,
        created_at: '2026-04-02T10:00:00.000Z',
      },
    ],
  };
}

function makeService(withMaterials: boolean): ReportsService {
  const data = baseFixture();
  if (withMaterials) {
    // One Ozmo carton final-issued (Dr 6900 / Cr 1140), 760.00, with no
    // row in the expenses table — the live shape that was invisible.
    data['stock_movements as m'] = [
      {
        total_cost: 760,
        movement_type: 'transfer_final_issue',
        reason: 'final_issue',
        branch_id: 1,
        location_id: 1,
        created_at: '2026-04-03T10:00:00.000Z',
      },
    ];
  }
  return new ReportsService(new FakeDb(data) as never);
}

const RANGE = { from: '2026-04-01T00:00:00.000Z', to: '2026-04-30T23:59:59.999Z', branchId: 1, locationId: 1 };
const AUTH = { tenantId: 'tenant-a', accountId: 'account-a', userId: 1, role: 'admin', permissions: [] } as never;

(async () => {
  // Case 1: one 760.00 final-issue carton beside 150.00 recorded expenses.
  const service = makeService(true);
  const summary = await service.reportSummary(RANGE, AUTH);

  assert.equal((summary.sales as any).total, 1500);
  assert.equal((summary.sales as any).netSales, 1420);
  assert.equal((summary.purchases as any).total, 700);
  assert.equal((summary.purchases as any).netPurchases, 650);
  // INV-REPORTS-OPERATING-MATERIALS-6900: the 760.00 final issue is a
  // real posted expense, so it belongs inside expenses.total — but as
  // its own broken-out line, never folded silently into the recorded
  // figure (the expenses log itself has no row for it).
  assert.equal((summary.expenses as any).total, 910);
  assert.equal((summary.expenses as any).count, 2);
  assert.equal((summary.expenses as any).recordedTotal, 150);
  assert.equal((summary.expenses as any).operatingMaterialsTotal, 760);
  assert.equal((summary.expenses as any).operatingMaterialsAccountCode, '6900');
  // INV-SALES-REPORT-RETURNS-CARD: the card is sales returns (80) + sales
  // discounts (20) = 100. The old expectation, 130, folded the 50.00
  // purchase return into a sales card; purchase returns stay visible only
  // as returns.purchasesTotal below.
  assert.equal((summary.returns as any).total, 100);
  assert.equal((summary.returns as any).salesTotal, 80);
  assert.equal((summary.returns as any).purchasesTotal, 50);
  assert.equal((summary.returns as any).salesCount, 1);
  assert.equal((summary.returns as any).purchasesCount, 1);
  assert.equal((summary.commercial as any).cogs, 350);
  assert.equal((summary.commercial as any).grossProfit, 1070);
  assert.equal((summary.commercial as any).netOperatingProfit, 160);
  assert.equal((summary.treasury as any).cashIn, 1000);
  assert.equal((summary.treasury as any).cashOut, 200);
  assert.equal((summary.treasury as any).net, 800);

  // Cross-link: the net-profit report over the same range must show the
  // same 760.00 on its own line, and the same split must reconcile.
  const netProfit = (await service.netProfitReport(RANGE, AUTH)) as any;
  assert.equal(netProfit.lines.expensesTotal, 910);
  assert.equal(netProfit.lines.recordedExpensesTotal, 150);
  assert.equal(netProfit.lines.operatingMaterialsTotal, 760);
  assert.equal(netProfit.lines.operatingMaterialsAccountCode, '6900');
  assert.equal(netProfit.lines.operatingMaterialsLabel, 'مواد تشغيل مصروفة (6900)');
  assert.equal(netProfit.lines.netOperatingProfit, 160);
  assert.equal(netProfit.reconciliation.recordedExpensesTotal, 150);
  assert.equal(netProfit.reconciliation.operatingMaterialsTotal, 760);
  assert.equal(
    netProfit.reconciliation.recordedExpensesTotal + netProfit.reconciliation.operatingMaterialsTotal,
    netProfit.lines.expensesTotal,
  );
  assert.equal(netProfit.reconciliation.expectedNetOperatingProfit, netProfit.lines.netOperatingProfit);

  // Case 2: no final-issue row — the split is 0 and the old totals stand.
  const plainService = makeService(false);
  const plainSummary = await plainService.reportSummary(RANGE, AUTH);
  assert.equal((plainSummary.expenses as any).total, 150);
  assert.equal((plainSummary.expenses as any).count, 2);
  assert.equal((plainSummary.expenses as any).recordedTotal, 150);
  assert.equal((plainSummary.expenses as any).operatingMaterialsTotal, 0);
  assert.equal((plainSummary.expenses as any).operatingMaterialsAccountCode, '6900');
  assert.equal((plainSummary.commercial as any).netOperatingProfit, 920);
  const plainNetProfit = (await plainService.netProfitReport(RANGE, AUTH)) as any;
  assert.equal(plainNetProfit.lines.expensesTotal, 150);
  assert.equal(plainNetProfit.lines.recordedExpensesTotal, 150);
  assert.equal(plainNetProfit.lines.operatingMaterialsTotal, 0);
  assert.equal(plainNetProfit.lines.netOperatingProfit, 920);
  assert.equal(plainNetProfit.reconciliation.expectedNetOperatingProfit, 920);

  // Case 3 — R10-P0-9 A2: the frontend renders the 6900 split in both
  // reports. Source pins on the real files (see the header): each pin
  // below fails on the pre-fix tree, where `operatingMaterials` had
  // zero hits across frontend/src.
  const FRONTEND = join(__dirname, '..', '..', '..', 'frontend', 'src');
  const readFrontend = (relative: string): string => readFileSync(join(FRONTEND, relative), 'utf8');
  const treasurySrc = readFrontend('features/reports/components/sections/TreasuryReportSection.tsx');
  const netProfitSrc = readFrontend('features/reports/components/sections/NetProfitReportSection.tsx');
  const reportsApiSrc = readFrontend('features/reports/api/reports.api.ts');
  const summaryTypeA = readFrontend('types/domain-models/reports.ts');
  const summaryTypeB = readFrontend('types/domain/reporting.ts');
  const controllerSrc = readFrontend('features/reports/hooks/useReportsWorkspaceController.ts');

  // Treasury renders recorded + 6900 = total (never the blended total
  // alone) and cross-links to the net-profit tab.
  assert.ok(
    treasurySrc.includes('report?.expenses.operatingMaterialsTotal'),
    'treasury must read the 6900 split off report.expenses',
  );
  assert.ok(
    treasurySrc.includes('report?.expenses.recordedTotal'),
    'treasury must read the recorded-expenses split off report.expenses',
  );
  assert.ok(
    treasurySrc.includes('مواد تشغيل مصروفة (6900)') || treasurySrc.includes('operatingMaterialsLabel'),
    'treasury must render the 6900 line under its account label',
  );
  assert.ok(treasurySrc.includes('to="/reports/net_profit"'), 'treasury must cross-link to the net-profit tab');

  // Net-profit rows break out the same split beside the blended total,
  // and cross-link back to the treasury tab.
  assert.ok(
    netProfitSrc.includes('lines.recordedExpensesTotal'),
    'net-profit rows must render the recorded-expenses split',
  );
  assert.ok(netProfitSrc.includes('lines.operatingMaterialsTotal'), 'net-profit rows must render the 6900 split');
  assert.ok(
    netProfitSrc.includes('مواد تشغيل مصروفة (6900)') || netProfitSrc.includes('operatingMaterialsLabel'),
    'net-profit must render the 6900 line under its account label',
  );
  assert.ok(netProfitSrc.includes('to="/reports/treasury"'), 'net-profit must cross-link to the treasury tab');
  // A missing range is "still loading", never the load-failed error:
  // before this package the section showed "تعذر تحميل تقرير صافي
  // الربح" whenever the summary had not delivered a range yet.
  assert.ok(
    netProfitSrc.includes('if (!from || !to)'),
    'net-profit must treat a missing range as loading, not as a load error',
  );

  // Types carry the split under the backend field names exactly.
  for (const [name, src] of [
    ['types/domain-models/reports.ts', summaryTypeA],
    ['types/domain/reporting.ts', summaryTypeB],
  ] as const) {
    assert.ok(src.includes('recordedTotal'), `${name} ReportSummary.expenses must declare recordedTotal`);
    assert.ok(
      src.includes('operatingMaterialsTotal'),
      `${name} ReportSummary.expenses must declare operatingMaterialsTotal`,
    );
    assert.ok(
      src.includes('operatingMaterialsAccountCode'),
      `${name} ReportSummary.expenses must declare operatingMaterialsAccountCode`,
    );
  }
  assert.ok(
    reportsApiSrc.includes('recordedExpensesTotal'),
    'NetProfitReport.lines must declare recordedExpensesTotal',
  );
  assert.ok(
    reportsApiSrc.includes('operatingMaterialsTotal'),
    'NetProfitReport.lines must declare operatingMaterialsTotal',
  );
  assert.ok(
    reportsApiSrc.includes('operatingMaterialsAccountCode'),
    'NetProfitReport.lines must declare operatingMaterialsAccountCode',
  );
  assert.ok(
    reportsApiSrc.includes('operatingMaterialsLabel'),
    'NetProfitReport.lines must declare operatingMaterialsLabel',
  );

  // The summary query must run on the treasury + net-profit tabs: it
  // ran only on overview/sales/purchases, so on a direct landing the
  // report was null and both tabs showed their empty/error states.
  assert.ok(
    controllerSrc.includes("['overview', 'sales', 'purchases', 'treasury', 'net_profit']"),
    'the reports summary query must be enabled on the treasury and net-profit tabs',
  );

  console.log('reports-financial-summary.spec: ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
