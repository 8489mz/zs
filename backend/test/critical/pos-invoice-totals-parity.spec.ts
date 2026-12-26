/**
 * POS invoice totals parity: the server side. The same fixture is run
 * through the screen's computePosCartTotals by
 * frontend/src/features/pos/lib/pos-invoice-totals-parity.spec.ts, which
 * also proves the net subtotal, discount and service charge used here
 * are the screen's own.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeInvoiceTotals } from '../../src/common/utils/invoice-totals';

type Case = {
  name: string;
  digits: 2 | 3;
  deliveryFee: number;
  tipAmount: number;
  taxRate: number;
  taxMode: string;
  server: { subtotal: number; discount: number; serviceCharge: number };
  expectedTaxAmount: number;
  expectedTotal: number;
};

const cases: Case[] = JSON.parse(readFileSync(join(__dirname, '../fixtures/pos-invoice-totals-cases.json'), 'utf8'));

assert.ok(cases.length > 0, 'pos-invoice-totals-cases.json must not be empty');

for (const c of cases) {
  const totals = computeInvoiceTotals(
    c.server.subtotal,
    c.server.discount,
    c.taxRate,
    c.taxMode === 'inclusive',
    c.deliveryFee,
    c.server.serviceCharge,
    c.tipAmount,
    c.digits,
  );
  assert.deepEqual(totals, { taxAmount: c.expectedTaxAmount, total: c.expectedTotal }, c.name);
}

console.log(`pos-invoice-totals-parity.spec.ts passed (${cases.length} cases)`);
