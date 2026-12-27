/**
 * INV-UNIT-BASE-QTY-SINGLE-SOURCE: "quantity in a unit x unit
 * multiplier" goes through unit-base-qty (backend and frontend). The
 * table below is every place that still writes the product itself; it
 * may only shrink. A site is identified by file and expression, so
 * moving lines does not touch the list.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exactBaseQty, roundBaseQty, strictBaseQty } from '../../src/common/utils/unit-base-qty.util';
import { scanUnitMathSource, scanUnitMathTree } from '../helpers/unit-math-scanner';

const SQL = 'SQL aggregate inside a read-only query; the database does the arithmetic';
const OPEN_BRANCH = 'file is being changed on another branch; move when that work lands';

/** file -> [number of sites, reason]. */
const REMAINING: Record<string, [number, string]> = {
  'backend/src/common/utils/unit-base-qty.util.ts': [1, 'the shared function itself'],
  'frontend/src/shared/utils/unit-base-qty.ts': [1, 'the shared function itself'],
  'backend/src/modules/cash-drawer/cash-drawer-compute.service.ts': [2, SQL],
  'backend/src/modules/delivery-reps/services/van-inventory-batches.helper.ts': [1, SQL],
  'backend/src/modules/manager-actions/manager-dashboard.service.ts': [3, SQL],
  'backend/src/modules/reports/helpers/reports-food-waste.helper.ts': [1, SQL],
  'backend/src/modules/reports/helpers/reports-menu-engineering.helper.ts': [1, SQL],
  'backend/src/modules/reports/helpers/reports-summary.helper.ts': [2, SQL],
  'backend/src/modules/reports/reports.service.ts': [1, SQL],
  'backend/src/modules/reports/services/reports-summary.service.ts': [1, SQL],
  'backend/src/modules/sales/helpers/prompt4-sale-gates.helper.ts': [1, OPEN_BRANCH],
  'backend/src/modules/sales/helpers/sales-write.helper.ts': [2, OPEN_BRANCH],
  'backend/src/modules/sales/services/create-sale/prepare-sale-items.ts': [2, OPEN_BRANCH],
  'backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts': [3, OPEN_BRANCH],
  'frontend/src/features/pos/hooks/usePosWorkspace.ts': [1, OPEN_BRANCH],
};

function main(): void {
  const { cases } = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../fixtures/unit-base-qty-cases.json'), 'utf8'),
  );
  for (const row of cases) {
    assert.equal(exactBaseQty(row.qty, row.multiplier), row.exact, `${row.name}: exact`);
    assert.equal(roundBaseQty(row.qty, row.multiplier), row.round3, `${row.name}: 3dp`);
    // Stock columns hold 3dp: there is no finer rounding to ask for.
    assert.equal(
      (roundBaseQty as (...a: number[]) => number)(row.qty, row.multiplier, 4),
      row.round3,
      `${row.name}: 3dp only`,
    );
    const rejection = new Error('rejected');
    const run = () => strictBaseQty(row.qty, row.multiplier, () => rejection);
    if (row.strict === null) assert.throws(run, (error) => error === rejection, `${row.name}: strict rejects`);
    else assert.equal(run(), row.strict, `${row.name}: strict`);
  }

  // The scanner sees each spelling a new hand-written product would take.
  const caught = [
    'const a = qty * multiplier;',
    'const b = Number(line.qty || 0) * Number(line.unit_multiplier || 1);',
    'total += it.qty * (it.unitMultiplier || 1);',
    'const c = cartons * pack.multiplier;',
    'const d = freeUnits * Math.max(0.0001, Number(item.unitMultiplier ?? 1));',
    'const e = sql`sum(si.qty * coalesce(si.unit_multiplier, 1))`;',
  ];
  for (const source of caught) assert.equal(scanUnitMathSource('x.ts', source).length, 1, source);
  const ignored = [
    'const price = retailPrice * multiplier;',
    'const cost = Number(product.cost_price || 0) * Number(item.unitMultiplier || 1);',
    'const pay = hours * overtimeMultiplier;',
    'const base = roundBaseQty(qty, multiplier);',
  ];
  for (const source of ignored) assert.equal(scanUnitMathSource('x.ts', source).length, 0, source);

  const repo = path.resolve(__dirname, '../../..');
  const sites = [
    ...scanUnitMathTree(path.join(repo, 'backend/src'), repo),
    ...scanUnitMathTree(path.join(repo, 'frontend/src'), repo),
  ];
  const found = new Map<string, string[]>();
  for (const site of sites) found.set(site.file, [...(found.get(site.file) || []), `${site.line}: ${site.text}`]);

  for (const [file, list] of found) {
    const allowed = REMAINING[file]?.[0] ?? 0;
    assert.ok(
      list.length <= allowed,
      `${file} multiplies a quantity by a unit multiplier by hand (${list.length} > ${allowed}); use unit-base-qty:\n${list.join('\n')}`,
    );
  }
  for (const [file, [count, reason]] of Object.entries(REMAINING)) {
    assert.equal(found.get(file)?.length ?? 0, count, `${file} (${reason}): lower the pinned count`);
  }
  console.log(`unit-math-single-source: ${cases.length} shared cases, ${sites.length} pinned sites — PASS`);
}

main();
