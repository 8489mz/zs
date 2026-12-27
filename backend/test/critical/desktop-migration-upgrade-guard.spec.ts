/*
 * Upgrade safety: an offline client can jump many versions at once.
 *  - migration names are unique and ordered;
 *  - a released migration is never renamed or removed without an entry
 *    in reconcileRenamedMigrations (released list: test/fixtures);
 *  - migrations added after the baseline destroy no data.
 * Adding a migration = append its name to released-migrations.txt.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findDestructiveStatements } from '../helpers/migration-destructive-scan';

const SRC = path.resolve(__dirname, '../../src/database');
/** Tail when this guard was added; only later files are scanned for destructive SQL. */
const BASELINE_TAIL = '2040000000391_van_electronic_collection_treasury_backfill';
const DUPLICATE_PREFIXES = [
  '1710000017300',
  '2040000000205',
  '2040000000233',
  '2040000000252',
  '2040000000256',
  '2040000000257',
  '2040000000258',
  '2040000000293',
];
/** Reviewed destructive statements in post-baseline migrations: name -> why no data is lost. */
const ALLOWED_DESTRUCTIVE: Record<string, string> = {};

const files = fs
  .readdirSync(path.join(SRC, 'migrations'))
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
  .sort();
const names = files.map((name) => name.replace(/\.ts$/, ''));

/** Early releases used other name shapes; the set is closed. */
const LAST_LEGACY_NAME = '2030000000008-addons-table';
assert.deepEqual(
  names.filter((name) => name > LAST_LEGACY_NAME && !/^\d{13}_[a-z0-9_]+$/.test(name)),
  [],
  'migration names are <13 digits>_<snake_case>',
);
assert.equal(names.filter((name) => name <= LAST_LEGACY_NAME).length, 89, 'no new file may sort into the old range');
const byPrefix = new Map<string, number>();
for (const name of names) byPrefix.set(name.slice(0, 13), (byPrefix.get(name.slice(0, 13)) ?? 0) + 1);
assert.deepEqual(
  [...byPrefix].filter(([, count]) => count > 1).map(([prefix]) => prefix),
  DUPLICATE_PREFIXES,
  'a new migration must take its own number',
);

const released = fs
  .readFileSync(path.join(__dirname, '../fixtures/released-migrations.txt'), 'utf8')
  .split(/\r?\n/)
  .filter(Boolean);
const runner = fs.readFileSync(path.join(SRC, 'migration-runner.ts'), 'utf8');
const reconcileAt = runner.indexOf('async function reconcileRenamedMigrations');
const reconcile = runner.slice(reconcileAt, runner.indexOf('\n}\n', reconcileAt));
assert.ok(reconcileAt > 0 && reconcile.includes('kysely_migration'), 'reconcile step is found');

assert.deepEqual(
  released.filter((name) => !names.includes(name) && !reconcile.includes(`'${name}'`)),
  [],
  'released migrations are never renamed or removed without a reconcile entry',
);
assert.deepEqual(
  names.filter((name) => !released.includes(name)),
  [],
  'append new migrations to test/fixtures/released-migrations.txt',
);

const added = names.filter((name) => name > BASELINE_TAIL);
assert.ok(names.includes(BASELINE_TAIL));
assert.deepEqual(
  released.filter((name) => name > BASELINE_TAIL).sort(),
  added,
  'new migrations sort after the baseline tail',
);
const destructive = added
  .filter((name) => !ALLOWED_DESTRUCTIVE[name])
  .flatMap((name) =>
    findDestructiveStatements(fs.readFileSync(path.join(SRC, 'migrations', `${name}.ts`), 'utf8')).map(
      (hit) => `${name}: ${hit}`,
    ),
  );
assert.deepEqual(destructive, [], 'up() must not destroy data');

// The detector itself.
const up = (body: string) => `export async function up(db: any) { ${body} }`;
assert.equal(findDestructiveStatements(up('await sql`DROP TABLE sales`.execute(db);')).length, 1);
assert.equal(findDestructiveStatements(up('await sql`ALTER TABLE a DROP COLUMN b`.execute(db);')).length, 1);
assert.equal(findDestructiveStatements(up('await sql`truncate ledger`.execute(db);')).length, 1);
assert.equal(findDestructiveStatements(up('await sql`DELETE FROM sales`.execute(db);')).length, 1);
assert.equal(findDestructiveStatements(up('await sql`DELETE FROM a; SELECT 1 WHERE true`.execute(db);')).length, 1);
assert.equal(findDestructiveStatements(up("await db.schema.dropTable('sales').execute();")).length, 1);
assert.equal(findDestructiveStatements(up("await db.deleteFrom('sales').execute();")).length, 1);
assert.deepEqual(findDestructiveStatements(up("await db.deleteFrom('a').where('id', '=', 1).execute();")), []);
assert.deepEqual(findDestructiveStatements(up('await sql`DELETE FROM a WHERE id = ${1}`.execute(db);')), []);
assert.deepEqual(findDestructiveStatements(up('// DROP TABLE sales')), []);
assert.deepEqual(
  findDestructiveStatements('export const migration = { async down(db: any) { await sql`DROP TABLE a`; } };'),
  [],
);

console.log(`desktop-migration-upgrade-guard.spec: ok (${names.length} migrations, ${added.length} after baseline)`);
