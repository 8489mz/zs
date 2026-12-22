/*
 * Prompt 3 [F8, F10, F11]: deploy data-loss prevention, read-only
 * migration:list, fail-closed migration provider, 0371 lock review.
 * Drives the real provider + the real 0374 migration on PGlite and
 * pins the oracle deploy script's maintenance/preserved-snapshot
 * contract. Removing any fix turns this spec red.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import { migration as migration0374 } from '../../src/database/migrations/2040000000374_prompt3_plan_before_profile_defaults';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function testDeployScript(): void {
  const remote = read('scripts/deploy/oracle-remote.sh');
  execFileSync('bash', ['-n', path.join(ROOT, 'scripts/deploy/oracle-remote.sh')]);

  const maintenanceAt = remote.indexOf('3b-maintenance-window');
  const backupAt = remote.indexOf('zsystems-backup.sh" hourly');
  const migrateAt = remote.indexOf('npm run migration:run');
  const swapAt = remote.indexOf('swap_in "$TARGET_DIR/backend/dist"');
  assert.ok(maintenanceAt > -1, 'maintenance window stage exists');
  assert.ok(
    maintenanceAt < backupAt && backupAt < migrateAt && migrateAt < swapAt,
    'order: maintenance write-block -> encrypted backup -> migrate -> swap',
  );
  assert.ok(/pm2 stop "\$BACKEND_PM2_NAME"/.test(remote), 'app stopped during maintenance');
  assert.ok(/trap deploy_exit_trap EXIT/.test(remote), 'failure exit trap restores previous build');
  assert.ok(!/DROP DATABASE[^\n]*zsystems_db/.test(remote), 'live database is never dropped by a deploy restore');
  assert.ok(
    /ALTER DATABASE zsystems_db RENAME TO \$preserved_db/.test(remote),
    'live database preserved by rename before restore',
  );
  assert.ok(/never auto-deleted/.test(remote), 'preserved snapshot is kept for manual verification');
  assert.ok(/DEPLOY_HEALTH_OK=1/.test(remote), 'healthy deploy ends maintenance (no rollback on nginx failure)');
}

async function testProviderFailClosed(): Promise<void> {
  await assert.rejects(
    () => new FileMigrationProvider('').getMigrations(),
    /Migrations path is missing/,
    'empty path throws instead of silent {}',
  );
  await assert.rejects(
    () => new FileMigrationProvider('/nonexistent/zs-migrations').getMigrations(),
    /does not exist/,
    'missing path throws',
  );
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-mig-empty-'));
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-mig-bad-'));
  const goodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-mig-good-'));
  try {
    await assert.rejects(
      () => new FileMigrationProvider(emptyDir).getMigrations(),
      /no migration files/,
      'empty migrations dir throws',
    );
    fs.writeFileSync(path.join(badDir, '2040000000001_bad.ts'), 'export const notAMigration = 1;\n');
    await assert.rejects(
      () => new FileMigrationProvider(badDir).getMigrations(),
      /does not export a valid migration/,
      'runtime-invalid migration file throws',
    );
    fs.writeFileSync(
      path.join(goodDir, '2040000000001_good.ts'),
      'export async function up() {}\nexport async function down() {}\n',
    );
    const loaded = await new FileMigrationProvider(goodDir).getMigrations();
    assert.deepEqual(Object.keys(loaded), ['2040000000001_good'], 'valid migration loads');
  } finally {
    for (const dir of [emptyDir, badDir, goodDir]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testListReadOnlyAnd0371(): void {
  const runner = read('backend/src/database/migration-runner.ts');
  assert.ok(
    /if \(command !== 'list'\) \{\s*await reconcileRenamedMigrations\(db\);/.test(runner),
    'migration:list never runs the mutating reconcile step',
  );
  // 0371 is production-published: byte-identical, never edited.
  const file0371 = fs.readFileSync(
    path.join(ROOT, 'backend/src/database/migrations/2040000000371_core_pack6_sequences_immutability_scale.ts'),
  );
  assert.equal(
    createHash('sha256').update(file0371).digest('hex'),
    '6c1d8909a84973435b83ad51e77aff000082469981c3efb30f4069fbe0817381',
    'migration 0371 unchanged (published; long-lock review recorded, no edit)',
  );
  // Future migrations (>0373): no non-concurrent index builds or
  // column-type rewrites on live tables (the 0371 long-lock class).
  const migrationsDir = path.join(ROOT, 'backend/src/database/migrations');
  for (const name of fs.readdirSync(migrationsDir)) {
    const prefix = Number(name.slice(0, 13));
    if (!name.endsWith('.ts') || prefix <= 2040000000373) continue;
    const text = fs.readFileSync(path.join(migrationsDir, name), 'utf8');
    for (const match of text.matchAll(/CREATE (UNIQUE )?INDEX( CONCURRENTLY)?/gi)) {
      assert.ok(match[2], `${name}: CREATE INDEX must be CONCURRENTLY`);
    }
    assert.ok(!/ALTER COLUMN[^\n]*TYPE/i.test(text), `${name}: no column-type rewrite on live data`);
  }
}

async function testGrandfather0374(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await sql`
      CREATE TABLE tenants (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, activity_type TEXT,
        extra_features JSONB NOT NULL DEFAULT '[]'::jsonb
      )`.execute(db);
    await sql`
      INSERT INTO tenants (id, status, activity_type, extra_features) VALUES
        ('rest-1', 'active', 'restaurant', '[]'::jsonb),
        ('rest-hide', 'active', 'restaurant', '["-deliveryReps"]'::jsonb),
        ('gone-1', 'suspended', 'restaurant', '[]'::jsonb)
    `.execute(db);
    await migration0374.up(db);
    const rows = await sql<{ tenant_id: string; feature_code: string; granted: boolean }>`
      SELECT tenant_id, feature_code, granted FROM tenant_feature_overrides ORDER BY tenant_id, feature_code
    `.execute(db);
    const byTenant = new Map<string, string[]>();
    for (const row of rows.rows) {
      assert.equal(row.granted, true);
      byTenant.set(row.tenant_id, [...(byTenant.get(row.tenant_id) || []), row.feature_code]);
    }
    assert.deepEqual(byTenant.get('rest-1'), ['deliveryReps', 'restaurant'], 'existing tenant keeps profile screens');
    assert.deepEqual(byTenant.get('rest-hide'), ['restaurant'], 'explicit -code exclusion respected');
    assert.equal(byTenant.has('gone-1'), false, 'suspended tenant gets no grandfather grants');
    // Idempotent re-run.
    await migration0374.up(db);
    const again = await sql<{ n: number }>`SELECT count(*)::int AS n FROM tenant_feature_overrides`.execute(db);
    assert.equal(again.rows[0].n, rows.rows.length, '0374 re-run adds nothing');
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  testDeployScript();
  await testProviderFailClosed();
  testListReadOnlyAnd0371();
  await testGrandfather0374();
  console.log('prompt3-deploy-migration-safety.spec: ok');
}

void main();
