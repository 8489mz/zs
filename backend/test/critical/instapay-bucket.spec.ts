/*
 * Instapay bucket (INV-INSTAPAY-BUCKET).
 *
 * Drives the real sales-query helper filter/summary and pins the
 * read-side wiring: home breakdown channels, sales filter in the
 * query service, instapayTotal aggregate, payment labels, and
 * treasury channel visibility (select + mapper + card column +
 * rep_cash_remittance format). No treasury row is written for a van
 * instapay sale here — visibility only.
 *
 * Run from backend/: ts-node test/critical/instapay-bucket.spec.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { filterSales, summarizeSales } from '../../src/modules/sales/helpers/sales-query.helper';

const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

async function main(): Promise<void> {
  const rows = [
    {
      id: '1',
      docNo: 'A1',
      total: 600,
      paymentType: 'instapay',
      paymentChannel: 'bank_transfer',
      status: 'posted',
      date: '2026-12-06',
    },
    {
      id: '2',
      docNo: 'A2',
      total: 150,
      paymentType: 'cash',
      paymentChannel: 'instapay',
      status: 'posted',
      date: '2026-12-06',
    },
    {
      id: '3',
      docNo: 'A3',
      total: 200,
      paymentType: 'instapay',
      paymentChannel: 'cash',
      status: 'posted',
      date: '2026-12-06',
    },
    {
      id: '4',
      docNo: 'A4',
      total: 350,
      paymentType: 'vodafone_cash',
      paymentChannel: 'vodafone_cash',
      status: 'posted',
      date: '2026-12-06',
    },
    {
      id: '5',
      docNo: 'A5',
      total: 90,
      paymentType: 'cash',
      paymentChannel: 'wallet',
      status: 'posted',
      date: '2026-12-06',
    },
    {
      id: '6',
      docNo: 'A6',
      total: 100,
      paymentType: 'cash',
      paymentChannel: 'cash',
      status: 'posted',
      date: '2026-12-06',
    },
  ];
  const ids = (list: unknown[]) => list.map((row: any) => row.id).sort();
  assert.deepEqual(
    ids(filterSales(rows as never, { filter: 'instapay' })),
    ['1', '2', '3'],
    'instapay filter: channel instapay/bank_transfer or type instapay',
  );
  assert.deepEqual(
    ids(filterSales(rows as never, { filter: 'wallet' })),
    ['4', '5'],
    'wallet filter: channel wallet/vodafone_cash or type',
  );
  assert.equal(summarizeSales(rows as never).instapayTotal, 950, 'instapayTotal 600 + 150 + 200');

  const reports = read('../../src/modules/reports/reports.service.ts');
  assert.ok(
    reports.includes("sp.payment_channel in ('instapay', 'bank_transfer', 'vodafone_cash')"),
    'home instapay tender channels',
  );
  assert.ok(reports.includes("sp.payment_channel = 'wallet'"), 'home online is wallet only');
  const salesQuery = read('../../src/modules/sales/services/sales-query.service.ts');
  assert.ok(
    salesQuery.includes("eb('s.payment_channel', 'in', ['instapay', 'bank_transfer'])"),
    'sales instapay filter channels',
  );
  assert.ok(
    salesQuery.includes("eb('s.payment_channel', 'in', ['wallet', 'vodafone_cash'])"),
    'sales wallet filter channels',
  );
  assert.ok(salesQuery.includes('agg_instapay_total'), 'instapayTotal aggregate');
  const treasuryAdmin = read('../../src/modules/reports/services/reports-admin.service.ts');
  assert.ok(treasuryAdmin.includes("'t.payment_channel'"), 'treasury select carries payment_channel');
  const treasuryOps = read('../../src/modules/reports/helpers/reports-ops.helper.ts');
  assert.ok(treasuryOps.includes('paymentChannel: row.payment_channel'), 'treasury mapper passes paymentChannel');
  const treasuryCard = read('../../../frontend/src/features/treasury/components/TreasuryTransactionsCard.tsx');
  assert.ok(treasuryCard.includes('formatTreasuryChannel(row.paymentChannel)'), 'treasury card channel column');
  const treasuryHelpers = read('../../../frontend/src/features/treasury/lib/treasury-page.helpers.ts');
  assert.ok(treasuryHelpers.includes("'rep_cash_remittance': 'توريد نقدية مندوب'"), 'rep_cash_remittance format');

  const invariants = read('../../../ARCHITECTURE_INVARIANTS.md');
  const invCount = (invariants.match(/INV-INSTAPAY-BUCKET/g) || []).length;
  assert.equal(invCount, 1, 'INV-INSTAPAY-BUCKET must appear exactly once in ARCHITECTURE_INVARIANTS.md');

  console.log('instapay-bucket: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
