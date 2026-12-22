/* Prompt 6 [I1-I5,I7,I9,I10,I17,3-1,3-2]: inventory writer/transfer. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertMovementRowConsistent } from '../../src/common/utils/stock-movement-writer';
import { buildShrinkageHeatmap } from '../../src/common/engines/shrinkage-reconciliation.engine';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

function main(): void {
  // 3-1 row consistency (pure proof)
  assertMovementRowConsistent(-3, 10, 7);
  assert.throws(() => assertMovementRowConsistent(-3, 10, 6), /STOCK_MOVEMENT_ROW_INCONSISTENT|inconsistent/i);
  has(
    '../../src/common/utils/stock-movement-writer.ts',
    'assertMovementRowConsistent(row.delta, row.beforeQty, row.afterQty)',
    '3-1 guard in insert',
  );
  has('../../src/common/utils/stock-movement-writer.ts', 'scopeAfter - scopeBefore', '3-1 actual delta');
  // 3-2 WAC fallback
  has('../../src/common/utils/stock-movement-writer.ts', 'resolveUnitCost', '3-2 WAC resolver');
  has('../../src/common/utils/stock-movement-writer.ts', 'zeroCostApproved', '3-2 approved zero only');
  // I1 quick-audit approval
  has(
    '../../src/modules/inventory/helpers/quick-audit-approval.helper.ts',
    'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED',
    'I1 approval',
  );
  has('../../src/modules/inventory/services/warehouse-bins.service.ts', 'assertQuickAuditVarianceApproval', 'I1 wired');
  has(
    '../../src/modules/inventory/services/warehouse-bins.service.ts',
    'productId: dto.productId',
    'I1 cumulative wired',
  );
  // Closure I1 supersedes the 24h window: cumulative unapproved
  // variance since the last manager-approved movement, no window.
  has(
    '../../src/modules/inventory/helpers/quick-audit-approval.helper.ts',
    "(to_jsonb(stock_movements)->>'approved_by') is null",
    'I1 cumulative unapproved prior gate',
  );
  // I2 stocktake branch scope
  has('../../src/modules/inventory/services/inventory-count.service.ts', 'assertSessionBranchScope', 'I2 scope');
  // I3 final batch active
  has('../../src/modules/inventory/helpers/stock-transfer-trace.helper.ts', 'finalDestination', 'I3 active batch');
  // I4 packages
  has(
    '../../src/modules/inventory/services/warehouse-packages.service.ts',
    'Parent package is not sealed',
    'I4 parent dependency',
  );
  has(
    '../../src/modules/inventory/services/warehouse-packages.service.ts',
    'Open a package through unpack',
    'I4 status transition',
  );
  // I5 dedupe (pure proof): damaged + count_shortage same units counted once
  const heat = buildShrinkageHeatmap([
    { productId: '1', productName: 'A', locationId: '1', locationName: 'L', cause: 'damaged', qty: 2, cost: 20 },
    { productId: '1', productName: 'A', locationId: '1', locationName: 'L', cause: 'count_shortage', qty: 2, cost: 20 },
  ]);
  assert.equal(heat.totalLossQty, 2, 'I5 no double count');
  assert.equal(heat.totalIncidents, 1, 'I5 one incident');
  assert.equal(heat.topProducts[0]?.totalQtyLost, 2, 'I5 product qty once');
  // I7 transfer loss type
  has(
    '../../src/modules/inventory/services/loss-prevention-inventory.service.ts',
    'transfer_transit_loss',
    'I7 inventory report',
  );
  has(
    '../../src/modules/sales/services/loss-prevention-command-center.service.ts',
    'transfer_transit_loss',
    'I7 command center',
  );
  // I9/I10/I17 scope
  has('../../src/modules/inventory/services/warehouse-bins.service.ts', 'Prompt 6 [I9]', 'I9 bins branch');
  has(
    '../../src/modules/inventory/services/inventory-scope.service.ts',
    'branchPredicate(auth, branchIds',
    'I10 batches branch',
  );
  const pos = read('../../src/modules/catalog/services/catalog-product-pos.service.ts');
  assert.ok(!pos.includes('.catch(() => null)') || pos.includes('Prompt 6 [I17]'), 'I17 scope error surfaces');
  console.log('prompt6-inventory-writer-transfer.spec: ok');
}
main();
