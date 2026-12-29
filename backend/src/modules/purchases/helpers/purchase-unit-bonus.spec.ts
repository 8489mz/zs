import {
  allocatePurchaseInvoiceDiscount,
  buildNormalizedPurchaseItem,
  calculatePurchaseStockIncrease,
} from './purchases-write.helper';

// INV-PURCHASE-UNIT-BONUS-DISCOUNT: buy 10 cartons (x12) at 540 with
// 1 carton bonus and a 10% invoice discount (5400 -> 540 off).
// Stock rises by 11 cartons = 132 boxes; paid net 4860 spreads over
// 132 boxes = 36.818182 per box, not 45.
describe('purchase unit + bonus + discount cost', () => {
  it('spreads net paid value over paid + bonus quantity', () => {
    const item = buildNormalizedPurchaseItem(
      { productId: 1, qty: 10, bonusQty: 1, cost: 540, unitName: 'كرتونة', unitMultiplier: 12 } as never,
      { id: 1, name: 'فول سوداني' } as never,
    );
    expect(item.total).toBe(5400);
    const [allocated] = allocatePurchaseInvoiceDiscount([item], 540);
    expect(allocated.effectiveLineTotal).toBe(4860);
    // per received carton, then per base box
    expect(allocated.effectiveUnitCost).toBeCloseTo(4860 / 11, 6);
    expect(allocated.effectiveUnitCost / item.unitMultiplier).toBeCloseTo(4860 / 132, 6);
    expect(calculatePurchaseStockIncrease(item.qty + item.bonusQty, item.unitMultiplier, 0).increasedQty).toBe(132);
  });

  it('no bonus keeps the old cost exactly', () => {
    const item = buildNormalizedPurchaseItem(
      { productId: 1, qty: 10, cost: 540, unitName: 'كرتونة', unitMultiplier: 12 } as never,
      { id: 1, name: 'فول سوداني' } as never,
    );
    const [allocated] = allocatePurchaseInvoiceDiscount([item], 0);
    expect(allocated.effectiveUnitCost).toBe(540);
    expect(calculatePurchaseStockIncrease(item.qty + item.bonusQty, item.unitMultiplier, 0).increasedQty).toBe(120);
  });

  it('rejects a negative bonus', () => {
    expect(() =>
      buildNormalizedPurchaseItem(
        { productId: 1, qty: 10, bonusQty: -1, cost: 540 } as never,
        { id: 1, name: 'x' } as never,
      ),
    ).toThrow();
  });
});
