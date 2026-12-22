/*
Prompt 2 [C1,C2,C27]: tenant guard value-equality. A tenant_id
predicate scopes only when it guarantees equality to the session
tenant; <>/IS NOT NULL/NOT IN/OR-branch/CASE/other-tenant equality,
raw UNION/subquery/INSERT-SELECT scope leaks all violate.
assertTenantOwnsIds compares sets, never row counts.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import type { Database } from '../../src/database/database.types';
import { findTenantGuardViolations } from '../../src/database/tenant-guard-kysely.plugin';
import { assertTenantOwnsIds } from '../../src/core/tenant/assert-tenant-owns-ids';

const compileDb = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: {
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }) as never,
      end: async () => undefined,
    } as never,
  }),
});
const tablesOf = (builder: { compile: () => { query: never } }) =>
  findTenantGuardViolations(builder.compile().query, 'tenant-a')
    .map((v) => v.table)
    .sort();
const rawTablesOf = (raw: ReturnType<typeof sql>) =>
  findTenantGuardViolations(raw.toOperationNode() as never, 'tenant-a')
    .map((v) => v.table)
    .sort();

async function main(): Promise<void> {
  const db = compileDb as any;
  // Structured value-equality.
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', '=', 'tenant-a')), []);
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', '=', 'tenant-b')), ['users']);
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', '<>', 'tenant-b')), ['users']);
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', 'is not', null)), ['users']);
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', 'not in', ['tenant-b'])), ['users']);
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', 'in', ['tenant-a'])), []);
  assert.deepEqual(tablesOf(db.selectFrom('users').selectAll().where('tenant_id', 'in', ['tenant-a', 'tenant-b'])), [
    'users',
  ]);
  assert.deepEqual(
    tablesOf(
      db
        .selectFrom('users')
        .selectAll()
        .where((eb: any) => eb.or([eb('tenant_id', '=', 'tenant-a'), eb('id', '=', 1)])),
    ),
    ['users'],
  );
  assert.deepEqual(
    tablesOf(
      db
        .selectFrom('users')
        .selectAll()
        .where((eb: any) => eb.or([eb('tenant_id', '=', 'tenant-a'), eb('tenant_id', '=', 'tenant-a')])),
    ),
    [],
  );
  // Insert rows must carry the session tenant.
  assert.deepEqual(tablesOf(db.insertInto('users').values({ tenant_id: 'tenant-a', username: 'x' })), []);
  assert.deepEqual(tablesOf(db.insertInto('users').values({ tenant_id: 'tenant-b', username: 'x' })), ['users']);
  assert.deepEqual(
    tablesOf(
      db.insertInto('users').values([
        { tenant_id: 'tenant-a', username: 'x' },
        { tenant_id: 'tenant-b', username: 'y' },
      ]),
    ),
    ['users'],
  );
  // Update setting tenant_id away violates.
  assert.deepEqual(
    tablesOf(db.updateTable('users').set({ tenant_id: 'tenant-b' }).where('tenant_id', '=', 'tenant-a')),
    ['users'],
  );

  // Raw SQL scopes.
  assert.deepEqual(rawTablesOf(sql`select * from users where tenant_id = ${'tenant-a'}`), []);
  assert.deepEqual(rawTablesOf(sql`select * from users where tenant_id = ${'tenant-b'}`), ['users']);
  assert.deepEqual(rawTablesOf(sql`select * from users where tenant_id <> ${'tenant-b'}`), ['users']);
  assert.deepEqual(rawTablesOf(sql`select * from users where tenant_id is not null`), ['users']);
  assert.deepEqual(
    rawTablesOf(sql`select id from users where tenant_id = ${'tenant-a'} union all select id from users`),
    ['users'],
  );
  assert.deepEqual(
    rawTablesOf(
      sql`select id from users where tenant_id = ${'tenant-a'} union all select id from users where tenant_id = ${'tenant-a'}`,
    ),
    [],
  );
  assert.deepEqual(
    rawTablesOf(
      sql`select * from users u where u.tenant_id = ${'tenant-a'} and exists (select 1 from branches b where b.id = u.default_branch_id)`,
    ),
    ['branches'],
  );
  assert.deepEqual(
    rawTablesOf(
      sql`insert into users (username, tenant_id) select username, tenant_id from users where tenant_id = ${'tenant-a'}`,
    ),
    [],
  );
  assert.deepEqual(rawTablesOf(sql`insert into users (username, tenant_id) select username, tenant_id from users`), [
    'users',
  ]);
  assert.deepEqual(rawTablesOf(sql`insert into users (username) values (${'x'})`), ['users']);
  assert.deepEqual(
    rawTablesOf(sql`select * from users where case when id > 0 then tenant_id = ${'tenant-a'} else true end`),
    ['users'],
  );

  // C27 set comparison on PGlite: duplicate rows cannot mask a
  // missing/foreign id.
  const pg = await freshPGlite();
  const live = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE customers (id bigint, tenant_id text);
      INSERT INTO customers VALUES (1, 'tenant-a'), (1, 'tenant-a'), (2, 'tenant-b');
    `);
    await assertTenantOwnsIds(live as any, 'tenant-a', [{ table: 'customers', ids: [1] }]);
    await assert.rejects(
      () => assertTenantOwnsIds(live as any, 'tenant-a', [{ table: 'customers', ids: [1, 2] }]),
      /TENANT_REF_NOT_FOUND|Referenced record not found/,
    );
    await assert.rejects(
      () => assertTenantOwnsIds(live as any, 'tenant-a', [{ table: 'customers', ids: [1, 99] }]),
      /TENANT_REF_NOT_FOUND|Referenced record not found/,
    );
  } finally {
    await live.destroy();
  }
  console.log('prompt2 tenant-guard value checks passed');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
