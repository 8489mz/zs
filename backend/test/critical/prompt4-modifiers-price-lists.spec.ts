/* Prompt 4 [S1, S2]: modifier truth + price-list gates. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enforceRestaurantModifierContract } from '../../src/modules/sales/helpers/restaurant-modifier-contract.helper';
import { normalizeSalePayload } from '../../src/modules/sales/helpers/sales-payload.helper';
import { resolveListEffectivePrice } from '../../src/modules/sales/engines/price-list-resolution.engine';
import { PriceListsController } from '../../src/modules/sales/controllers/price-lists.controller';
import {
  REQUIRED_ANY_PERMISSIONS_KEY,
  ALLOW_AUTHENTICATED_KEY,
} from '../../src/core/auth/decorators/permissions.decorator';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

async function main(): Promise<void> {
  const truth = {
    options: new Map([[7, { price: 15, groupId: 1 }]]),
    products: new Map([[9, 40]]),
    addons: new Map([[11, 5]]),
    costs: new Map<string, number>([
      ['option:7', 6],
      ['product:9', 25],
      ['addon:11', 2],
    ]),
  };
  const noGroups = new Map();
  // Option/addon prices and costs come from DB truth, not the client.
  const repriced = enforceRestaurantModifierContract(
    [
      {
        productId: 1,
        modifiers: [
          { optionId: 7, price: 0.01, costPrice: 0, qty: 1 },
          { productId: 11, price: 0.01, costPrice: 0, qty: 1 },
          { productId: 9, price: 0, costPrice: 0, qty: 1 },
        ],
      },
    ],
    truth,
    noGroups,
  );
  assert.deepEqual(
    repriced[0].modifiers.map((m: any) => [m.price, m.costPrice]),
    [
      [15, 6],
      [5, 2],
      [0, 25],
    ],
  );
  // Negative / undocumented / above-retail bare modifiers are rejected.
  for (const mod of [
    { optionId: 7, price: -1, qty: 1 },
    { name: 'ghost', price: 1, qty: 1 },
    { productId: 9, price: 41, qty: 1 },
    { productId: 9, price: 10, costPrice: -5, qty: 1 },
    { optionId: 7, price: 15, qty: 0 },
  ]) {
    assert.throws(
      () => enforceRestaurantModifierContract([{ productId: 1, modifiers: [mod] }], truth, noGroups),
      undefined,
      `modifier must be rejected: ${JSON.stringify(mod)}`,
    );
  }
  // Normalize rejects negative modifier money before any phase runs.
  assert.throws(
    () => normalizeSalePayload({ items: [{ productId: 1, qty: 1, price: 10, modifiers: [{ price: -2 }] }] } as never),
    /سالب/,
  );
  // Feature-off path no longer skips the contract.
  const serials = read('../../src/modules/sales/services/sales-restaurant-and-serials.service.ts');
  assert.ok(!serials.includes('if (!restaurantEnabled) return;'), 'modifier contract always runs');
  assert.ok(read('../../src/modules/sales/dto/upsert-sale.dto.ts').includes('SaleModifiersConstraint'));

  // Price-list discount ceiling: stored 95% resolves at the 90% cap.
  const fakeDb = {} as never;
  const capped = await resolveListEffectivePrice(
    fakeDb,
    't1',
    { priceListId: 1, defaultDiscountPercent: 95, name: 'x', type: 'percentage' },
    1,
    1,
    100,
    { prefetchedListItems: [] },
    2,
  );
  assert.equal(capped.effectivePrice, 10);
  assert.equal(capped.discountPercent, 90);
  const itemCapped = await resolveListEffectivePrice(
    fakeDb,
    't1',
    { priceListId: 1, defaultDiscountPercent: 0, name: 'x', type: 'percentage' },
    1,
    1,
    100,
    { prefetchedListItems: [{ min_quantity: 1, fixed_price: null, discount_percent: 99 }] },
    2,
  );
  assert.equal(itemCapped.effectivePrice, 10);

  // Controller: no class AllowAuthenticated; explicit per-route gates.
  assert.equal(Reflect.getMetadata(ALLOW_AUTHENTICATED_KEY, PriceListsController), undefined);
  for (const method of ['list', 'getOne', 'calculatePrice'] as const) {
    const perms = Reflect.getMetadata(REQUIRED_ANY_PERMISSIONS_KEY, PriceListsController.prototype[method]);
    assert.ok(Array.isArray(perms) && perms.includes('sales'), `${method} sales-level read gate`);
  }
  for (const method of ['create', 'update', 'delete'] as const) {
    const perms = Reflect.getMetadata(REQUIRED_ANY_PERMISSIONS_KEY, PriceListsController.prototype[method]);
    assert.ok(
      Array.isArray(perms) && perms.includes('canEditPrice') && !perms.includes('sales'),
      `${method} write gate`,
    );
  }
  const service = read('../../src/modules/sales/services/price-lists.service.ts');
  assert.ok(service.includes('PRICE_LIST_BELOW_COST_APPROVAL_REQUIRED'), 'below-cost approval gate present');
  assert.ok(service.includes('assertPriceListInputAllowed'), 'price-list input validation present');
  console.log('prompt4-modifiers-price-lists.spec: ok');
}

void main();
