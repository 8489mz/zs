import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

import { resolveVanReportRange } from '../../src/modules/delivery-reps/van-reports/van-reports.engine';
import { requireClientTxId } from '../../src/common/utils/client-tx-idempotency.helper';
function main(): void {
  assert.throws(() => requireClientTxId({}, 'x'), /clientTxId/);
  assert.equal(requireClientTxId({ clientTxId: 'abc-12345' }, 'x'), 'abc-12345');
  for (const [file, table] of [
    ['../../src/modules/delivery-reps/services/van-expenses-packaging-customers.service.ts', 'van_trip_expenses'],
    [
      '../../src/modules/delivery-reps/services/van-expenses-packaging-customers.service.ts',
      'van_trip_packaging_movements',
    ],
    ['../../src/modules/delivery-reps/services/van-pre-sales/create-pre-sales-order.ts', 'sales_orders'],
    ['../../src/modules/delivery-reps/services/van-transfers.service.ts', 'van_stock_transfers'],
    [
      '../../src/modules/delivery-reps/services/van-rep-financial-ledger/add-rep-bonus-or-commission.slice.ts',
      'van_rep_financial_settlements',
    ],
  ] as const)
    has(file, `findByClientTxId`, table);
  has(
    '../../src/database/migrations/2040000000377_prompt7_van_contracting_maritime_idempotency.ts',
    'uq_${table}_tenant_client_tx_id',
    'unique backstop',
  );
  // reports cohort/tag/export/date/cap
  has(
    '../../src/modules/delivery-reps/van-reports/van-reports-query2.helper.ts',
    "where('t.business_day', '>=', ctx.range.fromDate)",
    'shortage business_day cohort',
  );
  has(
    '../../src/modules/delivery-reps/van-reports/van-reports-query2.helper.ts',
    'coalesce(r.approved_at, r.created_at)',
    'return-tax basis unified',
  );
  has(
    '../../src/modules/delivery-reps/van-reports/van-reports-tabs.service.ts',
    "cohort: row.status === 'pending_approval'",
    'pending tag',
  );
  has('../../src/modules/delivery-reps/van-reports/van-reports-tabs.service.ts', 'tabFilters', 'export tab filters');
  has(
    '../../src/modules/delivery-reps/van-reports/van-reports-query2.helper.ts',
    'dr.name as repName',
    'settlement rep name',
  );
  assert.throws(
    () =>
      resolveVanReportRange({
        preset: 'custom',
        fromDate: '2026-02-31',
        toDate: '2026-03-01',
        timezone: 'Africa/Cairo',
        weekStartDay: 'saturday',
      }),
    /غير صالح/,
  );
  console.log('prompt7-van-idempotency-reports.spec: ok');
}
main();
