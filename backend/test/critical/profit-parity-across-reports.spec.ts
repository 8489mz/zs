/*
 * One tenant, one set of documents, one net profit.
 *
 * On the real migrated schema every document is posted through the real
 * posting service, then the same figure is read from reportSummary,
 * netProfitReport, the manager dashboard, the sum of the daily rollups and
 * the ledger income statement. The documents cover exclusive and inclusive
 * tax, a service, a sale return, an expense, a cancelled expense, a payroll
 * accrual, a tip and a freelance delivery fee.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Logger } from '@nestjs/common';
import { bootMigratedDb, seedVanTenant } from '../helpers/migrated-van-tenant';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingService } from '../../src/modules/accounting/accounting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { DailyCommercialRollupService } from '../../src/modules/reports/services/daily-commercial-rollup.service';
import { ManagerDashboardService } from '../../src/modules/manager-actions/manager-dashboard.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't-parity';
const EXPECTED_NET = 1160;

async function main(): Promise<void> {
  const db = await bootMigratedDb();
  const anyDb = db as any;
  try {
    const seeded = await seedVanTenant(db, TENANT);
    const scope = { tenant_id: TENANT, account_id: seeded.accountId };
    const insert = async (table: string, values: Record<string, unknown>): Promise<number> => {
      const row = await anyDb.insertInto(table).values(values).returning(['id']).executeTakeFirstOrThrow();
      return Number(row.id);
    };
    const userId = await insert('users', {
      ...scope,
      username: 'parity-admin',
      password_hash: 'x',
      password_salt: 'x',
      role: 'admin',
      is_active: true,
    });
    const auth = {
      userId,
      sessionId: 'parity',
      username: 'parity-admin',
      role: 'admin',
      permissions: ['reports', 'accounting'],
      tenantId: TENANT,
      accountId: seeded.accountId,
    } as unknown as AuthContext;
    await anyDb
      .updateTable('settings')
      .set({ value: JSON.stringify('UTC') })
      .where('tenant_id', '=', TENANT)
      .where('key', '=', 'timezone')
      .execute();

    const foundation = new AccountingTenantFoundationService();
    const posting = new AccountingPostingService(foundation);
    const post = <T>(fn: (trx: any) => Promise<T>): Promise<T> => db.transaction().execute(fn);

    const dayKey = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    const firstDay = dayKey(3);
    const secondDay = dayKey(2);
    const thirdDay = dayKey(1);
    const noon = (day: string) => `${day}T12:00:00.000Z`;
    const productId = seeded.productIds[0];

    const sale = async (
      docNo: string,
      day: string,
      money: Record<string, unknown>,
      line: { qty: number; cost: number; total: number },
    ) => {
      const saleId = await insert('sales', {
        ...scope,
        doc_no: docNo,
        branch_id: seeded.branchId,
        location_id: seeded.warehouseId,
        created_by: userId,
        created_at: noon(day),
        status: 'posted',
        payment_type: 'cash',
        payment_channel: 'cash',
        ...money,
      });
      await insert('sale_payments', { ...scope, sale_id: saleId, payment_channel: 'cash', amount: money.total });
      const itemId = await insert('sale_items', {
        ...scope,
        sale_id: saleId,
        product_id: productId,
        product_name: 'item',
        qty: line.qty,
        unit_price: line.total / line.qty,
        line_total: line.total,
        cost_price: line.cost,
        unit_multiplier: 1,
      });
      await post((trx) => posting.postSale(trx, saleId, auth));
      return { saleId, itemId };
    };

    // Exclusive tax: 1000 + 140. Cost 10 x 30.
    const exclusive = await sale(
      'S-EXC',
      firstDay,
      { subtotal: 1000, tax_amount: 140, total: 1140, paid_amount: 1140, prices_include_tax: false },
      { qty: 10, cost: 30, total: 1000 },
    );
    // Inclusive tax: 570 on the shelf, 70 of it tax. Cost 5 x 40.
    await sale(
      'S-INC',
      secondDay,
      { subtotal: 570, tax_amount: 70, total: 570, paid_amount: 570, prices_include_tax: true },
      { qty: 5, cost: 40, total: 570 },
    );
    // Goods 200 plus a courier fee 30 and a tip 20 that are not revenue.
    await sale(
      'S-DLV',
      secondDay,
      {
        subtotal: 200,
        total: 250,
        paid_amount: 250,
        delivery_fee: 30,
        delivery_fee_mode: 'freelance_courier',
        tip_amount: 20,
      },
      { qty: 1, cost: 50, total: 200 },
    );

    const serviceId = await insert('services', {
      ...scope,
      name: 'service',
      amount: 300,
      service_date: noon(thirdDay),
      branch_id: seeded.branchId,
      location_id: seeded.warehouseId,
      created_by: userId,
      is_active: true,
    });
    await post((trx) => posting.postService(trx, serviceId, 1, auth));

    // Return 2 of the 10 exclusive units: 200 + 28 tax, cost 2 x 30.
    const returnId = await insert('return_documents', {
      ...scope,
      doc_no: 'R-1',
      return_type: 'sale',
      invoice_id: exclusive.saleId,
      total: 228,
      refund_method: 'cash',
      settlement_mode: 'refund',
      branch_id: seeded.branchId,
      location_id: seeded.warehouseId,
      created_by: userId,
      created_at: noon(thirdDay),
    });
    await insert('return_items', {
      ...scope,
      return_document_id: returnId,
      sale_item_id: exclusive.itemId,
      product_id: productId,
      product_name: 'item',
      qty: 2,
      unit_total: 114,
      line_total: 228,
      cost_price: 30,
      allocated_tax: 28,
    });
    await post((trx) => posting.postSalesReturn(trx, returnId, auth));

    const expense = async (title: string, amount: number) => {
      const expenseId = await insert('expenses', {
        ...scope,
        title,
        amount,
        expense_date: noon(thirdDay),
        branch_id: seeded.branchId,
        location_id: seeded.warehouseId,
        created_by: userId,
      });
      await post((trx) => posting.postExpense(trx, expenseId, auth));
      return expenseId;
    };
    await expense('rent', 50);
    const cancelledId = await expense('cancelled', 400);
    await post((trx) => posting.postExpenseReversal(trx, cancelledId, 'cancelled', auth));
    await anyDb
      .updateTable('expenses')
      .set({ cancelled_at: noon(thirdDay), cancelled_by: userId })
      .where('id', '=', cancelledId)
      .where('tenant_id', '=', TENANT)
      .execute();

    const accountByType = async (type: string): Promise<number> => {
      const row = await anyDb
        .selectFrom('accounting_accounts')
        .select('id')
        .where('tenant_id', '=', TENANT)
        .where('account_type', '=', type)
        .orderBy('code', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      return Number(row.id);
    };
    const expenseAccount = await accountByType('expense');
    const liabilityAccount = await accountByType('liability');
    const journal = (
      sourceType: string,
      sourceId: number,
      lines: Array<{ accountId: number; debit: number; credit: number; costCenterId?: number }>,
    ) =>
      post((trx) =>
        posting.postDomainJournal(trx, {
          sourceType,
          sourceId,
          tenantId: TENANT,
          accountId: seeded.accountId,
          entryDate: thirdDay,
          description: sourceType,
          createdBy: userId,
          lines: lines.map((line) => ({ description: sourceType, partnerType: 'none', partnerId: null, ...line })),
        } as any),
      );
    await journal('hr_payroll_accrual', 1, [
      { accountId: expenseAccount, debit: 100, credit: 0 },
      { accountId: liabilityAccount, debit: 0, credit: 100 },
    ]);

    // ---- One net profit everywhere ----
    const reports = new ReportsService(db);
    const range = { from: `${firstDay}T00:00:00.000Z`, to: `${thirdDay}T23:59:59.999Z` };
    const summary = (await reports.reportSummary(range, auth)) as any;
    assert.equal(summary.commercial.netOperatingProfit, EXPECTED_NET, 'financial summary');
    assert.equal(summary.sales.netSales, 1800, 'net of tax, returns, courier fee and tip');
    assert.equal(summary.commercial.cogs, 490);

    const netProfit = (await reports.netProfitReport(range, auth)) as any;
    assert.equal(netProfit.lines.netOperatingProfit, EXPECTED_NET, 'net profit report');

    const dashboard = (await new ManagerDashboardService(db).overview(auth)) as any;
    assert.equal(dashboard.profitSummary.netProfit, EXPECTED_NET, 'manager dashboard');

    const rollups = new DailyCommercialRollupService(db);
    const total = { sales: 0, returns: 0, cogs: 0, gross: 0, expenses: 0, net: 0 };
    for (const day of [firstDay, secondDay, thirdDay]) {
      const row = await rollups.computeAndStoreDailyRollup(TENANT, day);
      assert.equal(row.grossProfit, row.salesTotal - row.returnsTotal - row.cogsTotal, `${day}: gross reconciles`);
      assert.equal(row.netProfit, row.grossProfit - row.expensesTotal, `${day}: net reconciles`);
      total.sales += row.salesTotal;
      total.returns += row.returnsTotal;
      total.cogs += row.cogsTotal;
      total.gross += row.grossProfit;
      total.expenses += row.expensesTotal;
      total.net += row.netProfit;
    }
    assert.deepEqual(total, { sales: 2000, returns: 200, cogs: 490, gross: 1310, expenses: 150, net: EXPECTED_NET });

    const accounting = new AccountingService(db, foundation, posting);
    // The books date a cancellation on the day it happens (today), while the
    // operational reports drop the cancelled expense from its own day. So the
    // ledger agrees over any range that holds both days, and before that still
    // carries the 400 the later reversal takes back.
    const ledgerProfit = async (dateTo: string): Promise<number> => {
      const statement = (await accounting.getFinancialSummary({ date_from: firstDay, date_to: dateTo }, auth)) as any;
      return statement.cards.netProfit;
    };
    assert.equal(await ledgerProfit(dayKey(0)), EXPECTED_NET, 'ledger income statement');
    assert.equal(await ledgerProfit(thirdDay), EXPECTED_NET - 400, 'ledger before the reversal date');

    // ---- Cost center report: book digits, no year-closing lines ----
    const costCenterId = await insert('cost_centers', { ...scope, code: 'CC1', name: 'CC', is_active: true });
    await journal('manual', 2, [
      { accountId: expenseAccount, debit: 0.1, credit: 0, costCenterId },
      { accountId: expenseAccount, debit: 0.2, credit: 0, costCenterId },
      { accountId: liabilityAccount, debit: 0, credit: 0.3 },
    ]);
    // The posting core only accepts a closing entry at a real year end, so the
    // report's input is written as rows here.
    const closingId = await insert('journal_entries', {
      ...scope,
      entry_no: 'JE-CLOSE',
      entry_date: thirdDay,
      description: 'closing',
      source_type: 'fiscal_year_closing',
      source_id: 3,
      status: 'posted',
      created_by: userId,
    });
    for (const line of [
      { account_id: liabilityAccount, debit: 0.3, credit: 0 },
      { account_id: expenseAccount, debit: 0, credit: 0.3, cost_center_id: costCenterId },
    ]) {
      await insert('journal_entry_lines', { ...scope, journal_entry_id: closingId, description: 'closing', ...line });
    }
    const costCenter = (await accounting.getCostCenterReport(costCenterId, auth)) as any;
    assert.equal(costCenter.summary.totalDebit, 0.3, 'rounded at book digits');
    assert.equal(costCenter.summary.totalCredit, 0, 'year closing is not cost center activity');
    assert.equal(costCenter.summary.totalExpenses, 0.3);
    assert.equal(costCenter.summary.netProfit, -0.3);
    assert.equal(costCenter.summary.linesCount, 2);
  } finally {
    await db.destroy();
  }
  console.log('profit parity across reports passed');
}

Logger.overrideLogger(false);
main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
