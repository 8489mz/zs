/* Prompt 4 [S5, S6, S7, S10, S11]: idempotency markers, dashboard/tax
 * authority, discount ceiling wiring, update-sale derivation, loyalty cap. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SalesController } from '../../src/modules/sales/sales.controller';
import { REQUIRE_IDEMPOTENCY_KEY } from '../../src/core/idempotency/require-idempotency-key.decorator';
import {
  assertDashboardSourceAllowed,
  assertTaxExemptionAllowed,
} from '../../src/modules/sales/helpers/prompt4-sale-gates.helper';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const cashier = { role: 'cashier', permissions: ['sales', 'dashboard'] };
const manager = { role: 'cashier', permissions: ['sales', 'canEditInvoices'] };

async function main(): Promise<void> {
  for (const method of ['createSale', 'adjustSalePayments', 'updateSale', 'cancelSale'] as const) {
    assert.equal(
      Reflect.getMetadata(REQUIRE_IDEMPOTENCY_KEY, SalesController.prototype[method]),
      true,
      `${method} key-mandatory`,
    );
  }
  // Frontend callers all key their sale creation / payment adjustment.
  assert.ok(read('../../../frontend/src/lib/api/catalog.ts').includes('x-idempotency-key'));
  assert.ok(read('../../../frontend/src/shared/api/sales.api.ts').includes('newIdempotencyKey()'));
  assert.ok(read('../../../frontend/src/features/pos/api/pos.api.ts').includes('generateIdempotencyKey()'));

  // Dashboard source spoofing: cashier refused, invoice editor/internal ok.
  assert.throws(() => assertDashboardSourceAllowed(cashier, 'dashboard', false), /لوحة التحكم/);
  assertDashboardSourceAllowed(manager, 'dashboard', false);
  assertDashboardSourceAllowed(cashier, 'dashboard', true);
  assertDashboardSourceAllowed(cashier, 'pos', false);

  // Tax exemption: 0 against a configured rate needs authority/PIN/internal.
  // Rule: a manager PIN counts only after the authorizer accepts it.
  const accepts = async () => undefined;
  const refuses = async () => {
    throw new Error('MANAGER_AUTH_INVALID');
  };
  await assert.rejects(() => assertTaxExemptionAllowed(cashier, 0, 14, false, undefined, accepts), /الضريبة/);
  await assertTaxExemptionAllowed(manager, 0, 14, false, undefined, refuses);
  await assertTaxExemptionAllowed(cashier, 0, 14, false, '1234', accepts);
  await assert.rejects(() => assertTaxExemptionAllowed(cashier, 0, 14, false, '9999', refuses), /MANAGER_AUTH_INVALID/);
  await assertTaxExemptionAllowed(cashier, 0, 14, true, undefined, refuses);
  await assertTaxExemptionAllowed(cashier, 14, 14, false, undefined, refuses);
  await assertTaxExemptionAllowed(cashier, 0, 0, false, undefined, refuses);

  // Discount/price ceiling binds by default (10%) without the optional toggle.
  const pricing = read('../../src/modules/sales/services/sales-stock-and-pricing.helper.ts');
  // The ceiling itself lives in the cap engine; both gates of the helper read it there.
  const cap = read('../../src/modules/sales/engines/price-list-discount-cap.engine.ts');
  assert.equal(pricing.split('resolvePriceListDiscountCap(settingsMap)').length - 1, 2, 'both gates use the cap');
  assert.ok(cap.includes(': 10,'), 'default 10% ceiling present');
  assert.ok(cap.includes('Math.min(90, value'), 'configured ceiling bounded');

  // S10: update-sale derives tier + unit from DB, never raw client values.
  const update = read('../../src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts');
  assert.ok(update.includes('resolveVerifiedSaleUnit'), 'verified unit in update');
  assert.ok(update.includes('fetchSaleUnitsByProduct'), 'stored units fetched in update');
  assert.ok(update.includes("'half_wholesale'") && update.includes("'credit'"), 'half/credit tiers derived');
  // Sale, edit and hold price lines through one function; the half and credit prices are passed there.
  const linePrice = read('../../src/modules/sales/services/sale-line-allowed-price.ts');
  assert.ok(update.includes('resolveSaleLineAllowedPrice'), 'edit prices through the shared function');
  assert.ok(linePrice.includes('halfWholesalePrice') && linePrice.includes('creditPrice'), 'half/credit prices passed');

  // S11: only capped-converted loyalty points are deducted.
  const compute = read('../../src/modules/sales/services/create-sale/compute-totals-and-gates.ts');
  assert.ok(compute.includes('actualPoints'), 'actual converted points computed');
  assert.ok(compute.includes('normalized.loyaltyPointsRedeemed = actualPoints'), 'stored/logged points are actual');
  console.log('prompt4-sale-gates.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
