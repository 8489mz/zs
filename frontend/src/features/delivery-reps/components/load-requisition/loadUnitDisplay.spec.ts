import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatLoadAvailableQty, formatLoadRequestedQty, loadUnitAddLabel, orderedLoadUnits } from './loadUnitDisplay';

/*
 * INV-VAN-LOAD-UNIT-ORDER-SHEET-DRIVEN (owner decision 2026-12-23):
 * the van load-requisition screen leads with the item's sale-default
 * unit from its imported data, never a hardcoded carton-first order,
 * and never labels a non-piece base unit «قطعة»/«ق». Removing the
 * sale-default ordering (or the real-name labels) fails these cases.
 */
const boxSaleCartonPurchase = {
  unit: 'علبة',
  units: [
    { name: 'علبة', multiplier: 1, isBaseUnit: true, isSaleUnitDefault: true },
    { name: 'كرتونة', multiplier: 6, isPurchaseUnitDefault: true },
  ],
};

const cartonSaleBoxBase = {
  unit: 'علبة',
  units: [
    { name: 'علبة', multiplier: 1, isBaseUnit: true },
    {
      name: 'كرتونة',
      multiplier: 6,
      isSaleUnitDefault: true,
      isPurchaseUnitDefault: true,
    },
  ],
};

describe('van load unit order (sheet-driven)', () => {
  it('sale box + carton x6: box button first, carton second with its factor', () => {
    const units = orderedLoadUnits(boxSaleCartonPurchase);
    expect(units.map((u) => u.name)).toEqual(['علبة', 'كرتونة']);
    expect(loadUnitAddLabel(units[0])).toBe('+ علبة');
    expect(loadUnitAddLabel(units[1])).toBe('+ كرتونة ×6');
  });

  it('available reads base total first with the breakdown after it', () => {
    const units = orderedLoadUnits(boxSaleCartonPurchase);
    expect(formatLoadAvailableQty(87, units)).toBe('متاح: 87 علبة (14 كرتونة + 3 علبة)');
    expect(formatLoadRequestedQty(17, units)).toBe('المطلوب: 17 علبة (2 كرتونة + 5 علبة)');
    expect(formatLoadAvailableQty(87, units)).not.toContain('قطعة');
    expect(formatLoadAvailableQty(87, units)).not.toContain('ق)');
  });

  it('sale carton with box base: carton leads, order comes from the data', () => {
    const units = orderedLoadUnits(cartonSaleBoxBase);
    expect(units.map((u) => u.name)).toEqual(['كرتونة', 'علبة']);
    expect(loadUnitAddLabel(units[0])).toBe('+ كرتونة ×6');
    expect(loadUnitAddLabel(units[1])).toBe('+ علبة');
    // Totals still read in the base unit.
    expect(formatLoadAvailableQty(87, units)).toBe('متاح: 87 علبة (14 كرتونة + 3 علبة)');
  });

  it('single-unit items keep their own name only', () => {
    const balita = orderedLoadUnits({
      unit: 'باليته',
      units: [
        {
          name: 'باليته',
          multiplier: 1,
          isBaseUnit: true,
          isSaleUnitDefault: true,
        },
      ],
    });
    expect(balita).toHaveLength(1);
    expect(loadUnitAddLabel(balita[0])).toBe('+ باليته');
    expect(formatLoadAvailableQty(58, balita)).toBe('متاح: 58 باليته');

    const carton = orderedLoadUnits({
      unit: 'كرتونة',
      units: [
        {
          name: 'كرتونة',
          multiplier: 1,
          isBaseUnit: true,
          isSaleUnitDefault: true,
        },
      ],
    });
    expect(carton).toHaveLength(1);
    expect(loadUnitAddLabel(carton[0])).toBe('+ كرتونة');
    expect(formatLoadAvailableQty(362, carton)).toBe('متاح: 362 كرتونة');
  });

  it('legacy cached payload without units[] still orders by the sale flag', () => {
    const units = orderedLoadUnits({
      unit: 'علبة',
      packagingUnits: [{ name: 'كرتونة', multiplier: 6 }],
    });
    expect(units.map((u) => u.name)).toEqual(['علبة', 'كرتونة']);
    const cartonSale = orderedLoadUnits({
      unit: 'علبة',
      packagingUnits: [{ name: 'كرتونة', multiplier: 6, isSaleUnitDefault: true }],
    });
    expect(cartonSale.map((u) => u.name)).toEqual(['كرتونة', 'علبة']);
  });

  it('catalog endpoint exposes the unit flags and the screen drops fixed piece labels', () => {
    const repoRoot = resolve(__dirname, '../../../../../..');
    const helper = readFileSync(
      resolve(repoRoot, 'backend/src/modules/delivery-reps/services/van-driver-available-products.helper.ts'),
      'utf8',
    );
    expect(helper).toContain("'is_sale_unit_default'");
    expect(helper).toContain("'is_purchase_unit_default'");
    expect(helper).toContain('units: unitInfo?.units');

    const screenFiles = [
      'frontend/src/features/delivery-reps/components/load-requisition/LoadRequisitionProductList.tsx',
      'frontend/src/features/delivery-reps/components/load-requisition/LoadRequisitionSelectedTab.tsx',
      'frontend/src/features/delivery-reps/components/load-requisition/LoadRequisitionSummaryBar.tsx',
      'frontend/src/features/delivery-reps/components/load-requisition/useRequisitionSubmit.ts',
    ];
    for (const file of screenFiles) {
      const source = readFileSync(resolve(repoRoot, file), 'utf8');
      expect(source, file).not.toContain('بالقطعة');
      expect(source, file).not.toContain('حجز');
      expect(source, file).not.toContain('ق)');
    }
    const productList = readFileSync(resolve(repoRoot, screenFiles[0]), 'utf8');
    expect(productList).toContain('orderedLoadUnits(prod)');
    expect(productList).toContain('formatLoadAvailableQty(availQty, units)');
  });

  it('invariant entry exists exactly once', () => {
    const repoRoot = resolve(__dirname, '../../../../../..');
    const invariants = readFileSync(resolve(repoRoot, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const entries = invariants.split('\n').filter((line) => line.startsWith('- INV-VAN-LOAD-UNIT-ORDER-SHEET-DRIVEN '));
    expect(entries).toHaveLength(1);
  });
});
