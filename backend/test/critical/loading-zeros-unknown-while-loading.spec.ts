// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * New file: backend/test/critical/loading-zeros-unknown-while-loading.spec.ts
 * Pins INV-USERS-TAB-BADGE-UNKNOWN-WHILE-LOADING for the remaining
 * loading-zero surfaces (Round 11), driving the REAL shared gate in
 * frontend/src/shared/utils/count-badge.ts (imported from
 * production code) plus source pins on the screens that render
 * the counts and money.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because the frontend package is ESM
 * ("type": "module") and ts-node's CJS loader refuses it — so its
 * imports MUST carry the explicit `.ts` extensions Node ESM
 * resolution needs. The backend tsconfig (CommonJS, no
 * allowImportingTsExtensions) rejects exactly those extensions
 * (TS5097), so type-checking this file would fail the repo
 * typecheck on import syntax alone. Do NOT "fix" this by dropping
 * the extensions (plain Node would fail to resolve) or by moving
 * the spec under ts-node (CJS require of the ESM helper fails).
 *
 * WHAT WAS FOUND: badges, pills, KPI cards and report numerics
 * outside their query feedback rendered placeholder zeros while
 * loading (or after an error), then filled — the first paint
 * claimed measured zeros the screen had not measured. Surfaces:
 * the reports overview section (chart fallback boxes, margin
 * donut and breakdown, sale/purchase/profit rows, executive
 * clusters) and the range-card health rows behind it; the sales
 * register pills; the customers page badge, stats grid and
 * register pills; the van financial-ledger KPI cards and table
 * count; the van pre-sales KPI cards and converted filter count;
 * the van load-requisitions KPI cards and filter bar (gated on
 * the all-stats query that feeds them); the transfers monitor
 * pill and the transfers spotlight cards; and the van trips
 * total-records count.
 *
 * THE RULE: counts render through the shared count-badge gate
 * and money/percent values render an em dash while unknown,
 * where unknown is loading or errored for the owning query; a
 * genuinely measured zero still shows as zero once settled.
 *
 * RED: run this spec BEFORE the fix — the gate cases pass (the
 * shared helper already exists) but every wiring pin fails,
 * because none of these surfaces consulted a loading flag.
 *
 * Run with plain Node from `backend/` (NOT ts-node: the frontend
 * package is ESM, so ts-node's CJS loader refuses it):
 *   `node test/critical/loading-zeros-unknown-while-loading.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively; the `.ts`
 * extensions on the imports below are what ESM resolution needs.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCountBadge } from '../../../frontend/src/shared/utils/count-badge.ts';

const INV = 'INV-USERS-TAB-BADGE-UNKNOWN-WHILE-LOADING';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '../../..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function pin(src: string, expr: string, label: string): void {
  assert.ok(src.includes(expr), `${label} must render through the unknown gate: ${expr}`);
}

function main(): void {
  // Gate truth table.
  assert.equal(resolveCountBadge({ isUnknown: true, count: 0 }), '—', 'still loading shows unknown, never 0 — the bug');
  assert.equal(resolveCountBadge({ isUnknown: true, count: 5 }), '—', 'unknown wins over any placeholder value');
  assert.equal(resolveCountBadge({ isUnknown: false, count: 0 }), 0, 'a genuinely measured zero still shows as 0');
  assert.equal(resolveCountBadge({ isUnknown: false, count: 3 }), 3, 'a settled count shows as-is');
  console.log('  gate truth table passed');

  // Reports overview: loading flags join the Pick, one unknown
  // flag gates every ungated numeric and the donut.
  const overview = read('frontend/src/features/reports/components/sections/OverviewReportSection.tsx');
  pin(overview, "'accountingFinancialSummaryLoading'", 'overview Pick');
  pin(overview, "'accountingCashMovementLoading'", 'overview Pick');
  pin(
    overview,
    'const isUnknown = Boolean(reportQuery.isLoading || reportQuery.isError || accountingFinancialSummaryLoading || accountingCashMovementLoading);',
    'overview unknown flag',
  );
  for (const expr of [
    "value: isUnknown ? '—' : formatCurrency(findVal('إجمالي البيع'))",
    "value: isUnknown ? '—' : formatPercent(marginPct)",
    'progressBar: isUnknown ? undefined : Math.min(100, Math.max(0, marginPct))',
    "<strong>{isUnknown ? '—' : formatCurrency(netSales)}</strong>",
    "{isUnknown ? '—' : `${cogsPercent.toFixed(1)}%`}",
    "{isUnknown ? '—' : `${grossMarginPercent.toFixed(1)}%`}",
    'resolveCountBadge({ isUnknown, count: report?.sales.count || 0 })',
    'resolveCountBadge({ isUnknown, count: report?.purchases.count || 0 })',
    "<strong>{isUnknown ? '—' : formatCurrency(netCashMovement)}</strong>",
  ]) {
    pin(overview, expr, 'overview numeric');
  }
  assert.ok(!overview.includes('<strong>{report?.sales.count || 0}</strong>'), 'raw sales count must be gone');
  assert.ok(!overview.includes('>\n                    {cogsPercent.toFixed(1)}%'), 'raw cogs percent must be gone');
  console.log('  reports overview pins passed');

  // Range-card health rows: gated per owning source in metrics,
  // flags supplied by the workspace controller.
  const metrics = read('frontend/src/features/reports/hooks/useReportsWorkspaceMetrics.ts');
  for (const expr of [
    "value: inventoryUnknown ? '—' : `${inventoryQuery.data?.summary?.outOfStock ?? 0} صنف`",
    "value: salesUnknown ? '—' : formatCurrency(report?.sales.netSales",
    "value: netCashUnknown ? '—' : formatCurrency(report?.treasury.net",
    "value: balancesUnknown ? '—' : `${balancesQuery.data?.summary?.totalItems ?? 0} عميل`",
    "value: employeesUnknown ? '—' : `${employeesQuery?.data?.summary?.totalUsers ?? 0} موظف`",
  ]) {
    pin(metrics, expr, 'health row');
  }
  const reportsController = read('frontend/src/features/reports/hooks/useReportsWorkspaceController.ts');
  pin(reportsController, 'reportUnknown: reportQuery.isLoading || reportQuery.isError,', 'health row flags');
  pin(
    reportsController,
    'accountingReceivablesPayablesUnknown: accountingReceivablesPayablesQuery.isLoading || accountingReceivablesPayablesQuery.isError,',
    'health row flags',
  );
  console.log('  health row pins passed');

  // Sales register pills.
  const sales = read('frontend/src/features/sales/components/SalesRegisterCard.tsx');
  pin(sales, 'const isUnknown = isLoading || isError;', 'sales register unknown flag');
  pin(sales, 'resolveCountBadge({ isUnknown, count: totalItems })', 'sales invoices pill');
  pin(sales, "{isUnknown ? '—' : `${rangeStart}-${rangeEnd}`}", 'sales range pill');
  pin(sales, "{isUnknown ? '—' : formatCurrency(totalSales)}", 'sales total pill');
  console.log('  sales register pins passed');

  // Customers page badge/stats and register pills.
  const customers = read('frontend/src/features/customers/pages/CustomersPage.tsx');
  pin(
    customers,
    'const isUnknown = controller.customersQuery.isLoading || controller.customersQuery.isError;',
    'customers unknown flag',
  );
  pin(customers, 'resolveCountBadge({ isUnknown, count: controller.summary?.totalCustomers || 0 })', 'customers count');
  pin(customers, "value: isUnknown ? '—' : formatCurrency(controller.totalBalance)", 'customers balance stat');
  pin(customers, "value: isUnknown ? '—' : formatCurrency(controller.totalCredit)", 'customers credit stat');
  pin(customers, 'resolveCountBadge({ isUnknown, count: controller.vipCount })', 'customers vip stat');
  const customersRegister = read('frontend/src/features/customers/pages/customers-page/CustomersRegisterCard.tsx');
  pin(
    customersRegister,
    'const isUnknown = props.customersQuery.isLoading || props.customersQuery.isError;',
    'customers register unknown flag',
  );
  pin(
    customersRegister,
    'resolveCountBadge({ isUnknown, count: props.summary?.totalCustomers || props.rows.length })',
    'customers results pill',
  );
  pin(customersRegister, "isUnknown ? '—' : formatCurrency(props.totalBalance)", 'customers balance pill');
  console.log('  customers pins passed');

  // Van financial ledger KPI cards and table count.
  const ledgerTab = read('frontend/src/features/delivery-reps/components/VanFinancialLedgerAdminTab.tsx');
  pin(ledgerTab, '<LedgerKpiCards summary={summary} isUnknown={isLoading || isError} />', 'ledger KPI wiring');
  pin(ledgerTab, 'isUnknown={isLoading || isError}', 'ledger table wiring');
  const ledgerKpi = read('frontend/src/features/delivery-reps/components/van-financial-ledger/ledger-kpi-cards.tsx');
  for (const field of [
    'totalPendingShortages',
    'totalSettledShortages',
    'totalPushedToPayroll',
    'totalCommissions',
    'netRepBalance',
  ]) {
    pin(ledgerKpi, `{isUnknown ? '—' : summary.${field}.toFixed(2)}`, 'ledger KPI money');
  }
  const ledgerTable = read('frontend/src/features/delivery-reps/components/van-financial-ledger/ledger-table.tsx');
  pin(ledgerTable, 'resolveCountBadge({ isUnknown, count: displayItems.length })', 'ledger table count');
  console.log('  van ledger pins passed');

  // Van pre-sales KPI cards and converted filter count.
  const preSalesTab = read('frontend/src/features/delivery-reps/components/VanPreSalesAdminTab.tsx');
  pin(preSalesTab, 'isUnknown={isLoading || isError}', 'pre-sales wiring');
  const preSalesKpi = read('frontend/src/features/delivery-reps/components/van-presales/pre-sales-kpi-cards.tsx');
  for (const field of ['pendingCount', 'approvedCount', 'rejectedCount']) {
    pin(preSalesKpi, `resolveCountBadge({ isUnknown, count: ${field} })`, 'pre-sales KPI count');
  }
  pin(preSalesKpi, "{isUnknown ? '—' : <>", 'pre-sales KPI money');
  const preSalesFilter = read('frontend/src/features/delivery-reps/components/van-presales/pre-sales-filter-bar.tsx');
  pin(preSalesFilter, 'resolveCountBadge({ isUnknown, count: convertedCount })', 'pre-sales converted count');
  console.log('  van pre-sales pins passed');

  // Van load requisitions: gated on the all-stats query.
  const requisitionsTab = read('frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.tsx');
  pin(requisitionsTab, 'isLoading: isAllStatsLoading, isError: isAllStatsError', 'requisitions all-stats flags');
  assert.equal(
    (requisitionsTab.match(/isUnknown=\{isAllStatsLoading \|\| isAllStatsError\}/g) || []).length,
    2,
    'both requisitions KPI cards and filter bar gate on the all-stats query',
  );
  const requisitionsKpi = read(
    'frontend/src/features/delivery-reps/components/van-load-requisitions/requisitions-kpi-cards.tsx',
  );
  for (const field of ['pendingCount', 'dispatchedCount', 'rejectedCount', 'totalCount']) {
    pin(requisitionsKpi, `resolveCountBadge({ isUnknown, count: ${field} })`, 'requisitions KPI count');
  }
  const requisitionsFilter = read(
    'frontend/src/features/delivery-reps/components/van-load-requisitions/requisitions-filter-bar.tsx',
  );
  pin(requisitionsFilter, 'resolveCountBadge({ isUnknown, count: pendingCount })', 'requisitions filter pending');
  pin(requisitionsFilter, 'resolveCountBadge({ isUnknown, count: totalCount })', 'requisitions filter total');
  console.log('  van requisitions pins passed');

  // Transfers monitor pill and spotlight builder (transfers only).
  const transferCard = read('frontend/src/features/inventory/components/sections/TransferMonitorCard.tsx');
  pin(
    transferCard,
    'resolveCountBadge({ isUnknown: isLoading || isError, count: pendingTransfersCount })',
    'transfers pending pill',
  );
  pin(
    transferCard,
    'resolveCountBadge({ isUnknown: isLoading || isError, count: transferTotalItems })',
    'transfers total pill',
  );
  const spotlight = read('frontend/src/features/inventory/lib/inventory-workspace.helpers.ts');
  pin(spotlight, 'transfersUnknown?: boolean;', 'spotlight unknown flag');
  pin(
    spotlight,
    'resolveCountBadge({ isUnknown: Boolean(transfersUnknown), count: pendingTransfers })',
    'spotlight pending',
  );
  pin(
    spotlight,
    'resolveCountBadge({ isUnknown: Boolean(transfersUnknown), count: transferSummary.totalItems })',
    'spotlight total',
  );
  pin(spotlight, "value: transfersUnknown ? '—' :", 'spotlight action');
  const inventoryController = read('frontend/src/features/inventory/hooks/useInventoryWorkspaceController.ts');
  pin(inventoryController, 'transfersUnknown: transfersQuery.isLoading || transfersQuery.isError,', 'spotlight wiring');
  console.log('  transfers pins passed');

  // Van trips total-records count.
  const trips = read('frontend/src/features/delivery-reps/components/VanTripsTab.tsx');
  pin(
    trips,
    'resolveCountBadge({ isUnknown: isTripsLoading || isTripsError, count: trips.length })',
    'trips total count',
  );
  console.log('  van trips pin passed');

  // The invariant entry exists exactly once and covers the new
  // surfaces (never quote another INV id literally inside an INV
  // entry — the exactly-once guard counts occurrences).
  const invariants = read('ARCHITECTURE_INVARIANTS.md');
  const invCount = (invariants.match(new RegExp(INV, 'g')) || []).length;
  assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the INV exactly once');
  const invLine = invariants.split('\n').find((line) => line.startsWith(`- ${INV}`));
  assert.ok(invLine, 'the invariant entry line must exist');
  for (const phrase of [
    'reports overview',
    'health rows',
    'sales register pills',
    'customers badge',
    'financial-ledger KPI',
    'pre-sales KPI',
    'load-requisitions KPI',
    'transfers pill',
    'spotlight',
    'trips total-records',
    'loading-zeros-unknown-while-loading.spec.ts',
  ]) {
    assert.ok(invLine.includes(phrase), `the invariant must cover: ${phrase}`);
  }
  console.log('  invariant pin passed');

  console.log('loading zeros unknown-while-loading checks passed');
}

main();
