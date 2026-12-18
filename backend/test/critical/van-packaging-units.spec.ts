/**
 * INV-VAN-PACKAGING-UNITS-ALL (R10-P0-13a): a 3-level product
 * (قطعة ×1 / علبة ×6 / كرتونة ×24) lost its middle level in
 * load/replenishment — every read collapsed packaging to a single
 * unit and a carton-named unit overwrote علبة. Now every read returns
 * packagingUnits[] with all levels, the legacy packagingUnit is the
 * sale-default pack or the largest, the load UI renders a choice per
 * level, and replenishment rounds to that same chosen pack.
 *
 * Run from backend/: npx ts-node --transpile-only test/critical/van-packaging-units.spec.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectPackagingUnits, pickDefaultPackagingUnit } from '../../src/common/utils/packaging-units.util';

const REPO_ROOT = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(REPO_ROOT, p), 'utf8');

function main() {
  // 1. All levels survive, smallest first, base excluded — علبة included.
  const units = collectPackagingUnits([
    { name: 'كرتونة', multiplier: 24, is_base_unit: false },
    { name: 'قطعة', multiplier: 1, is_base_unit: true },
    { name: 'علبة', multiplier: 6, is_base_unit: false },
  ]);
  assert.deepEqual(
    units.map((u) => [u.name, u.multiplier]),
    [
      ['علبة', 6],
      ['كرتونة', 24],
    ],
    'middle unit علبة must not disappear',
  );

  // 2. Legacy single unit: largest pack when no sale default is marked.
  assert.deepEqual(pickDefaultPackagingUnit(units), { name: 'كرتونة', multiplier: 24 });

  // 3. Sale-default pack wins over the largest.
  const withDefault = collectPackagingUnits([
    { name: 'علبة', multiplier: 6, is_sale_unit_default: true },
    { name: 'كرتونة', multiplier: 24 },
  ]);
  assert.deepEqual(pickDefaultPackagingUnit(withDefault), { name: 'علبة', multiplier: 6 });

  // 4. Sale default on the base piece does not become the pack.
  const baseDefault = collectPackagingUnits([
    { name: 'قطعة', multiplier: 1, is_base_unit: true, is_sale_unit_default: true },
    { name: 'علبة', multiplier: 6 },
    { name: 'كرتونة', multiplier: 24 },
  ]);
  assert.deepEqual(pickDefaultPackagingUnit(baseDefault), { name: 'كرتونة', multiplier: 24 });

  // 5. No packaging levels -> empty list, no legacy unit.
  assert.deepEqual(collectPackagingUnits([{ name: 'قطعة', multiplier: 1, is_base_unit: true }]), []);
  assert.equal(pickDefaultPackagingUnit([]), undefined);

  // 6. Backend reads return the full list (source pins).
  const requisitions = read('backend/src/modules/delivery-reps/services/van-requisitions.service.ts');
  assert.ok(requisitions.includes('packagingUnits: uInfo?.packagingUnits || []'), 'requisition list returns all units');
  // Package 3 integration: getDriverAvailableProducts moved verbatim
  // to van-driver-available-products.helper.ts (file-size baseline);
  // the pin follows the moved body, assertion unchanged.
  const driverProducts = read('backend/src/modules/delivery-reps/services/van-driver-available-products.helper.ts');
  assert.ok(
    driverProducts.includes('packagingUnits: unitInfo?.packagingUnits || []'),
    'available products return all units',
  );
  assert.ok(!requisitions.includes("name.includes('كرتون')"), 'keyword overwrite that dropped علبة is gone');
  const catalog = read('backend/src/modules/delivery-reps/services/van-pre-sales/warehouse-catalog.ts');
  assert.ok(catalog.includes('packagingUnits,'), 'warehouse catalog returns all units');
  const activeTrip = read('backend/src/modules/delivery-reps/services/van-trip-lifecycle/get-active-trip.service.ts');
  assert.ok(activeTrip.includes('packagingUnits,'), 'active trip returns all units');

  // 7. Replenishment picks sale-default/largest, not the smallest factor.
  const replenishment = read('backend/src/modules/inventory/services/inventory-replenishment.service.ts');
  assert.ok(replenishment.includes('pickDefaultPackagingUnit(collectPackagingUnits(units))'));
  assert.ok(!replenishment.includes('if (!packagingUnitMap.has(pid))'), 'smallest-factor pick is gone');

  // 8. Load UI renders a choice per level and counts in the chosen level.
  const list = read('frontend/src/features/delivery-reps/components/load-requisition/LoadRequisitionProductList.tsx');
  assert.ok(list.includes('packagingUnits.map((u)'), 'unit choice chips render per level');
  assert.ok(list.includes('handleUpdateProductUnits(prod, Math.floor(total / u.multiplier), total % u.multiplier, u)'));
  const cart = read('frontend/src/features/delivery-reps/components/load-requisition/useRequisitionCart.ts');
  assert.ok(cart.includes('chosenUnit || existingLine?.packagingUnit || product.packagingUnit'));

  // 9. Invariant appears exactly once.
  const invariants = read('ARCHITECTURE_INVARIANTS.md');
  assert.equal((invariants.match(/INV-VAN-PACKAGING-UNITS-ALL/g) || []).length, 1);

  console.log('van-packaging-units: all cases passed');
}

main();
