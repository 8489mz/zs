/**
 * "Buy X get Y" is one formula at the cashier and on the storefront. The
 * same fixture is run through the storefront cart by
 * frontend/src/features/storefront/lib/storefront-cart-pricing.spec.ts.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { calculateOfferAdjustedPrice as cashierPrice } from '../../src/modules/sales/helpers/sales-write.helper';
import { calculateOfferAdjustedPrice as storefrontPrice } from '../../src/modules/storefront/engines/storefront-offers.engine';

type Case = {
  name: string;
  price: number;
  qty: number;
  buyQty: number;
  getQty: number;
  discountPercent: number | null;
  value: number;
  digits: 2 | 3;
  expectedUnitPrice: number;
};

const cases: Case[] = JSON.parse(readFileSync(join(__dirname, '../fixtures/bogo-line-cases.json'), 'utf8'));
assert.ok(cases.length > 0, 'bogo-line-cases.json must not be empty');

for (const c of cases) {
  const offer = {
    offer_type: 'bogo',
    value: c.value,
    bogo_buy_qty: c.buyQty,
    bogo_get_qty: c.getQty,
    bogo_discount_percent: c.discountPercent,
  };
  assert.equal(cashierPrice(c.price, offer, c.qty, c.digits), c.expectedUnitPrice, `cashier: ${c.name}`);
  assert.equal(storefrontPrice(c.price, offer, c.qty, c.digits), c.expectedUnitPrice, `storefront: ${c.name}`);
}

console.log(`bogo-cashier-storefront-parity.spec.ts passed (${cases.length} cases)`);
