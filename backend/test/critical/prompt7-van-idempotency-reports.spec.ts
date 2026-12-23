import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

import { resolveVanReportRange } from '../../src/modules/delivery-reps/van-reports/van-reports.engine';
import { requireClientTxId } from '../../src/common/utils/client-tx-idempotency.helper';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
async function main(): Promise<void> {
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
  // Packaging movement on a settled trip: a NEW movement refuses
  // with INVALID_TRIP (the trip row is locked and must still be
  // open, mirroring recordTripExpense), while replaying the
  // original clientTxId after settlement returns the original.
  {
    const pg = await freshPGlite();
    const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
    await pg.exec(`
      CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, status text, settlement_status text);
      CREATE TABLE van_trip_packaging_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, customer_id bigint, package_type text, delivered_qty numeric DEFAULT 0, returned_qty numeric DEFAULT 0, notes text, client_tx_id text, created_at timestamptz DEFAULT NOW());
    `);
    const anyDb = db as any;
    await anyDb
      .insertInto('van_sales_trips')
      .values({ id: 11, tenant_id: 't1', account_id: 'a1', rep_id: 4, status: 'open', settlement_status: 'open' })
      .execute();
    const van = new VanSalesService(db, {} as never, {} as never, {} as never);
    const payload = {
      tripId: 11,
      packageType: 'crate_plastic',
      deliveredQty: 3,
      returnedQty: 1,
      clientTxId: 'pkg-original-1',
    };
    const first = await van.recordPackagingMovement(4, 't1', 'a1', payload);
    assert.ok(first.movementId > 0);
    await anyDb
      .updateTable('van_sales_trips')
      .set({ status: 'settled', settlement_status: 'settled' })
      .where('id', '=', 11)
      .execute();
    const replay = await van.recordPackagingMovement(4, 't1', 'a1', payload);
    assert.equal(replay.movementId, first.movementId, 'replay after settlement returns the original movement');
    await assert.rejects(
      () => van.recordPackagingMovement(4, 't1', 'a1', { ...payload, clientTxId: 'pkg-new-after-settle' }),
      (err: any) => err.code === 'INVALID_TRIP' && (err.statusCode ?? err.status) === 400,
      'a new movement on a settled trip is refused',
    );
    const rows = await anyDb.selectFrom('van_trip_packaging_movements').selectAll().execute();
    assert.equal(rows.length, 1, 'only the original movement exists');
  }
  console.log('prompt7-van-idempotency-reports.spec: ok');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
