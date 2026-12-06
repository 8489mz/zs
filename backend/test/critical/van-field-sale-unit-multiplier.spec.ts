/*
 * INV-SALE-UNIT-MULTIPLIER-VERIFIED (R10-P0-13c): the van field sale
 * and the POS sale create trusted the client-sent unitMultiplier —
 * a carton line sent with multiplier 1 deducted 1 piece instead of
 * the carton's pieces. Both writers now look the unit up in
 * product_units (by unitId, else by normalized unit name), use the
 * stored multiplier, and reject an unknown/ambiguous unit fail
 * closed. The client multiplier is never the authority.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveVerifiedSaleUnit } from '../../src/modules/sales/engines/sale-unit-multiplier.engine';
import { normalizeSalePayload } from '../../src/modules/sales/helpers/sales-payload.helper';

const units = [
  { id: 11, name: 'قطعة', multiplier: 1, isBaseUnit: true },
  { id: 12, name: 'علبة', multiplier: 6 },
  { id: 13, name: 'كرتونة', multiplier: 24 },
];

function expectUnknown(claim: Parameters<typeof resolveVerifiedSaleUnit>[2], rows = units) {
  assert.throws(
    () => resolveVerifiedSaleUnit(7, rows, claim),
    (err: any) => err?.code === 'UNKNOWN_SALE_UNIT',
    `claim ${JSON.stringify(claim)} must fail closed`,
  );
}

async function main() {
  // Tampered multiplier on a named carton: clamped to the stored 24,
  // never the client's 1 (the stock-deduction hole).
  assert.deepEqual(resolveVerifiedSaleUnit(7, units, { unitName: 'كرتونة', unitMultiplier: 1 }), {
    multiplier: 24,
    unitName: 'كرتونة',
  });
  // Inflated multiplier on a piece line is likewise ignored.
  assert.equal(resolveVerifiedSaleUnit(7, units, { unitName: 'قطعة', unitMultiplier: 24 }).multiplier, 1);
  // By id, and id+name agreement.
  assert.equal(resolveVerifiedSaleUnit(7, units, { unitId: 12, unitMultiplier: 1 }).multiplier, 6);
  assert.equal(resolveVerifiedSaleUnit(7, units, { unitId: 13, unitName: 'كرتونة' }).multiplier, 24);
  expectUnknown({ unitId: 13, unitName: 'علبة' });
  expectUnknown({ unitId: 999, unitName: 'كرتونة' });
  // Unknown unit name fails closed even at multiplier 1.
  expectUnknown({ unitName: 'شيكارة', unitMultiplier: 1 });
  expectUnknown({ unitName: 'شيكارة', unitMultiplier: 50 });
  // POS catalog alias labels match stored rows (box served as كرتونة,
  // كجم served as kg) — legitimate lines must not be rejected.
  assert.equal(
    resolveVerifiedSaleUnit(7, [{ id: 1, name: 'box', multiplier: 24 }], { unitName: 'كرتونة', unitMultiplier: 1 })
      .multiplier,
    24,
  );
  assert.equal(
    resolveVerifiedSaleUnit(7, [{ id: 2, name: 'كجم', multiplier: 1 }], { unitName: 'kg', unitMultiplier: 1 })
      .multiplier,
    1,
  );
  // Two stored units collapsing to one label with different factors
  // are ambiguous by name; unitId still disambiguates.
  const collapsed = [
    { id: 21, name: 'box', multiplier: 6 },
    { id: 22, name: 'carton', multiplier: 24 },
  ];
  expectUnknown({ unitName: 'كرتونة', unitMultiplier: 6 }, collapsed);
  assert.equal(resolveVerifiedSaleUnit(7, collapsed, { unitId: 21 }).multiplier, 6);
  // Implicit base piece: no stored rows, or قطعة with no matching row,
  // sells at 1 only — a non-1 client factor with no row behind it dies.
  assert.equal(resolveVerifiedSaleUnit(7, [], { unitName: 'قطعة', unitMultiplier: 1 }).multiplier, 1);
  assert.equal(resolveVerifiedSaleUnit(7, [], { unitName: 'كجم', unitMultiplier: 1 }).multiplier, 1);
  expectUnknown({ unitName: 'كرتونة', unitMultiplier: 24 }, []);
  assert.equal(
    resolveVerifiedSaleUnit(7, [{ id: 31, name: 'كرتونة', multiplier: 24 }], { unitName: 'قطعة', unitMultiplier: 1 })
      .multiplier,
    1,
  );
  expectUnknown({ unitName: 'قطعة', unitMultiplier: 24 }, [{ id: 31, name: 'كرتونة', multiplier: 24 }]);
  // Legacy multiplier-only lines: 1 is the base piece; any other
  // factor must match exactly one stored unit.
  assert.equal(resolveVerifiedSaleUnit(7, units, { unitMultiplier: 1 }).multiplier, 1);
  assert.equal(resolveVerifiedSaleUnit(7, units, { unitMultiplier: 6 }).unitName, 'علبة');
  expectUnknown({ unitMultiplier: 12 });
  expectUnknown({ unitMultiplier: 0.5 }, []);

  // POS payload normalization must not invent a base-piece label on a
  // multiplier-only legacy line (that would reject it at lookup).
  const normalized = normalizeSalePayload({
    paymentType: 'cash',
    items: [{ productId: 7, qty: 2, price: 240, unitMultiplier: 24 }],
    payments: [{ paymentChannel: 'cash', amount: 480 }],
  } as any);
  assert.equal(normalized.items[0].unitName, '');
  assert.equal(normalized.items[0].unitMultiplier, 24);

  // Wiring pins: both writers resolve through the engine and neither
  // still derives the factor from the client claim.
  const root = resolve(__dirname, '../../..');
  const vanWriter = readFileSync(
    resolve(root, 'backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
    'utf8',
  );
  const posWriter = readFileSync(
    resolve(root, 'backend/src/modules/sales/services/create-sale/prepare-sale-items.ts'),
    'utf8',
  );
  for (const [label, src] of [
    ['van', vanWriter],
    ['pos', posWriter],
  ] as const) {
    assert.ok(src.includes('fetchSaleUnitsByProduct('), `${label} writer must read product_units`);
    assert.ok(src.includes('resolveVerifiedSaleUnit('), `${label} writer must verify the unit`);
  }
  assert.ok(!vanWriter.includes('Number((item).unitMultiplier'), 'van writer must not trust client unitMultiplier');

  const invariants = readFileSync(resolve(root, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
  assert.equal(invariants.split('INV-SALE-UNIT-MULTIPLIER-VERIFIED').length - 1 >= 1, true);
  assert.ok(
    invariants.split('\n').filter((line) => line.startsWith('- INV-SALE-UNIT-MULTIPLIER-VERIFIED')).length === 1,
    'invariant entry recorded exactly once',
  );

  console.log('van-field-sale-unit-multiplier checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
