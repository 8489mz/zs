import assert from 'node:assert/strict';
import { AppError } from '../../src/common/errors/app-error';
import {
  allocatePurchaseInvoiceDiscount,
  buildHistoricCostMap,
  buildNormalizedPurchaseItem,
  buildPurchaseReferenceNote,
  calculatePurchaseStockDecrease,
  calculatePurchaseStockIncrease,
  calculatePurchaseSubtotal,
  ensureAmountWithinOutstanding,
  normalizeOptionalNote,
  normalizePositiveAmount,
  normalizePurchaseScope,
} from '../../src/modules/purchases/helpers/purchases-write.helper';

const normalized = buildNormalizedPurchaseItem(
  { productId: 9, qty: 2, cost: 7.5, unitName: 'علبة', unitMultiplier: 3, name: '' } as never,
  { id: 9, name: 'Coffee', stock_qty: '5' },
);
assert.deepEqual(normalized, {
  productId: 9,
  name: 'Coffee',
  qty: 2,
  bonusQty: 0,
  cost: 7.5,
  oldCostPrice: 0,
  unitName: 'علبة',
  unitMultiplier: 3,
  total: 15,
  isService: false,
  trackSerials: false,
  categoryId: null,
  locationId: null,
  batchNumber: null,
  expiryDate: null,
});
assert.equal(calculatePurchaseSubtotal([{ total: 10 }, { total: 4.255 }]), 14.26);
assert.deepEqual(calculatePurchaseStockIncrease('2', '1.5', '4'), { increasedQty: 3, beforeQty: 4, afterQty: 7 });
assert.deepEqual(calculatePurchaseStockDecrease('2', '1.5', '7'), { removedQty: 3, beforeQty: 7, afterQty: 4 });
assert.deepEqual(
  [
    ...buildHistoricCostMap([
      { product_id: '1', unit_cost: '4.5' },
      { product_id: 2, unit_cost: 3 },
    ]),
  ],
  [
    [1, 4.5],
    [2, 3],
  ],
);

assert.throws(
  () => buildNormalizedPurchaseItem({ productId: 5, qty: 1, cost: 2 } as never, { id: 5, name: '' }),
  (error: unknown) => error instanceof AppError && error.code === 'PRODUCT_NAME_REQUIRED',
);

console.log('purchases write helper checks passed');

assert.deepEqual(normalizePurchaseScope({ branchId: '3', locationId: 8 }), { branchId: 3, locationId: 8 });
assert.equal(normalizeOptionalNote('  memo  '), 'memo');
assert.equal(normalizePositiveAmount('4.255'), 4.26);
assert.equal(buildPurchaseReferenceNote('إلغاء فاتورة شراء', { doc_no: 'PUR-8' }), 'إلغاء فاتورة شراء PUR-8');
assert.throws(
  () => ensureAmountWithinOutstanding(12, 10, 'OVERPAYMENT', 'too much'),
  (error: unknown) => error instanceof AppError && error.code === 'OVERPAYMENT',
);

// A purchase invoice denominated in KWD/OMR must not lose the last fil in
// normalization, header subtotal, or proportional discount allocation.
const kwdFirst = buildNormalizedPurchaseItem(
  { productId: 9, qty: 1, cost: 0.002 } as never,
  { id: 9, name: 'Part' },
  3,
);
const kwdSecond = buildNormalizedPurchaseItem(
  { productId: 10, qty: 1, cost: 0.001 } as never,
  { id: 10, name: 'Part B' },
  3,
);
assert.equal(kwdFirst.total, 0.002);
assert.equal(kwdSecond.total, 0.001);
assert.equal(calculatePurchaseSubtotal([kwdFirst, kwdSecond], 3), 0.003);
const filAllocation = allocatePurchaseInvoiceDiscount([kwdFirst, kwdSecond], 0.001, 3);
assert.equal(Number(filAllocation.reduce((sum, item) => sum + item.allocatedDiscount, 0).toFixed(3)), 0.001);
assert.equal(Number(filAllocation.reduce((sum, item) => sum + item.effectiveLineTotal, 0).toFixed(3)), 0.002);
assert.equal(calculatePurchaseSubtotal([kwdFirst, kwdSecond]), 0, 'two-cent default remains unchanged');

// INV-PURCHASE-UNIT-BONUS-DISCOUNT: 10 cartons x12 at 540, bonus 1 carton,
// invoice discount 540. Stock +132 boxes; net 4860 spreads over 132.
const bonusItem = buildNormalizedPurchaseItem(
  { productId: 11, qty: 10, bonusQty: 1, cost: 540, unitName: 'كرتونة', unitMultiplier: 12 } as never,
  { id: 11, name: 'فول سوداني' },
);
assert.equal(bonusItem.total, 5400);
const [bonusAllocated] = allocatePurchaseInvoiceDiscount([bonusItem], 540);
assert.equal(bonusAllocated.effectiveLineTotal, 4860);
assert.ok(Math.abs(bonusAllocated.effectiveUnitCost / 12 - 4860 / 132) < 0.000001);
assert.equal(
  calculatePurchaseStockIncrease(bonusItem.qty + bonusItem.bonusQty, bonusItem.unitMultiplier, 0).increasedQty,
  132,
);
assert.throws(() =>
  buildNormalizedPurchaseItem({ productId: 11, qty: 10, bonusQty: -1, cost: 540 } as never, { id: 11, name: 'x' }),
);
