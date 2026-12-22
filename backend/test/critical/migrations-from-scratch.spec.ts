import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Kysely, Migrator, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import { freshPGlite } from '../helpers/pglite-clone';
import { MIGRATION_COUNT, MIGRATION_TAIL } from '../pins';

/*
 * G2: every migration, from scratch, on an empty PGlite clone.
 *
 * Applies ALL migrations (0001..0364 era, file names pinned in
 * test/pins.ts) through the real FileMigrationProvider + Migrator —
 * the same pattern as tenant-transfer-roundtrip-e2e.spec.ts — and
 * asserts the applied count and the tail migration name equal the
 * explicit literals in pins.ts. A migration that fails on an empty
 * database, a silently skipped file, or a new migration landed
 * without bumping the pins turns this spec red by name.
 */

async function main(): Promise<void> {
  const migrationsFolder = path.resolve(__dirname, '../../src/database/migrations');
  const filesOnDisk = fs
    .readdirSync(migrationsFolder)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .sort();
  assert.equal(
    filesOnDisk.length,
    MIGRATION_COUNT,
    `migration files on disk (${filesOnDisk.length}) != MIGRATION_COUNT pin (${MIGRATION_COUNT}) — bump test/pins.ts`,
  );
  assert.equal(
    filesOnDisk[filesOnDisk.length - 1].replace(/\.ts$/, ''),
    MIGRATION_TAIL,
    'last migration file on disk != MIGRATION_TAIL pin — bump test/pins.ts',
  );

  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
  // Allow multi-statement raw SQL migrations in PGlite (matches the
  // tenant-transfer boot: no-param queries go through exec()).
  const origQuery = pg.query.bind(pg);
  (pg as any).query = async (query: string, params?: any[], options?: any) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };

  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    const migrator = new Migrator({ db, provider: new FileMigrationProvider(migrationsFolder) });
    const { error, results } = await migrator.migrateToLatest();
    if (error) throw error;

    assert.ok(results, 'migrateToLatest must return results');
    const failed = results.filter((r) => r.status !== 'Success');
    assert.deepEqual(
      failed.map((r) => `${r.migrationName}:${r.status}`),
      [],
      'every migration must apply with status Success',
    );
    assert.equal(
      results.length,
      MIGRATION_COUNT,
      `applied migrations (${results.length}) != MIGRATION_COUNT pin (${MIGRATION_COUNT})`,
    );
    assert.equal(
      results[results.length - 1].migrationName,
      MIGRATION_TAIL,
      'tail applied migration != MIGRATION_TAIL pin',
    );

    const recorded = await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db);
    assert.equal(recorded.rows.length, MIGRATION_COUNT, 'kysely_migration row count != MIGRATION_COUNT pin');
    assert.equal(recorded.rows[recorded.rows.length - 1].name, MIGRATION_TAIL);
  } finally {
    await db.destroy();
  }

  // Wiring: this spec sits in both critical lists, identical order,
  // immediately before the tail spec.
  const specs = JSON.parse(fs.readFileSync(path.join(__dirname, '../../scripts/critical-specs.json'), 'utf8'))
    .specs as string[];
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
  const chain = String(pkg.scripts['test:critical:serial'])
    .split(' ')
    .filter((t: string) => t.endsWith('.spec.ts'));
  assert.deepEqual(chain, specs);
  const idx = specs.indexOf('test/critical/migrations-from-scratch.spec.ts');
  assert.ok(idx >= 0, 'migrations-from-scratch.spec.ts must be wired into critical-specs.json');
  assert.equal(specs[specs.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts');

  console.log(`migrations from scratch tests passed (${MIGRATION_COUNT} migrations, tail ${MIGRATION_TAIL})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
