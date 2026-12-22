/*
Closure batch 1 [S2]: any price-list create/update whose effective
discount (default, category, product, fixed vs tier base, markup
fallthrough, below floor) exceeds the settings discount cap needs a
server manager PIN; a list created/edited by the current seller
never lowers that seller's POS floor; legacy null creator is not own.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import {
  evaluatePriceListDiscount,
  priceListIsOwn,
  resolvePriceListDiscountCap,
} from '../../src/modules/sales/engines/price-list-discount-cap.engine';

const product = { id: 1, categoryId: 7, costPrice: 60, minSellingPrice: 70, tierBases: [100, 90] };
const judge = (over: Record<string, unknown>) =>
  evaluatePriceListDiscount({
    type: 'percentage',
    defaultPercent: 0,
    items: [],
    products: [product],
    capPercent: 10,
    fixedCapAmount: null,
    ...over,
  } as never);

function main(): void {
  // Cap resolution mirrors the POS discount gate (default 10%).
  assert.deepEqual(resolvePriceListDiscountCap(new Map()), { capPercent: 10, fixedCapAmount: null });
  assert.equal(
    resolvePriceListDiscountCap(
      new Map<string, unknown>([
        ['posMaxDiscountThresholdEnabled', true],
        ['posMaxDiscountThresholdType', 'percentage'],
        ['posMaxDiscountThresholdValue', 25],
      ]),
    ).capPercent,
    25,
  );

  assert.equal(judge({ defaultPercent: 5 }).needsManagerPin, false);
  // Cross-tier guard: 5% off the 90 base is a 5% discount, never
  // re-judged as 14.5% off the 100 retail base.
  assert.equal(judge({ defaultPercent: 5 }).maxDiscountPercent, 5);
  assert.equal(judge({ defaultPercent: 50 }).needsManagerPin, true, 'default-only deep discount');
  assert.equal(judge({ items: [{ category_id: 7, discount_percent: 50 }] }).needsManagerPin, true, 'category rule');
  assert.equal(
    judge({ items: [{ product_id: 1, fixed_price: 50 }] }).needsManagerPin,
    true,
    'fixed price vs tier base and below floor',
  );
  assert.equal(judge({ items: [{ product_id: 1, fixed_price: 50 }] }).belowFloor, true);
  assert.equal(
    judge({ items: [{ discount_percent: 50 }] }).needsManagerPin,
    true,
    'neither product nor category rule still judged',
  );
  assert.equal(
    judge({ type: 'markup_cost', defaultPercent: 0 }).needsManagerPin,
    true,
    'zero markup prices at cost, below min-selling floor',
  );
  assert.equal(
    judge({ type: 'markup_cost', defaultPercent: 5 }).needsManagerPin,
    true,
    'low markup is a deep discount against retail',
  );
  assert.equal(
    judge({ items: [{ product_id: 1, fixed_price: 95 }], products: [] }).needsManagerPin,
    true,
    'unknown base needs PIN',
  );
  // Fixed-amount cap mode compares amounts, not percents.
  assert.equal(judge({ defaultPercent: 50, fixedCapAmount: 5 }).needsManagerPin, true);
  assert.equal(judge({ defaultPercent: 5, fixedCapAmount: 50 }).needsManagerPin, false);

  // Own-list floor ownership.
  assert.equal(priceListIsOwn({ createdBy: 3, updatedBy: null }, 3), true);
  assert.equal(priceListIsOwn({ createdBy: 9, updatedBy: 3 }, 3), true);
  assert.equal(priceListIsOwn({ createdBy: 9, updatedBy: 8 }, 3), false);
  assert.equal(priceListIsOwn({ createdBy: null, updatedBy: null }, 3), false, 'legacy null is not own');
  assert.equal(priceListIsOwn(null, 3), false);
  console.log('closure-batch1-s2-price-list-cap.spec: ok');
}

try {
  main();
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
