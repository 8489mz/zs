/**
 * Pins resolvePriceListDiscountCap: the one reading of the tenant's
 * posMaxDiscountThreshold* settings, used by the price-list gates and by
 * assertDiscountChangeAllowed / assertUnitPriceChangeAllowed.
 */
import { strict as assert } from 'node:assert';
import { resolvePriceListDiscountCap } from '../../src/modules/sales/engines/price-list-discount-cap.engine';

const resolve = (enabled: unknown, type: unknown, value: unknown) =>
  resolvePriceListDiscountCap(
    new Map(
      (
        [
          ['posMaxDiscountThresholdEnabled', enabled],
          ['posMaxDiscountThresholdType', type],
          ['posMaxDiscountThresholdValue', value],
        ] as Array<[string, unknown]>
      ).filter(([, setting]) => setting !== undefined),
    ),
  );

const byDefault = { capPercent: 10, fixedCapAmount: null };

assert.deepEqual(resolve(undefined, undefined, undefined), byDefault, 'no settings');
assert.deepEqual(resolve(false, 'percentage', 25), byDefault, 'disabled percentage');
assert.deepEqual(resolve(false, 'fixed', 25), byDefault, 'disabled fixed');
assert.deepEqual(resolve(true, 'percentage', 0), byDefault, 'enabled with 0');
assert.deepEqual(resolve(true, 'fixed', 0), byDefault, 'enabled fixed with 0');
assert.deepEqual(resolve(true, 'percentage', 25), { capPercent: 25, fixedCapAmount: null }, 'percentage');
assert.deepEqual(resolve(true, 'percentage', 95), { capPercent: 90, fixedCapAmount: null }, 'percentage above 90');
assert.deepEqual(resolve(true, 'fixed', 25), { capPercent: 10, fixedCapAmount: 25 }, 'fixed amount');
assert.deepEqual(resolve('true', 'percentage', '25'), { capPercent: 25, fixedCapAmount: null }, "string 'true'");
assert.deepEqual(resolve(true, undefined, 25), { capPercent: 25, fixedCapAmount: null }, 'missing type');

console.log('pos-discount-cap-resolution.spec.ts passed');
