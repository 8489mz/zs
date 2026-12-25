/*
 * Prompt 9 [F6,F7,A12,S13,P19,P20,P21,I10,X21] memory protection:
 * 366-day report cap, SQL-aggregated heavy reports, mandatory bounded
 * pagination on the named lists.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  assertReportRangeWithinCap,
  MAX_REPORT_RANGE_DAYS,
  parseRange,
  resolveTenantDayRange,
} from '../../src/modules/reports/helpers/reports-range.helper';
import { boundedPage } from '../../src/common/utils/bounded-page';
import { EtaSubmissionService } from '../../src/modules/tax-integration/services/eta-submission/eta-submission.service';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

async function main(): Promise<void> {
  assert.equal(MAX_REPORT_RANGE_DAYS, 366);
  assert.throws(() => parseRange({ from: '2024-01-01', to: '2026-01-01' } as never), /366/, 'parseRange rejects >366d');
  assert.throws(() => resolveTenantDayRange('2024-01-01', '2026-06-01'), /366/, 'tenant-day range capped');
  assertReportRangeWithinCap(new Date('2026-01-01'), new Date('2026-12-31'));
  // The one full-history exception is opt-in only (partner statement):
  // default callers above still refuse >366d, the opted-in range passes,
  // and reversed bounds still refuse even when opted in.
  assert.equal(
    parseRange({ from: '2000-01-01T00:00:00.000Z' } as never, 'Africa/Cairo', { allowFullHistoryRange: true }).from,
    '2000-01-01T00:00:00.000Z',
  );
  assert.ok(
    resolveTenantDayRange('2000-01-01', '2026-06-01', 'Africa/Cairo', { allowFullHistoryRange: true }).from,
    'opted-in tenant-day range passes',
  );
  assert.throws(
    () =>
      parseRange({ from: '2026-06-01', to: '2026-01-01' } as never, 'Africa/Cairo', {
        allowFullHistoryRange: true,
      }),
    /INVALID_DATE_RANGE|تاريخ البداية/,
    'reversed opted-in range still refuses',
  );
  assert.deepEqual(boundedPage(1, 99999, 200, 200), { page: 1, pageSize: 200, offset: 0 });
  assert.deepEqual(boundedPage(3, 50, 200, 200), { page: 3, pageSize: 50, offset: 100 });

  // SQL aggregation + ceilings are present at every named site.
  const menu = read('../../src/modules/reports/helpers/reports-menu-engineering.helper.ts');
  assert.ok(
    menu.includes('sum(${netQty} * coalesce(si.unit_multiplier, 1))') &&
      menu.includes('groupBy') &&
      menu.includes('.limit(2000)'),
    'menu SQL agg',
  );
  const food = read('../../src/modules/reports/helpers/reports-food-waste.helper.ts');
  assert.ok(food.includes("groupBy(['si.product_id', 'si.modifiers'])"), 'food-waste SQL agg');
  assert.ok(
    food.includes('coalesce(sum(qty), 0)') && food.includes("groupBy(['product_id', 'movement_type'])"),
    'stock movements SQL agg',
  );
  const summary = read('../../src/modules/reports/services/reports-summary.service.ts');
  assert.ok(summary.includes('limit 1000') && summary.includes('truncated'), 'debt-aging ceiling');
  assert.ok(summary.includes('.limit(2000)'), 'forecast ceiling');
  assert.equal(
    summary.split('allowFullHistoryRange: true').length - 1,
    1,
    'exactly one full-history opt-in in reports-summary (the partner statement)',
  );
  const rollup = read('../../src/modules/reports/services/daily-commercial-rollup.service.ts');
  assert.ok(rollup.includes('assertReportRangeWithinCap(from, to)'), 'recompute-range cap');
  const manager = read('../../src/modules/manager-actions/manager-actions.service.ts');
  // Every loader query in the file carries a ceiling before it executes.
  const managerExecutes = [...manager.matchAll(/\.execute\(\)/g)];
  assert.ok(managerExecutes.length > 0, 'manager loaders present');
  for (const match of managerExecutes) {
    const before = manager.slice(Math.max(0, match.index - 300), match.index);
    assert.ok(before.includes('.limit('), 'manager loader execute without a preceding limit');
  }
  for (const rel of [
    '../../src/modules/partners/partners/customer-listing.slice.ts',
    '../../src/modules/partners/partners/supplier-crud.slice.ts',
    '../../src/modules/purchases/services/goods-receipt-create.service.ts',
    '../../src/modules/purchases/services/supplier-bills.service.ts',
    '../../src/modules/inventory/services/inventory-scope.service.ts',
    '../../src/modules/tax-integration/services/zatca/zatca-submission.service.ts',
  ]) {
    assert.ok(read(rel).includes('.limit('), `${rel} bounded`);
  }
  const dup = read('../../src/modules/purchases/services/purchases-query.service.ts');
  assert.ok(dup.includes('.limit(200)') && dup.includes('supplier_invoice_no'), 'duplicate check targeted+bounded');

  // ETA pending list really paginates against a database.
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, created_at timestamptz, total numeric, eta_status text, customer_name text);
      INSERT INTO sales SELECT g, 't1', 'INV-'||g, NOW() - (g||' minutes')::interval, 10, 'pending', 'c' FROM generate_series(1, 250) g;
    `);
    const eta = new EtaSubmissionService(db, {} as never, {} as never, {} as never);
    const page1 = await eta.getPendingInvoices('t1');
    assert.equal(page1.length, 200, 'default page is the 200 ceiling');
    const page2 = await eta.getPendingInvoices('t1', { page: 2, pageSize: 200 });
    assert.equal(page2.length, 50, 'second page walks the queue');
    const capped = await eta.getPendingInvoices('t1', { page: 1, pageSize: 99999 });
    assert.equal(capped.length, 200, 'pageSize cannot exceed the ceiling');
    console.log('prompt9-memory-pagination.spec: ok');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
