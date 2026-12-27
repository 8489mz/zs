/*
 * Real upgrade: an install left on an older schema, holding money and
 * stock rows, migrates to latest and keeps every row and total.
 */
import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import { Kysely, Migrator, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import { freshPGlite } from '../helpers/pglite-clone';
import { seedRow } from '../helpers/pglite-seed-row';

const START = '2040000000300_maintenance_ticket_status_check_validate';

/** table -> [rows to insert, money/quantity columns whose sums must survive] */
const SEEDS: Record<string, { rows: Record<string, unknown>[]; sums: string[] }> = {
  sales: {
    rows: [
      { total: 150.25, subtotal: 150.25, paid_amount: 150.25, doc_no: 'S-1', status: 'posted' },
      { total: 49.75, subtotal: 49.75, paid_amount: 0, doc_no: 'S-2', status: 'posted' },
    ],
    sums: ['total', 'paid_amount'],
  },
  journal_entries: { rows: [{ entry_no: 'J-1' }], sums: [] },
  journal_entry_lines: {
    rows: [
      { journal_entry_id: 1, debit: 200, credit: 0 },
      { journal_entry_id: 1, debit: 0, credit: 200 },
    ],
    sums: ['debit', 'credit'],
  },
  treasury_transactions: { rows: [{ amount: 150.25 }, { amount: -20 }], sums: ['amount'] },
  customer_ledger: { rows: [{ amount: 49.75 }], sums: ['amount'] },
  supplier_ledger: { rows: [{ amount: 310.5 }], sums: ['amount'] },
  products: { rows: [{ name: 'Upgrade item', stock_qty: 12.5, cost_price: 8 }], sums: ['stock_qty', 'cost_price'] },
  stock_movements: { rows: [{ product_id: 1, qty: 12.5 }], sums: ['qty'] },
};

async function main(): Promise<void> {
  process.env.APP_MODE = 'SELF_CONTAINED';
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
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
    const provider = new FileMigrationProvider(path.resolve(__dirname, '../../src/database/migrations'));
    const migrator = new Migrator({ db, provider, allowUnorderedMigrations: true });
    const old = await migrator.migrateTo(START);
    if (old.error) throw old.error;

    // Parent rows are not the subject here: skip foreign keys while seeding.
    await sql`SET session_replication_role = 'replica'`.execute(db);
    for (const [table, seed] of Object.entries(SEEDS)) {
      for (const row of seed.rows) await seedRow(db, table, row);
    }
    await sql`SET session_replication_role = 'origin'`.execute(db);

    const snapshot = async () => {
      const out: Record<string, unknown> = {};
      for (const [table, seed] of Object.entries(SEEDS)) {
        const sums = seed.sums.map((c) => sql`coalesce(sum(${sql.ref(c)}), 0)::float8 as ${sql.id(c)}`);
        const result = await sql<Record<string, number>>`
          select count(*)::int as rows${sums.length ? sql`, ${sql.join(sums)}` : sql``} from ${sql.table(table)}
        `.execute(db);
        out[table] = result.rows[0];
      }
      return out;
    };
    const before = await snapshot();
    for (const [table, seed] of Object.entries(SEEDS)) {
      assert.equal((before[table] as { rows: number }).rows, seed.rows.length, `${table} seeded`);
    }
    assert.equal((before.sales as { total: number }).total, 200);

    const latest = await migrator.migrateToLatest();
    if (latest.error) throw latest.error;
    assert.ok((latest.results ?? []).length > 50, 'the upgrade spans many versions');
    assert.deepEqual(await snapshot(), before, 'rows and totals survive the upgrade');
    console.log(`desktop-migration-upgrade-data.spec: ok (${latest.results?.length} migrations applied over data)`);
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
