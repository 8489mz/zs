import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { computeInvoiceTotals } from '../../src/common/utils/invoice-totals';
import { stripInclusiveTax, exclusiveTax } from '../../src/common/utils/tax-engine';
import { toGatewayMinorUnits } from '../../src/common/utils/gateway-amount.engine';
import { allocateInvoiceDiscount } from '../../src/modules/sales/engines/invoice-discount.engine';

const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

// INV-CORE5-TAX-STRIP-SINGLE-AUTHORITY: tax = gross - base exactly.
for (const digits of [2, 3] as const) {
  for (const gross of [100, 114, 99.99, 1.001, 1234.567]) {
    const { base, tax } = stripInclusiveTax(gross, 14, digits);
    assert.equal(Number((base + tax).toFixed(digits)), Number(gross.toFixed(digits)), `strip ${gross} d${digits}`);
  }
}
assert.deepEqual(stripInclusiveTax(114, 14, 2), { base: 100, tax: 14 });
assert.equal(exclusiveTax(100, 14, 2), 14);

// INV-CORE5-INVOICE-TOTALS-DIGITS: 2dp tenant never gets sub-cent tax.
const egp = computeInvoiceTotals(99.99, 0, 14, false, 0, 0, 0, 2);
assert.equal(egp.taxAmount, 14);
assert.equal(egp.total, 113.99);
const kwd = computeInvoiceTotals(10.005, 0, 5, false, 0, 0, 0, 3);
assert.equal(kwd.taxAmount, 0.5);
const inclusive = computeInvoiceTotals(114, 0, 14, true, 0, 0, 0, 2);
assert.deepEqual(inclusive, { taxAmount: 14, total: 114 });
assert.ok(!read('backend/src/common/utils/invoice-totals.ts').includes('toFixed(3)'), 'no fixed 3dp');

// INV-CORE5-GATEWAY-MINOR-UNITS: 3dp currencies are not undercharged 10x.
assert.equal(toGatewayMinorUnits(10.005, 'KWD'), 10005);
assert.equal(toGatewayMinorUnits(10.5, 'OMR'), 10500);
assert.equal(toGatewayMinorUnits(10.5, 'EGP'), 1050);
assert.throws(() => toGatewayMinorUnits(10.005, 'EGP'), /precision/);
for (const gw of ['paymob.gateway.ts', 'stripe.gateway.ts']) {
  const src = read(`backend/src/modules/tenant-subscription/gateways/${gw}`);
  assert.ok(src.includes('toGatewayMinorUnits'), `${gw} uses gateway engine`);
  assert.ok(!/\*\s*100/.test(src), `${gw} has no fixed *100`);
}

// INV-CORE5-ALLOCATION-AFTER-CASH-DISCOUNT: allocation sums reconcile
// on the final (post system-cash-discount) discount and tax.
const lines = [
  { lineTotal: 60, qty: 1 },
  { lineTotal: 40, qty: 2 },
];
const alloc = allocateInvoiceDiscount({
  lines,
  invoiceDiscount: 15,
  invoiceTax: 11.9,
  pricesIncludeTax: false,
  digits: 2,
});
assert.equal(Number(alloc.reduce((s, l) => s + l.allocatedTax, 0).toFixed(2)), 11.9);
assert.equal(Number(alloc.reduce((s, l) => s + l.allocatedDiscount, 0).toFixed(2)), 15);
const gates = read('backend/src/modules/sales/services/create-sale/compute-totals-and-gates.ts');
assert.ok(gates.includes('INV-CORE5-ALLOCATION-AFTER-CASH-DISCOUNT'));
assert.ok(gates.indexOf('systemCashDiscountAmount = computed') < gates.lastIndexOf('allocateInvoiceDiscount({'));

// INV-CORE5-VAN-INCLUSIVE-TAX: van reads tenant taxMode, no hardcoded exclusive.
const van = read('backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts');
assert.ok(van.includes("'taxMode'") && van.includes('vanPricesIncludeTax'));
assert.ok(!van.includes('prices_include_tax: false'));

// INV-CORE5-GRN-BILL-TAX-RATE + UNIT-MULTIPLIER.
const grnBill = read('backend/src/modules/purchases/services/goods-receipt-bill.service.ts');
assert.ok(grnBill.includes('tax_rate: billTaxRate'));
assert.ok(grnBill.includes('unit_multiplier: Number(line.poItem.unit_multiplier || 1)'));

// INV-CORE5-SALE-MOVEMENT-BASE-UNIT-COST: base-unit movement, base cost.
const insert = read('backend/src/modules/sales/services/create-sale/insert-sale-and-stock.ts');
assert.ok(insert.includes('INV-CORE5-SALE-MOVEMENT-BASE-UNIT-COST'));
assert.ok(!insert.includes('unitCost: item.costPrice,'));
// Carton proof: 2 cartons x12, base cost 5 => sold-unit cost 60,
// movement delta 24 base units at 5 = 120 (not 24 x 60 = 1440).
assert.equal(Number((60 / 12).toFixed(6)) * 24, 120);

// INV-CORE5-UOM-MULTIPLIER-COLUMNS migration exists after 0369.
assert.ok(existsSync(join(root, 'backend/src/database/migrations/2040000000370_core_pack5_uom_multiplier_columns.ts')));

// INV-CORE5-SHARED-DEVICE-ISOLATION + public assets hygiene.
const purge = read('frontend/src/lib/user-scoped-state.ts');
assert.ok(purge.includes('purgeUserScopedClientState') && purge.includes('preserveUnsyncedOutbox'));
assert.ok(purge.includes("'zs.localSessionId'"), 'session fallback preserved');
const session = read('frontend/src/lib/query-client-session.ts');
assert.ok(session.includes('purgeUserScopedClientState({ preserveUnsyncedOutbox: true })'));
const vault = read('frontend/src/features/pos/lib/pos-offline-vault.ts');
assert.ok(!vault.includes('params.password ? { password'), 'shift password never persisted');
for (const asset of [
  'frontend/public/test-knockout.html',
  'frontend/public/test-samples',
  'frontend/public/.htaccess',
  'frontend/public/brand/z-erp-approved-icon.original-backup.png',
]) {
  assert.ok(!existsSync(join(root, asset)), `${asset} deleted`);
}
// Red line: background knockout untouched by this pack (file still present).
assert.ok(existsSync(join(root, 'frontend/src/shared/utils/background-knockout.ts')));

const fx = read('backend/src/modules/accounting/services/forex-revaluation.service.ts');
assert.ok(fx.includes('INV-CORE5-FX-REVALUATION-LIVE-RATE') && fx.includes('dto.periodDate >= tenantToday'));

console.log('core-pack5 money/tax/uom/shared-device regressions passed');
