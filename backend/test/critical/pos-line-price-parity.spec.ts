/**
 * POS line price parity: the server side. The same fixture is run
 * through the screen's getProductPrice by
 * frontend/src/features/pos/lib/pos-line-price-parity.spec.ts, so a
 * change to either formula alone fails one of the two specs.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { calculateAllowedSaleUnitPrice } from '../../src/modules/sales/helpers/sales-write.helper';

type Case = {
  name: string;
  retail: number;
  wholesale: number | null;
  half: number | null;
  credit: number | null;
  priceType: 'retail' | 'wholesale' | 'half_wholesale' | 'credit';
  qty: number;
  unitMultiplier: number;
  digits: 2 | 3;
  offers: Array<{
    type: string;
    value: number;
    minQty: number;
    bogoBuyQty: number | null;
    bogoGetQty: number | null;
    bogoDiscountPercent: number | null;
  }>;
  expectedUnitPrice: number;
};

const cases: Case[] = JSON.parse(readFileSync(join(__dirname, '../fixtures/pos-line-price-cases.json'), 'utf8'));

assert.ok(cases.length > 0, 'pos-line-price-cases.json must not be empty');

for (const c of cases) {
  const price = calculateAllowedSaleUnitPrice({
    retailPrice: c.retail,
    wholesalePrice: c.wholesale,
    halfWholesalePrice: c.half,
    creditPrice: c.credit,
    priceType: c.priceType,
    offers: c.offers.map((offer) => ({
      offer_type: offer.type,
      value: offer.value,
      min_qty: offer.minQty,
      bogo_buy_qty: offer.bogoBuyQty,
      bogo_get_qty: offer.bogoGetQty,
      bogo_discount_percent: offer.bogoDiscountPercent,
    })),
    qty: c.qty,
    unitMultiplier: c.unitMultiplier,
    moneyDigits: c.digits,
  });
  assert.equal(price, c.expectedUnitPrice, c.name);
}

console.log(`pos-line-price-parity.spec.ts passed (${cases.length} cases)`);
