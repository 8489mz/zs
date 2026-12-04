import { describe, expect, it } from 'vitest';
import { addPosItem, changePosLineUnit } from '@/features/pos/lib/pos.domain';
import { calcCartLineTotal } from '@/features/pos/lib/pos-modifier-totals';
import type { Product } from '@/types/domain';

/* INV-POS-LINE-UNIT-PICKER: the POS cart line carries a unit picker
 * (piece / box / carton — the product's defined sale units). Before
 * this fix the cashier could only sell in the default sale unit from
 * the tile; a carton sale needed the carton barcode. The picker only
 * selects a unit — it never lets the cashier type or edit a price.
 * The qty number is kept and repriced in the new unit (same
 * semantics as the rep portal's changeCartItemUnit); the sale posts
 * qty in the chosen unit with its multiplier, exactly like the
 * carton-barcode path. */

const product: Product = {
  id: 'p1',
  name: 'شاي',
  categoryId: '',
  supplierId: '',
  costPrice: 5,
  retailPrice: 10,
  wholesalePrice: 8,
  stock: 24,
  minStock: 0,
  notes: '',
  barcode: '123',
  units: [
    { id: 'u-piece', name: 'قطعة', multiplier: 1, barcode: '123', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
    { id: 'u-box', name: 'علبة', multiplier: 6, barcode: '123-BOX', isBaseUnit: false, isSaleUnit: true, isPurchaseUnit: false },
    { id: 'u-carton', name: 'كرتونة', multiplier: 12, barcode: '123-CTN', isBaseUnit: false, isSaleUnit: true, isPurchaseUnit: false },
  ],
};

describe('POS line unit picker', () => {
  it('sells in cartons when the cashier picks the carton: 2 cartons price 120 each, 240 total', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 2, digits: 2 });
    expect(cart[0].unitName).toBe('قطعة');
    expect(cart[0].price).toBe(10);

    const { cart: next, lineKey } = changePosLineUnit(cart, cart[0].lineKey, product, 'u-carton', { digits: 2 });
    expect(next).toHaveLength(1);
    expect(next[0].lineKey).toBe(lineKey);
    expect(next[0].unitId).toBe('u-carton');
    expect(next[0].unitName).toBe('كرتونة');
    expect(next[0].unitMultiplier).toBe(12);
    expect(next[0].qty).toBe(2);
    expect(next[0].price).toBe(120);
    expect(calcCartLineTotal(next[0])).toBe(240);
    expect(next[0].stockLimit).toBe(2);
  });

  it('sells in pieces when the cashier picks the piece back: 2 pieces price 10 each, 20 total', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 2, unitId: 'u-carton', digits: 2 });
    expect(cart[0].price).toBe(120);

    const { cart: next } = changePosLineUnit(cart, cart[0].lineKey, product, 'u-piece', { digits: 2 });
    expect(next).toHaveLength(1);
    expect(next[0].unitName).toBe('قطعة');
    expect(next[0].unitMultiplier).toBe(1);
    expect(next[0].qty).toBe(2);
    expect(next[0].price).toBe(10);
    expect(calcCartLineTotal(next[0])).toBe(20);
    expect(next[0].stockLimit).toBe(24);
  });

  it('sells in the default sale unit when nothing is picked', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 3, digits: 2 });
    expect(cart[0].unitName).toBe('قطعة');
    expect(cart[0].unitMultiplier).toBe(1);
    expect(cart[0].price).toBe(10);
    expect(calcCartLineTotal(cart[0])).toBe(30);
  });

  it('prices a box at the box factor: 1 box of 6 costs 60', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 1, digits: 2 });
    const { cart: next } = changePosLineUnit(cart, cart[0].lineKey, product, 'u-box', { digits: 2 });
    expect(next[0].unitName).toBe('علبة');
    expect(next[0].unitMultiplier).toBe(6);
    expect(next[0].price).toBe(60);
    expect(calcCartLineTotal(next[0])).toBe(60);
  });

  it('merges into an existing line of the same unit instead of duplicating it', () => {
    let cart = addPosItem([], product, { priceType: 'retail', quantity: 1, unitId: 'u-carton', digits: 2 });
    cart = addPosItem(cart, product, { priceType: 'retail', quantity: 1, digits: 2 });
    expect(cart).toHaveLength(2);
    const pieceLine = cart.find((line) => line.unitName === 'قطعة')!;

    const { cart: next } = changePosLineUnit(cart, pieceLine.lineKey, product, 'u-carton', { digits: 2 });
    expect(next).toHaveLength(1);
    expect(next[0].unitName).toBe('كرتونة');
    expect(next[0].qty).toBe(2);
    expect(calcCartLineTotal(next[0])).toBe(240);
  });

  it('refuses the switch when the kept qty exceeds the stock in the new unit', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 3, digits: 2 });
    expect(() => changePosLineUnit(cart, cart[0].lineKey, product, 'u-carton', { digits: 2 }))
      .toThrow('الكمية المطلوبة أكبر من المخزون المتاح');
  });

  it('refuses the switch for a line the cashier never added (unknown line key)', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 1, digits: 2 });
    expect(() => changePosLineUnit(cart, 'no-such-line', product, 'u-carton', { digits: 2 }))
      .toThrow('السطر غير موجود في السلة');
  });

  it('refuses an unknown unit id', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 1, digits: 2 });
    expect(() => changePosLineUnit(cart, cart[0].lineKey, product, 'u-nope', { digits: 2 }))
      .toThrow('الوحدة غير متاحة لهذا الصنف');
  });

  it('is a no-op when the picked unit is already the line unit', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 1, digits: 2 });
    const { cart: next, lineKey } = changePosLineUnit(cart, cart[0].lineKey, product, 'u-piece', { digits: 2 });
    expect(next).toBe(cart);
    expect(lineKey).toBe(cart[0].lineKey);
  });

  it('refuses the switch on a serial-tracked line', () => {
    const serialProduct: Product = { ...product, trackSerials: true };
    const cart = addPosItem([], serialProduct, { priceType: 'retail', quantity: 1, serialNumber: 'SN-1', digits: 2 });
    expect(() => changePosLineUnit(cart, cart[0].lineKey, serialProduct, 'u-carton', { digits: 2 }))
      .toThrow('سيريال');
  });

  it('refuses the switch on a weighted line', () => {
    const weightedProduct: Product = {
      ...product,
      stock: 10,
      units: [
        { id: 'u-kg', name: 'كجم', multiplier: 1, barcode: '', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
        { id: 'u-piece', name: 'قطعة', multiplier: 1, barcode: '', isBaseUnit: false, isSaleUnit: true, isPurchaseUnit: false },
      ],
    };
    const cart = addPosItem([], weightedProduct, { priceType: 'retail', quantity: 0.5, isWeighted: true, digits: 2 });
    expect(cart[0].isWeighted).toBe(true);
    expect(() => changePosLineUnit(cart, cart[0].lineKey, weightedProduct, 'u-piece', { digits: 2 }))
      .toThrow('الوزن');
  });

  it('refuses the switch on a line carrying a per-line discount', () => {
    const cart = addPosItem([], product, { priceType: 'retail', quantity: 2, digits: 2 });
    const discounted = [{ ...cart[0], lineDiscount: 5 }];
    expect(() => changePosLineUnit(discounted, discounted[0].lineKey, product, 'u-carton', { digits: 2 }))
      .toThrow('خصم');
  });
});
