/* INV-IMPORT-UNIT-NAMES-DISTINCT: English box and carton are
 * different pack levels. Both used to normalize to كرتونة in every
 * normaliser, so a piece/box/carton product lost one level to the
 * import dedupe. box/boxes are صندوق, carton/cartons stay كرتونة,
 * and can/cans stay علبة. */
import { describe, expect, it } from 'vitest';
import { findInvertedBaseUnit, normalizeUnitName } from './unit-name';

describe('normalizeUnitName pack levels', () => {
  it('maps box/boxes to صندوق, distinct from carton', () => {
    expect(normalizeUnitName('box')).toBe('صندوق');
    expect(normalizeUnitName('Boxes')).toBe('صندوق');
    expect(normalizeUnitName('صندوق')).toBe('صندوق');
  });

  it('maps carton/cartons and the كرتونه spelling to كرتونة', () => {
    expect(normalizeUnitName('carton')).toBe('كرتونة');
    expect(normalizeUnitName('Cartons')).toBe('كرتونة');
    expect(normalizeUnitName('كرتونه')).toBe('كرتونة');
  });

  it('keeps can/cans as علبة and piece as قطعة, all four distinct', () => {
    expect(normalizeUnitName('can')).toBe('علبة');
    expect(normalizeUnitName('cans')).toBe('علبة');
    expect(normalizeUnitName('piece')).toBe('قطعة');
    const names = ['piece', 'can', 'box', 'carton'].map((name) => normalizeUnitName(name));
    expect(new Set(names).size).toBe(4);
  });

  it('keeps the base-is-smallest guard: piece base with box and carton extras is not inverted', () => {
    expect(
      findInvertedBaseUnit([
        { name: 'piece', isBaseUnit: true },
        { name: 'box' },
        { name: 'carton' },
      ]),
    ).toBeNull();
  });

  it('keeps the base-is-smallest guard: carton base with a can extra is still inverted', () => {
    const inverted = findInvertedBaseUnit([
      { name: 'carton', isBaseUnit: true },
      { name: 'can' },
    ]);
    expect(inverted?.base.name).toBe('carton');
    expect(inverted?.smaller.name).toBe('can');
  });
});
