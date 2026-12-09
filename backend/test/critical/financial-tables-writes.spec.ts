/*
 * Shared Financial Tables Direct-Write Allowlist & Blast-Radius Ratchet
 * (Phase 1 Guardrails — 2026-12-09).
 *
 * Drives the single shared scanner in scripts/generate-db-table-impact.mjs
 * (no duplicated regex logic) to enforce shrinking-only write ceilings on the
 * 7 shared financial tables:
 *   - treasury_transactions (43 business sites / 27 files / 13 modules)
 *   - customer_ledger       (15 business sites / 11 files /  8 modules)
 *   - supplier_ledger       ( 6 business sites /  6 files /  6 modules)
 *   - sales                 (32 business sites / 20 files /  6 modules)
 *   - cashier_shifts        (19 business sites /  9 files /  5 modules)
 *   - journal_entries       (16 business sites /  6 files / accounting ONLY)
 *   - journal_entry_lines   ( 5 business sites /  3 files / accounting ONLY)
 *
 * Shrinking is allowed (moving callers to canonical writers passes); adding any
 * unlisted writer file or growing any file's write count fails immediately.
 * Also enforces:
 *   - Fail-First self-tests against the shared scanner (--scan-stdin)
 *   - Strict accounting-only ownership of journal_entries & journal_entry_lines
 *   - Tier-2 quarantine (hr, maritime-freight, contracting) against new writes
 *   - Zero drift on docs/DB_TABLE_IMPACT.md (--check)
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const GENERATOR_SCRIPT = path.join(REPO_ROOT, 'scripts', 'generate-db-table-impact.mjs');
const IMPACT_DOC = path.join(REPO_ROOT, 'docs', 'DB_TABLE_IMPACT.md');

interface AccessEntry {
  owner: string;
  file: string;
  count: number;
  ops: string[];
}

interface TableScanSummary {
  businessWriterModules: string[];
  businessWriteSites: number;
  businessWriteFiles: number;
  adminWriterModules: string[];
  adminWriteSites: number;
  businessReaderModules: string[];
  businessReadSites: number;
  businessReadFiles: number;
  businessWriters: AccessEntry[];
  adminWriters: AccessEntry[];
  businessReaders: AccessEntry[];
  adminReaders: AccessEntry[];
}

interface SourceHit {
  writes: number;
  writeOps: string[];
  reads: number;
  readOps: string[];
}

type TableName =
  | 'treasury_transactions'
  | 'customer_ledger'
  | 'supplier_ledger'
  | 'sales'
  | 'cashier_shifts'
  | 'journal_entries'
  | 'journal_entry_lines';

const QUARANTINED_TIER2_OWNERS = new Set(['modules/hr', 'modules/maritime-freight', 'modules/contracting']);

const PINNED_BUSINESS_WRITES: Record<TableName, Record<string, number>> = {
  treasury_transactions: {
    'backend/src/modules/cash-drawer/cash-drawer-write.service.ts': 1,
    'backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts': 1,
    'backend/src/modules/cash-drawer/helpers/cash-drawer-transfer.helper.ts': 2,
    'backend/src/modules/contracting/services/contracting-posting.service.ts': 1,
    'backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts': 3,
    'backend/src/modules/delivery-reps/services/van-rep-financial-ledger/rep-shortage-custody.slice.ts': 1,
    'backend/src/modules/delivery-reps/services/van-targets.service.ts': 1,
    'backend/src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service.ts': 2,
    'backend/src/modules/hr/hr-treasury.adapter.ts': 3,
    'backend/src/modules/hr/services/hr-advances.service.ts': 1,
    'backend/src/modules/hr/services/hr-payroll-posting.service.ts': 2,
    'backend/src/modules/import-sales/services/import-container-deposits.service.ts': 2,
    'backend/src/modules/import-sales/services/import-container-preorders.service.ts': 2,
    'backend/src/modules/import-sales/services/import-foreign-transfers.service.ts': 1,
    'backend/src/modules/import-sales/services/import-projects-partners.service.ts': 2,
    'backend/src/modules/import-sales/services/import-treasury.service.ts': 2,
    'backend/src/modules/maintenance/maintenance/create-ticket.slice.ts': 1,
    'backend/src/modules/maintenance/maintenance/update-ticket-status.slice.ts': 2,
    'backend/src/modules/pharmacy/pharmacy/clinical.slice.ts': 1,
    'backend/src/modules/pharmacy/pharmacy/prescriptions.slice.ts': 1,
    'backend/src/modules/purchases/services/purchases-finance.service.ts': 1,
    'backend/src/modules/returns/returns-write-helpers.service.ts': 1,
    'backend/src/modules/sales/services/create-sale/finalize-sale.ts': 1,
    'backend/src/modules/sales/services/sales-finance.service.ts': 2,
    'backend/src/modules/services/services.service.ts': 2,
    'backend/src/modules/tradein/tradein.service.ts': 1,
    'backend/src/modules/treasury/treasury.service.ts': 3,
  },
  customer_ledger: {
    'backend/src/modules/accounting/services/pdc-cheques/sync-sub-ledgers.slice.ts': 1,
    'backend/src/modules/delivery-reps/services/van-collections-and-swaps/approve-damaged-swap.slice.ts': 1,
    'backend/src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts': 1,
    'backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts': 2,
    'backend/src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts': 2,
    'backend/src/modules/maritime-freight/maritime-freight-invoicing.service.ts': 1,
    'backend/src/modules/partners/partners/customer-opening-balances.slice.ts': 1,
    'backend/src/modules/purchases/services/purchases-finance.service.ts': 1,
    'backend/src/modules/returns/returns-write-helpers.service.ts': 1,
    'backend/src/modules/sales/services/sales-finance.service.ts': 3,
    'backend/src/modules/settings/services/settings-import/settings-import-opening-balances.ts': 1,
  },
  supplier_ledger: {
    'backend/src/modules/accounting/services/pdc-cheques/sync-sub-ledgers.slice.ts': 1,
    'backend/src/modules/import-sales/services/import-foreign-transfers.service.ts': 1,
    'backend/src/modules/partners/partners/customer-opening-balances.slice.ts': 1,
    'backend/src/modules/purchases/services/purchases-finance.service.ts': 1,
    'backend/src/modules/returns/returns-write-helpers.service.ts': 1,
    'backend/src/modules/settings/services/settings-import/settings-import-opening-balances.ts': 1,
  },
  sales: {
    'backend/src/modules/accounting/services/payment-allocation.service.ts': 1,
    'backend/src/modules/delivery-reps/delivery-reps-driver-orders.service.ts': 3,
    'backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts': 3,
    'backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts': 2,
    'backend/src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts': 1,
    'backend/src/modules/import-sales/services/import-container-preorders.service.ts': 2,
    'backend/src/modules/sales/services/commercial-subscription.service.ts': 1,
    'backend/src/modules/sales/services/create-sale/finalize-sale.ts': 1,
    'backend/src/modules/sales/services/create-sale/insert-sale-and-stock.ts': 2,
    'backend/src/modules/sales/services/kds.service.ts': 1,
    'backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts': 1,
    'backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts': 1,
    'backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts': 2,
    'backend/src/modules/sales/services/sales-pos-audit.helper.ts': 1,
    'backend/src/modules/storefront/services/storefront-merchant-orders.service.ts': 2,
    'backend/src/modules/storefront/services/storefront-order-create.service.ts': 1,
    'backend/src/modules/tax-integration/services/eta-submission/eta-signature-bridge.service.ts': 2,
    'backend/src/modules/tax-integration/services/eta-submission/eta-submission.service.ts': 3,
    'backend/src/modules/tax-integration/services/zatca/zatca-phase2.service.ts': 1,
    'backend/src/modules/tax-integration/services/zatca/zatca-submission.service.ts': 1,
  },
  cashier_shifts: {
    'backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/cashier-shift-variance.slice.ts': 3,
    'backend/src/modules/cash-drawer/cash-drawer-reads.service.ts': 1,
    'backend/src/modules/cash-drawer/cash-drawer-write.service.ts': 7,
    'backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts': 1,
    'backend/src/modules/cash-drawer/helpers/cash-drawer-transfer.helper.ts': 2,
    'backend/src/modules/hr/services/hr-advances.service.ts': 1,
    'backend/src/modules/hr/services/hr-payroll-posting.service.ts': 2,
    'backend/src/modules/returns/returns-write-helpers.service.ts': 1,
    'backend/src/modules/treasury/treasury.service.ts': 1,
  },
  journal_entries: {
    'backend/src/modules/accounting/services/accounting-journals-write.service.ts': 5,
    'backend/src/modules/accounting/services/fiscal-year-close.service.ts': 1,
    'backend/src/modules/accounting/services/fiscal-year-periods.service.ts': 3,
    'backend/src/modules/accounting/services/forex-revaluation.service.ts': 2,
    'backend/src/modules/accounting/services/journal-posting-core.service.ts': 3,
    'backend/src/modules/accounting/services/sales-returns-posting/reverse-sale-journal.ts': 2,
  },
  journal_entry_lines: {
    'backend/src/modules/accounting/services/accounting-bank-statements.service.ts': 2,
    'backend/src/modules/accounting/services/accounting-journals-write.service.ts': 2,
    'backend/src/modules/accounting/services/journal-posting-core.service.ts': 1,
  },
};

const PINNED_ADMIN_WRITES: Record<TableName, Record<string, number>> = {
  treasury_transactions: {
    'backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts': 2,
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
  customer_ledger: {
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
  supplier_ledger: {
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
  sales: {
    'backend/src/modules/settings/services/demo-data/settings-demo-data-clear.ts': 1,
    'backend/src/modules/settings/services/demo-data/settings-demo-data-seed.ts': 2,
    'backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts': 2,
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
  cashier_shifts: {
    'backend/src/modules/settings/services/demo-data/settings-demo-data-seed.ts': 1,
    'backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts': 2,
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
  journal_entries: {
    'backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts': 2,
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
  journal_entry_lines: {
    'backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts': 2,
    'backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts': 1,
  },
};

function scanSnippetViaGenerator(source: string): Record<string, SourceHit> {
  const out = execFileSync('node', [GENERATOR_SCRIPT, '--scan-stdin'], {
    cwd: REPO_ROOT,
    input: source,
    encoding: 'utf8',
  });
  return JSON.parse(out) as Record<string, SourceHit>;
}

async function main(): Promise<void> {
  assert.ok(fs.existsSync(GENERATOR_SCRIPT), 'scripts/generate-db-table-impact.mjs must exist');
  assert.ok(fs.existsSync(IMPACT_DOC), 'docs/DB_TABLE_IMPACT.md must exist');

  // 0. Fail-First self-tests against the REAL shared scanner (--scan-stdin):
  //    proves Kysely writes, Raw SQL writes, comment stripping, DELETE-not-read,
  //    and exact table-name boundary matching.
  const kyselySample = `
    await trx.insertInto('treasury_transactions').values({}).execute();
    await trx.updateTable('sales as s').set({ status: 'void' }).execute();
    await trx.deleteFrom('customer_ledger').where('id', '=', 1).execute();
    await db.insertInto('supplier_ledger').values({}).execute();
    await db.updateTable('cashier_shifts').set({ status: 'closed' }).execute();
    await db.insertInto('journal_entries').values({}).execute();
    await db.insertInto('journal_entry_lines').values({}).execute();
    await db.selectFrom('sales as s').innerJoin('cashier_shifts', 'cashier_shifts.id', 's.shift_id').execute();
  `;
  const kyselyHits = scanSnippetViaGenerator(kyselySample);
  assert.equal(kyselyHits.treasury_transactions?.writes, 1, 'scanner must catch Kysely insertInto');
  assert.deepEqual(kyselyHits.treasury_transactions?.writeOps, ['insert']);
  assert.equal(kyselyHits.sales?.writes, 1, 'scanner must catch Kysely updateTable with alias');
  assert.deepEqual(kyselyHits.sales?.writeOps, ['update']);
  assert.equal(kyselyHits.sales?.reads, 1, 'scanner must catch Kysely selectFrom');
  assert.equal(kyselyHits.customer_ledger?.writes, 1, 'scanner must catch Kysely deleteFrom');
  assert.deepEqual(kyselyHits.customer_ledger?.writeOps, ['delete']);
  assert.equal(kyselyHits.supplier_ledger?.writes, 1, 'scanner must catch supplier_ledger insertInto');
  assert.equal(kyselyHits.cashier_shifts?.writes, 1, 'scanner must catch cashier_shifts updateTable');
  assert.equal(kyselyHits.cashier_shifts?.reads, 1, 'scanner must catch Kysely innerJoin');
  assert.equal(kyselyHits.journal_entries?.writes, 1, 'scanner must catch journal_entries insertInto');
  assert.equal(kyselyHits.journal_entry_lines?.writes, 1, 'scanner must catch journal_entry_lines insertInto');

  const rawSqlSample = `
    await sql\`INSERT INTO treasury_transactions (amount) VALUES (10)\`.execute(trx);
    await sql\`UPDATE sales s SET status = 'cancelled' WHERE id = 1\`.execute(trx);
    await sql\`DELETE FROM cashier_shifts WHERE id = 99\`.execute(trx);
    await sql\`SELECT * FROM customer_ledger JOIN supplier_ledger ON true\`.execute(trx);
  `;
  const rawSqlHits = scanSnippetViaGenerator(rawSqlSample);
  assert.equal(rawSqlHits.treasury_transactions?.writes, 1, 'scanner must catch Raw SQL INSERT INTO');
  assert.equal(rawSqlHits.sales?.writes, 1, 'scanner must catch Raw SQL UPDATE ... SET with alias');
  assert.equal(rawSqlHits.cashier_shifts?.writes, 1, 'scanner must catch Raw SQL DELETE FROM');
  assert.equal(rawSqlHits.cashier_shifts?.reads, 0, 'Raw SQL DELETE FROM must not be double-counted as a read');
  assert.equal(rawSqlHits.customer_ledger?.reads, 1, 'scanner must catch Raw SQL FROM');
  assert.equal(rawSqlHits.supplier_ledger?.reads, 1, 'scanner must catch Raw SQL JOIN');

  const ignoredSample = `
    // trx.insertInto('sales').values({}).execute();
    // UPDATE treasury_transactions SET amount = 0;
    /*
     * trx.deleteFrom('customer_ledger').execute();
     * INSERT INTO supplier_ledger (amount) VALUES (1);
     * DELETE FROM journal_entries;
     */
    await trx.insertInto('sales_orders').values({}).execute();
    await trx.updateTable('van_sales_trips').set({}).execute();
    await trx.deleteFrom('customer_ledger_archive').execute();
    await trx.insertInto('supplier_ledger_backup').values({}).execute();
    await trx.selectFrom('cashier_shifts_history').execute();
  `;
  const ignoredHits = scanSnippetViaGenerator(ignoredSample);
  assert.deepEqual(
    ignoredHits,
    {},
    `scanner must ignore commented-out writes and prefix-similar table names, got ${JSON.stringify(ignoredHits)}`,
  );

  // 1. Live repository scan via the shared generator (--json).
  const rawJson = execFileSync('node', [GENERATOR_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const live = JSON.parse(rawJson) as Record<TableName, TableScanSummary>;

  const tables = Object.keys(PINNED_BUSINESS_WRITES) as TableName[];
  const summaryParts: string[] = [];

  for (const table of tables) {
    const scan = live[table];
    assert.ok(scan, `generator must report scan summary for ${table}`);
    // Floor sanity guard so a broken scanner can never pass vacuously.
    assert.ok(scan.businessWriteSites >= 1, `scanner found 0 business writes for ${table}: scanner may be broken`);

    const businessAllowlist = PINNED_BUSINESS_WRITES[table];
    const businessCapTotal = Object.values(businessAllowlist).reduce((s, n) => s + n, 0);
    for (const entry of scan.businessWriters) {
      const allowed = businessAllowlist[entry.file];
      if (QUARANTINED_TIER2_OWNERS.has(entry.owner)) {
        assert.ok(
          allowed !== undefined && entry.count <= allowed,
          `TIER-2 QUARANTINE VIOLATION: ${entry.owner} (${entry.file}) writes ${entry.count}x to ${table} (cap ${allowed ?? 0})`,
        );
      }
      assert.ok(
        allowed !== undefined,
        `unlisted direct business writer for ${table}: ${entry.file} (${entry.count} sites, owner ${entry.owner}). Route through canonical writer or re-pin intentionally.`,
      );
      assert.ok(
        entry.count <= allowed,
        `direct business writes to ${table} grew in ${entry.file}: ${entry.count} > pinned ${allowed}`,
      );
    }
    assert.ok(
      scan.businessWriteSites <= businessCapTotal,
      `total business writes to ${table} grew to ${scan.businessWriteSites} (cap ${businessCapTotal})`,
    );

    const adminAllowlist = PINNED_ADMIN_WRITES[table];
    const adminCapTotal = Object.values(adminAllowlist).reduce((s, n) => s + n, 0);
    for (const entry of scan.adminWriters) {
      const allowed = adminAllowlist[entry.file];
      assert.ok(allowed !== undefined, `unlisted admin/demo writer for ${table}: ${entry.file} (${entry.count} sites)`);
      assert.ok(
        entry.count <= allowed,
        `admin/demo writes to ${table} grew in ${entry.file}: ${entry.count} > pinned ${allowed}`,
      );
    }
    assert.ok(
      scan.adminWriteSites <= adminCapTotal,
      `total admin/demo writes to ${table} grew to ${scan.adminWriteSites} (cap ${adminCapTotal})`,
    );

    summaryParts.push(`${table}=${scan.businessWriteSites}w/${scan.businessWriterModules.length}m`);
  }

  // 2. Strict accounting-only business ownership for GL journal tables.
  for (const glTable of ['journal_entries', 'journal_entry_lines'] as const) {
    assert.deepEqual(
      live[glTable].businessWriterModules,
      ['modules/accounting'],
      `${glTable} must only be written by modules/accounting (found ${JSON.stringify(live[glTable].businessWriterModules)})`,
    );
  }

  // 3. Zero drift on docs/DB_TABLE_IMPACT.md (--check).
  try {
    execFileSync('node', [GENERATOR_SCRIPT, '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; status?: number };
    assert.fail(
      `docs/DB_TABLE_IMPACT.md drift check failed (exit ${failed.status}): ${failed.stderr || failed.stdout || ''}`,
    );
  }

  console.log(`financial tables writes ratchet passed (${summaryParts.join(', ')})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
