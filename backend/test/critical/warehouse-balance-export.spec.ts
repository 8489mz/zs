// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain Node ESM spec, see header.
// @ts-nocheck
/*
 * Warehouse current-balance export/print
 * (INV-WAREHOUSE-BALANCE-EXPORT).
 *
 * Source pins: the pure grouping helper excludes zero balances and
 * groups under a per-warehouse headline; both warehouse screens
 * expose the export buttons at the top; the reports balance path
 * (filter all) uses the same grouping while other filters keep
 * their existing semantics.
 *
 * Run with plain Node from backend/:
 *   node test/critical/warehouse-balance-export.spec.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

async function main(): Promise<void> {
  const helper = read('../../../frontend/src/shared/lib/warehouse-balance-export.ts');
  const actions = read('../../../frontend/src/shared/lib/warehouse-balance-export-actions.ts');
  const details = read('../../../frontend/src/features/inventory/pages/WarehouseDetailsPage.tsx');
  const grid = read('../../../frontend/src/features/inventory/pages/WarehousesGridPage.tsx');
  const reports = read('../../../frontend/src/features/reports/hooks/useReportsWorkspaceActions.ts');

  assert.ok(
    helper.includes("mode === 'balance' ? qty <= 0 : !isShort"),
    'balance mode excludes zero, short mode keeps short only',
  );
  assert.ok(helper.includes('minStock > 0 && qty <= minStock'), 'short includes at-or-below minimum when set');
  assert.ok(details.includes('فيه رصيد بس') && details.includes('ناقص بس'), 'detail page must offer the mode toggle');
  assert.ok(grid.includes('فيه رصيد بس') && grid.includes('ناقص بس'), 'warehouses list must offer the mode toggle');
  assert.ok(helper.includes('UNASSIGNED_WAREHOUSE_NAME'), 'unassigned stock must stay explicit');
  assert.ok(helper.includes('رصيده'), 'each group headline must carry its warehouse total');
  assert.ok(actions.includes('downloadExcelFile'), 'Excel must use the existing download helper');
  assert.ok(actions.includes('printHtmlDocument'), 'PDF must use the existing A4 print helper');
  assert.ok(
    details.includes('تصدير PDF') && details.includes('تصدير Excel'),
    'warehouse detail must expose both exports at the top',
  );
  assert.ok(
    grid.includes('تصدير PDF') && grid.includes('تصدير Excel'),
    'warehouses list must expose both exports at the top',
  );
  assert.ok(grid.includes("'كل المخازن'"), 'the list export must cover all warehouses grouped');
  assert.ok(
    reports.includes("if (inventoryFilter === 'all')"),
    'reports balance path must be scoped to the all filter',
  );
  assert.ok(reports.includes('groupWarehouseBalances'), 'reports must use the shared grouping');
  assert.ok(reports.includes("inventoryFilter === 'dead'"), 'dead-stock export semantics must stay');

  const invariants = read('../../../ARCHITECTURE_INVARIANTS.md');
  const invCount = (invariants.match(/INV-WAREHOUSE-BALANCE-EXPORT/g) || []).length;
  assert.equal(invCount, 1, 'INV-WAREHOUSE-BALANCE-EXPORT must appear exactly once in ARCHITECTURE_INVARIANTS.md');

  console.log('warehouse-balance-export: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
