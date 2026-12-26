/*
 * Supplier subledger, treasury and journal single-owner guard.
 *
 * THE RULE: `suppliers.balance` + `supplier_ledger` are written by
 * partner-ledger-writer.ts, `treasury_transactions` by
 * treasury-transaction-writer.ts, and journal headers/lines by the two
 * journal services. Posted journal rows accept metadata updates only
 * (numbering, reversal links, source id, bank reconciliation).
 *
 * WHAT THIS PINS: every direct write site (Kysely and raw SQL) in
 * backend/src outside database/migrations, as an exact list per file.
 * Shrink-only: a new site, a new column on an update, or a site that
 * disappeared all fail. When a file has no site left, delete its entry.
 */
import { strict as assert } from 'node:assert';
import { scanSourceTree, scanWrites } from '../helpers/financial-write-scanner';

const SUPPLIER_OWNER = 'backend/src/common/utils/partner-ledger-writer.ts';
const TREASURY_OWNER = 'backend/src/common/utils/treasury-transaction-writer.ts';
const ACCOUNTING = 'backend/src/modules/accounting/services';
const SETTINGS = 'backend/src/modules/settings/services';

const ENTRY_NO = 'update journal_entries {entry_no,updated_at}';
const REVERSED_BY = 'update journal_entries {reversed_by_entry_id,updated_at}';
const REVERSAL_OF = 'update journal_entries {reversal_of_entry_id,updated_at}';
const RECONCILE = 'update journal_entry_lines {is_reconciled,reconciled_at}';

/** The only columns any update of a journal table may set. */
const JOURNAL_METADATA = new Set([
  'entry_no',
  'updated_at',
  'reversed_by_entry_id',
  'reversal_of_entry_id',
  'source_id',
  'is_reconciled',
  'reconciled_at',
]);

const PINNED: Record<string, string[]> = {
  // canonical owners
  [SUPPLIER_OWNER]: ['insert supplier_ledger', 'update suppliers {balance}'],
  [TREASURY_OWNER]: ['insert treasury_transactions'],
  [`${ACCOUNTING}/journal-posting-core.service.ts`]: [
    'insert journal_entries',
    'insert journal_entry_lines',
    ENTRY_NO,
    REVERSED_BY,
  ],
  [`${ACCOUNTING}/accounting-journals-write.service.ts`]: [
    'insert journal_entries',
    'insert journal_entries',
    'insert journal_entry_lines',
    'insert journal_entry_lines',
    ENTRY_NO,
    ENTRY_NO,
    REVERSED_BY,
  ],

  // journal metadata updates
  [`${ACCOUNTING}/accounting-bank-statements.service.ts`]: [RECONCILE, RECONCILE],
  [`${ACCOUNTING}/fiscal-year-close.service.ts`]: [ENTRY_NO],
  [`${ACCOUNTING}/fiscal-year-periods.service.ts`]: [ENTRY_NO, REVERSAL_OF, REVERSED_BY],
  [`${ACCOUNTING}/forex-revaluation.service.ts`]: [ENTRY_NO, 'update journal_entries {source_id,updated_at}'],
  [`${ACCOUNTING}/sales-returns-posting/reverse-sale-journal.ts`]: [REVERSED_BY, REVERSED_BY],

  // supplier rows created at a literal zero balance (no subledger move)
  'backend/src/modules/accounting/partner-subledger.ts': ['insert suppliers balance=0'],
  'backend/src/modules/import-sales/services/import-sourcing.service.ts': ['insert suppliers balance=0'],
  'backend/src/modules/partners/partners/supplier-crud.slice.ts': ['insert suppliers balance=0'],
  [`${SETTINGS}/settings-import/settings-import-guards.ts`]: ['dynamic insert', 'insert suppliers balance=0'],
  [`${SETTINGS}/settings-import/settings-import-suppliers-stock.ts`]: ['insert suppliers balance=0'],

  // reviewed split write: routed to the owner in the next change
  'backend/src/modules/import-sales/services/import-foreign-transfers.service.ts': ['update suppliers {balance}'],

  // reviewed repair: admin reconcile rewrites the balance from the ledger sum
  [`${SETTINGS}/settings-admin.service.ts`]: ['update suppliers {balance,updated_at}'],

  // one-off legacy data migration
  'backend/src/database/legacy-migration/entities/parties.migration.ts': ['insert suppliers balance=?'],
  'backend/src/database/legacy-migration/entities/transactions.migration.ts': [
    'insert supplier_ledger',
    'insert treasury_transactions',
  ],

  // demo seed / clear / wipe
  [`${SETTINGS}/demo-data/settings-demo-data-clear.ts`]: ['delete suppliers'],
  [`${SETTINGS}/demo-data/settings-demo-data-seed.ts`]: ['insert suppliers balance=?'],
  [`${SETTINGS}/demo-data/settings-demo-data-wipe.ts`]: [
    'delete treasury_transactions',
    'delete treasury_transactions',
  ],
  [`${SETTINGS}/settings-demo-data-wipe-tables.ts`]: [
    'delete journal_entries',
    'delete journal_entry_lines',
    'delete supplier_ledger',
    'delete suppliers',
    'delete treasury_transactions',
  ],

  // generic machinery whose table name is not resolvable in-file (reviewed sites only)
  [`${SETTINGS}/settings-demo-data-wipe-sweep.ts`]: ['dynamic delete'],
  [`${SETTINGS}/settings-backup.service.ts`]: [
    'dynamic delete',
    'dynamic delete',
    'dynamic delete',
    'dynamic insert',
    'dynamic insert',
    'dynamic insert',
  ],
  'backend/src/common/utils/batch-ledger-writer.ts': [
    'dynamic delete',
    'dynamic insert',
    'dynamic insert',
    'dynamic insert',
    'dynamic update {...}',
    'dynamic update {...}',
    'dynamic update {...}',
  ],
  'backend/src/core/tenant-transfer/tenant-package.ts': ['dynamic delete', 'dynamic insert', 'dynamic insert'],
  'backend/src/modules/hr/services/hr-leave.service.ts': [
    'dynamic insert',
    'dynamic update {code,description,is_active,name,updated_at,updated_by}',
    'dynamic update {is_active,updated_at,updated_by}',
  ],
  'backend/src/modules/saas-admin/saas-admin/saas-admin-lifecycle.ts': ['dynamic delete', 'dynamic update {}'],
};

/** Every evasion shape must be caught, and non-writes must not be counted. */
const PROBES: Array<[string, string, string[]]> = [
  ['kysely insert', `trx.insertInto('treasury_transactions').values({ amount: 1 });`, ['insert treasury_transactions']],
  ['raw insert', 'sql`INSERT INTO supplier_ledger (amount) VALUES (1)`;', ['insert supplier_ledger']],
  ['raw delete', 'sql`DELETE FROM journal_entry_lines WHERE id = 1`;', ['delete journal_entry_lines']],
  [
    'aliased raw update',
    'sql`UPDATE journal_entry_lines l SET debit = 0, account_id = 2 WHERE l.id = 1`;',
    ['update journal_entry_lines {account_id,debit}'],
  ],
  [
    'set object built in steps',
    `const patch: any = { entry_no: n }; patch.status = 'void'; trx.updateTable('journal_entries').set(patch);`,
    ['update journal_entries {entry_no,status}'],
  ],
  [
    'callback set',
    `trx.updateTable('suppliers').set((eb) => ({ balance: eb('balance', '-', 1) }));`,
    ['update suppliers {balance}'],
  ],
  [
    'key/value set',
    `trx.updateTable('journal_entries').set('entry_date', d);`,
    ['update journal_entries {entry_date}'],
  ],
  [
    'variable table',
    `const t = c ? 'suppliers' : 'customers'; trx.updateTable(t).set({ balance: 1 });`,
    ['update suppliers {balance}'],
  ],
  ['unresolved table', `trx.deleteFrom(table).execute();`, ['dynamic delete']],
  ['supplier profile edit', `trx.updateTable('suppliers').set({ name });`, []],
  ['read is not a write', `trx.selectFrom('supplier_ledger').selectAll();`, []],
  ['comment is not a write', `// trx.insertInto('supplier_ledger')\nconst x = 1;`, []],
];

function main(): void {
  for (const [name, source, expected] of PROBES) {
    assert.deepEqual(scanWrites(source), expected, `scanner probe failed: ${name}`);
  }

  const actual = scanSourceTree();
  for (const [file, sites] of actual) {
    for (const site of sites) {
      const update = /^update journal_(?:entries|entry_lines) \{(.*)\}$/.exec(site);
      if (!update) continue;
      const forbidden = update[1].split(',').filter((column) => !JOURNAL_METADATA.has(column));
      assert.deepEqual(forbidden, [], `${file}: posted journal rows accept metadata updates only, found ${site}`);
    }
  }

  const files = new Set([...Object.keys(PINNED), ...actual.keys()]);
  for (const file of [...files].sort()) {
    assert.deepEqual(
      actual.get(file) ?? [],
      [...(PINNED[file] ?? [])].sort(),
      `${file}: direct financial writes differ from the pin. Route new writes through the canonical writer; ` +
        'when a site is removed, shrink the pin in the same change.',
    );
  }

  console.log(`supplier/treasury/journal single-owner guard passed (files=${actual.size})`);
}

main();
