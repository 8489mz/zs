import { describe, expect, it } from 'vitest';
import { convertCartQtyOnUnitSwitch, maxQtyInSaleUnit } from './van-cart-unit';

/*
 * INV-VAN-CART-UNIT-CONVERSION (R10-P0-13c): switching a van cart
 * line's unit kept the qty number (24 pieces became 24 cartons) and
 * the cap compared sale-unit qty against van stock in pieces (24
 * pieces allowed 24 cartons). The pinned rule: qty_new =
 * qty_old * mult_old / mult_new rounded DOWN to 3dp, clamped to
 * floor(vanPieces / mult_new); a switch that cannot fill one new
 * unit, or rounds to 0, is refused. Caps always compare in the
 * sale unit: floor(vanPieces / multiplier).
 */
describe('van cart unit conversion', () => {
  it('caps compare in the sale unit, not in pieces', () => {
    expect(maxQtyInSaleUnit(24, 24)).toBe(1);
    expect(maxQtyInSaleUnit(30, 24)).toBe(1);
    expect(maxQtyInSaleUnit(48, 24)).toBe(2);
    expect(maxQtyInSaleUnit(24, 1)).toBe(24);
    expect(maxQtyInSaleUnit(23, 24)).toBe(0);
    expect(maxQtyInSaleUnit(0, 1)).toBe(0);
  });

  it('switching preserves base pieces', () => {
    // 24 pieces -> cartons is 1 carton, never 24 cartons.
    expect(convertCartQtyOnUnitSwitch({ qty: 24, oldMultiplier: 1, newMultiplier: 24, vanPieces: 24 })).toBe(1);
    expect(convertCartQtyOnUnitSwitch({ qty: 2, oldMultiplier: 24, newMultiplier: 1, vanPieces: 48 })).toBe(48);
    expect(convertCartQtyOnUnitSwitch({ qty: 12, oldMultiplier: 1, newMultiplier: 6, vanPieces: 24 })).toBe(2);
  });

  it('rounds down to 3dp, never above the pieces already in the cart', () => {
    // 30 pieces -> 1.25 cartons exactly; 10 pieces -> 0.416 cartons
    // (9.984 pieces), never rounded up past 10.
    expect(convertCartQtyOnUnitSwitch({ qty: 30, oldMultiplier: 1, newMultiplier: 24, vanPieces: 48 })).toBe(1.25);
    expect(convertCartQtyOnUnitSwitch({ qty: 10, oldMultiplier: 1, newMultiplier: 24, vanPieces: 48 })).toBe(0.416);
  });

  it('clamps to the van stock in the new unit', () => {
    // Cart claims 48 pieces but the van now holds 30: at most 1 carton.
    expect(convertCartQtyOnUnitSwitch({ qty: 48, oldMultiplier: 1, newMultiplier: 24, vanPieces: 30 })).toBe(1);
  });

  it('refuses a switch the van cannot fill even once', () => {
    expect(convertCartQtyOnUnitSwitch({ qty: 12, oldMultiplier: 1, newMultiplier: 24, vanPieces: 12 })).toBeNull();
    expect(convertCartQtyOnUnitSwitch({ qty: 1, oldMultiplier: 1, newMultiplier: 24, vanPieces: 0 })).toBeNull();
  });
});
