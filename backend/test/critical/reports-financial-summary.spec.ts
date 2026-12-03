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
 */
import { strict as assert } from 'node:assert';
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
const AUTH = { tenantId: 'tenant-a', accountId: 'account-a' } as never;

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

  console.log('reports-financial-summary.spec: ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
