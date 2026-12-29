import { describe, expect, it } from 'vitest';
import { purchaseDiscountAmount } from './hooks/use-purchase-order-money';
import { defaultPurchaseUnit } from './hooks/use-purchase-order-lines';
import type { ProductOption } from './newPurchaseOrder.types';

// INV-PURCHASE-UNIT-BONUS-DISCOUNT
describe('purchase unit + bonus + percent discount', () => {
  it('percent discount converts to money, never sends raw percent', () => {
    expect(purchaseDiscountAmount(10000, 'percent', 10)).toBe(1000);
    expect(purchaseDiscountAmount(5400, 'percent', 10)).toBe(540);
    expect(purchaseDiscountAmount(5400, 'value', 250)).toBe(250);
  });

  it('default unit is the purchase unit (carton x12), not base box', () => {
    const product = {
      id: '1', name: 'فول سوداني', code: '', price: 45, costPrice: 45, warehouse: '', type: 'stock',
      baseUnitName: 'علبة',
      units: [
        { name: 'علبة', multiplier: 1, isBaseUnit: true, isPurchaseUnit: false },
        { name: 'كرتونة', multiplier: 12, isBaseUnit: false, isPurchaseUnit: true },
      ],
    } as ProductOption;
    const unit = defaultPurchaseUnit(product);
    expect(unit.name).toBe('كرتونة');
    expect(unit.multiplier).toBe(12);
  });
});
