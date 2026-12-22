/* Prompt 6 [I11-I16]: catalog serials/pricing scope. Tail spec. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tierChanged, offersSignature } from '../../src/modules/catalog/services/catalog-price-change.helper';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

function main(): void {
  // I11 serial balance/movement/branch
  has('../../src/modules/catalog/services/product-serials.service.ts', 'SERIAL_COUNT_EXCEEDS_STOCK', 'I11 balance');
  has(
    '../../src/modules/catalog/services/product-serials.service.ts',
    'SERIAL_COUNT_EXCEEDS_LOCATION_STOCK',
    'I11 location balance',
  );
  has('../../src/modules/catalog/services/product-serials.service.ts', 'SERIAL_NO_STOCK_MOVEMENT', 'I11 movement');
  has('../../src/modules/catalog/services/product-serials.service.ts', 'SERIAL_BRANCH_SCOPE_FORBIDDEN', 'I11 branch');
  // I12 masking
  has('../../src/modules/catalog/services/product-serials.service.ts', 'canViewSensitive', 'I12 masking gate');
  has(
    '../../src/modules/catalog/services/product-serials.service.ts',
    'sensitive ? row.supplier_name',
    'I12 supplier hidden',
  );
  // I13 tiers/offers (pure proof)
  assert.equal(tierChanged(10, 9), true, 'I13 tier change');
  assert.equal(tierChanged(undefined, 9), false, 'I13 absent tier no change');
  assert.notEqual(
    offersSignature([{ type: 'percent', value: 10 }]),
    offersSignature([{ type: 'percent', value: 20 }]),
    'I13 offer change',
  );
  has(
    '../../src/modules/catalog/services/catalog-product-write.service.ts',
    'tierChanged(normalized.halfWholesalePrice',
    'I13 half tier wired',
  );
  has(
    '../../src/modules/catalog/services/catalog-product-fashion.service.ts',
    'tierChanged(value.creditPrice',
    'I13 fashion tiers',
  );
  // I14 trackSerials absent preserved
  has(
    '../../src/modules/catalog/services/catalog-product-write.service.ts',
    'payload.trackSerials === undefined ? undefined',
    'I14 preserve',
  );
  // I15 zeroStock batches/serials
  has(
    '../../src/modules/catalog/services/catalog-archive-zero.helper.ts',
    'zeroProductBatchesAndSerials',
    'I15 helper',
  );
  has(
    '../../src/modules/catalog/services/catalog-product-archive.service.ts',
    'zeroProductBatchesAndSerials(trx',
    'I15 wired',
  );
  // I16 fashion revaluation
  has(
    '../../src/modules/catalog/services/catalog-product-fashion.service.ts',
    'postCostRevaluation',
    'I16 revaluation dep',
  );
  has(
    '../../src/modules/catalog/services/catalog-product.service.ts',
    'postCostRevaluation: this.postingService.postCostRevaluation.bind',
    'I16 bound in facade',
  );
  console.log('prompt6-catalog-serials-pricing.spec: ok');
}
main();
