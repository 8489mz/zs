/*
 * «المبيع بالصنف» tab (2026-12-31, Emad supervisor request): per
 * item loaded / sold / returned / remaining so the vehicle count
 * reconciles in one screen. Drives the REAL aggregation shared with
 * the custody table classification.
 */
import { strict as assert } from 'node:assert';
import { aggregateSoldByItem } from '../../src/modules/delivery-reps/van-reports/van-reports-items.helper';
import {
  VAN_REPORT_TABS,
  VAN_REPORT_TAB_NAMES,
} from '../../src/modules/delivery-reps/van-reports/van-reports-tabs.service';

async function main() {
  // Supervisor example: loaded 20 volt, returned with none -> sold 20, remaining 0.
  const example = aggregateSoldByItem(
    [],
    [
      { productId: 1, movementType: 'van_load_in', qty: 20 },
      { productId: 1, movementType: 'van_sale', qty: -20 },
    ],
  );
  assert.deepEqual(example.get(1), {
    openingQty: 0,
    loadedQty: 20,
    soldQty: 20,
    returnedQty: 0,
    remainingQty: 0,
  });

  // Opening overnight stock + load - sale + approved/provisional return.
  const withReturn = aggregateSoldByItem(
    [{ productId: 2, qty: 5 }],
    [
      { productId: 2, movementType: 'van_load_in', qty: 10 },
      { productId: 2, movementType: 'van_sale', qty: -8 },
      { productId: 2, movementType: 'van_sale_return_provisional', qty: 3 },
      { productId: 3, movementType: 'van_load_in', qty: 4 },
      { productId: 3, movementType: 'van_sale', qty: -1 },
      { productId: 3, movementType: 'sale_cancel', qty: 1 },
    ],
  );
  assert.deepEqual(withReturn.get(2), {
    openingQty: 5,
    loadedQty: 10,
    soldQty: 8,
    returnedQty: 3,
    remainingQty: 10,
  });
  // Cancelled sale nets sold back to zero; goods stay on the vehicle.
  assert.equal(withReturn.get(3)?.soldQty, 0);
  assert.equal(withReturn.get(3)?.remainingQty, 4);

  assert.ok((VAN_REPORT_TABS as readonly string[]).includes('items'));
  assert.equal(VAN_REPORT_TAB_NAMES.items, 'المبيع بالصنف');
  console.log('van-reports-sold-by-item: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
