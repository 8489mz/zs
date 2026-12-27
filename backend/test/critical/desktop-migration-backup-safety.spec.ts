/*
 * Desktop upgrade safety: the pre-migration dump is complete or absent,
 * is rotated without losing the dump taken before a failing upgrade, is
 * taken before anything changes, and an app older than its database
 * stops with a readable message.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { markUpgradeSucceeded, writePreMigrationDump } from '../../src/database/pre-migration-backup';
import {
  DesktopUpgradeError,
  findNewerMigrations,
  upgradeFailedError,
} from '../../src/database/desktop-upgrade-errors';
import { assertSchemaNotNewer, needsPreMigrationBackup } from '../../src/database/migration-runner';

const dumps = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.dump'))
    .sort();
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const ok = (content: string) => async (file: string) => fs.writeFileSync(file, content);

async function testDumpFiles(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-premig-'));
  try {
    // A failed dump leaves nothing that looks like a backup.
    await assert.rejects(
      writePreMigrationDump(
        dir,
        async (file) => {
          assert.ok(file.endsWith('.partial'), 'pg_dump writes to a temporary name');
          fs.writeFileSync(file, 'half');
          throw new Error('pg_dump interrupted');
        },
        at(0),
      ),
      /interrupted/,
    );
    assert.deepEqual(fs.readdirSync(dir), []);
    await assert.rejects(writePreMigrationDump(dir, ok(''), at(0)), /empty/);
    assert.deepEqual(dumps(dir), []);

    // Leftovers of a killed run are removed; a user's own file is not.
    fs.writeFileSync(path.join(dir, 'pre-migration-old.dump.partial'), 'x');
    fs.writeFileSync(path.join(dir, 'my-notes.txt'), 'x');
    const first = await writePreMigrationDump(dir, ok('first'), at(1));
    assert.ok(!fs.existsSync(path.join(dir, 'pre-migration-old.dump.partial')));
    assert.ok(fs.existsSync(path.join(dir, 'my-notes.txt')));

    // A failing upgrade retried many times keeps the dump from before it.
    for (let minute = 2; minute <= 12; minute += 1) await writePreMigrationDump(dir, ok('later'), at(minute));
    assert.equal(dumps(dir).length, 6, 'five newest plus the protected one');
    assert.ok(fs.existsSync(first));

    // After a successful upgrade the protection ends and only five stay.
    markUpgradeSucceeded(dir);
    await writePreMigrationDump(dir, ok('next'), at(20));
    assert.equal(dumps(dir).length, 5);
    assert.ok(!fs.existsSync(first));

    // A failure never removes existing dumps.
    const before = dumps(dir);
    await assert.rejects(writePreMigrationDump(dir, async () => Promise.reject(new Error('no space')), at(30)));
    assert.deepEqual(dumps(dir), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testDatabaseChecks(): Promise<void> {
  assert.deepEqual(findNewerMigrations(['a_1', 'b_2', 'c_3'], ['a_1', 'b_2']), ['c_3']);
  assert.deepEqual(findNewerMigrations(['a_0_renamed', 'a_1'], ['a_1', 'b_2']), []);

  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const known = ['2040000000001_a', '2040000000002_b'];
  try {
    await assertSchemaNotNewer(db, known); // fresh database
    assert.equal(await needsPreMigrationBackup(db, known), true);
    await sql`CREATE TABLE kysely_migration (name text primary key, timestamp text)`.execute(db);
    await sql`INSERT INTO kysely_migration VALUES (${known[0]}, 'x'), (${known[1]}, 'x')`.execute(db);
    await assertSchemaNotNewer(db, known);
    assert.equal(await needsPreMigrationBackup(db, known), false);

    // A renamed history row means the reconcile step will write: dump first.
    await sql`INSERT INTO kysely_migration VALUES ('2040000000001_old_name', 'x')`.execute(db);
    assert.equal(await needsPreMigrationBackup(db, known), true);

    await sql`INSERT INTO kysely_migration VALUES ('2040000000009_future', 'x')`.execute(db);
    await assert.rejects(assertSchemaNotNewer(db, known), (error: unknown) => {
      assert.ok(error instanceof DesktopUpgradeError);
      assert.match(error.userMessage, /أقدم من قاعدة البيانات/);
      return true;
    });
    const rows = await sql<{ n: number }>`select count(*)::int as n from kysely_migration`.execute(db);
    assert.equal(rows.rows[0]?.n, 4, 'the check only reads');
  } finally {
    await db.destroy();
  }
}

function testMessagesAndOrder(): void {
  const failed = upgradeFailedError(new Error('boom'), 'C:\\shop\\backups\\pre-migration-x.dump');
  assert.match(failed.userMessage, /pre-migration-x\.dump/);
  assert.match(failed.userMessage, /backend\.log/);
  assert.match(upgradeFailedError(new Error('boom'), null).userMessage, /backend\.log/);

  const runner = fs.readFileSync(path.join(__dirname, '../../src/database/migration-runner.ts'), 'utf8');
  const body = runner.slice(runner.indexOf('export async function runMigrationCommand'));
  const notNewer = body.indexOf('assertSchemaNotNewer(');
  const backup = body.indexOf('runPreMigrationBackupIfNeeded(');
  const reconcile = body.indexOf('reconcileRenamedMigrations(');
  assert.ok(notNewer > 0 && notNewer < backup && backup < reconcile, 'check, then dump, then change');

  const main = fs.readFileSync(path.join(__dirname, '../../src/main.ts'), 'utf8');
  assert.ok(
    main.indexOf('refuseNewerDesktopDatabase()') > 0 &&
      main.indexOf('refuseNewerDesktopDatabase()') < main.indexOf('NestFactory.create'),
    'the newer-database check runs before any module can write',
  );
  const electron = fs.readFileSync(path.join(__dirname, '../../../frontend/electron/main.cjs'), 'utf8');
  assert.ok(electron.includes('zs-startup-failure'), 'the shell shows the backend message');
}

async function main(): Promise<void> {
  await testDumpFiles();
  await testDatabaseChecks();
  testMessagesAndOrder();
  console.log('desktop-migration-backup-safety.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
