/*
New file: backend/test/critical/shift-row-lock-concurrent-close.spec.ts
Pins INV-DRAWER-DOCUMENT-CASH-LINK rule 5 for three writers that read the
caller's open shift and then write cash on it: delivery-rep settlements
(single, partial, all), cash services and cashier cash customer receipts.

THE GAP: the shift was read without a row lock, so a shift close running in
parallel could commit between the read and the cash write, and the cash
landed on a shift whose expected_cash was already frozen.

WHAT IS SIMULATED vs REAL:
- Default run (PGlite, one connection, full migrations, REAL services):
  (a) the executed SQL is captured and the cashier_shifts FOR UPDATE read
  must sit in the same transaction before the first cash write; (b) the
  concurrent close is SIMULATED by closing the shift on the same session
  right after the unlocked candidate read, so the locked re-read finds it
  closed; (c) the normal open-shift path succeeds. Single connection means
  no true parallelism and no real lock wait is shown.
- SHIFT_LOCK_PG_URL=postgres://user@host:port/postgres (optional, not set in
  CI): the same cases on a real PostgreSQL, where the close is a second
  connection that holds the shift row lock while the service waits on it and
  then commits. That is real two-connection concurrency. The spec creates and
  drops its own database.
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import { Kysely, Migrator, PostgresDialect, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import { AuditService } from '../../src/core/audit/audit.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { DeliveryRepsService } from '../../src/modules/delivery-reps/delivery-reps.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchasesQueryService } from '../../src/modules/purchases/services/purchases-query.service';
import { PurchasesWriteService } from '../../src/modules/purchases/services/purchases-write.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { ServicesService } from '../../src/modules/services/services.service';
import { freshPGlite } from '../helpers/pglite-clone';

const PG_URL = process.env.SHIFT_LOCK_PG_URL || '';

interface Harness {
  db: Kysely<any>;
  /** Every statement the application connection executed, in order. */
  log: string[];
  /** Runs once, right after the next unlocked own-shift candidate read. */
  arm(hook: () => Promise<void>): void;
  /** PGlite only: close a shift on the application's own session. */
  closeSameSession?: (shiftId: number) => Promise<void>;
  /** Real PostgreSQL only: a close on a second connection that holds the row lock. */
  holdClose?: (shiftId: number) => Promise<() => Promise<void>>;
  destroy(): Promise<void>;
}

const isCandidateRead = (text: string) =>
  /from\s+"?cashier_shifts"?/i.test(text) && /opened_by/i.test(text) && !/for update/i.test(text);

function instrument(client: any, log: string[], state: { hook: (() => Promise<void>) | null }): void {
  const original = client.query.bind(client);
  client.query = async (text: string, params?: unknown[], options?: unknown) => {
    log.push(text);
    const result = await original(text, params, options);
    if (state.hook && isCandidateRead(text)) {
      const hook = state.hook;
      state.hook = null;
      await hook();
    }
    return result;
  };
}

async function migrate(db: Kysely<any>): Promise<void> {
  const provider = new FileMigrationProvider(path.resolve(__dirname, '../../src/database/migrations'));
  const { error } = await new Migrator({ db, provider }).migrateToLatest();
  if (error) throw error;
}

async function pgliteHarness(): Promise<Harness> {
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg: any = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
  // Multi-statement raw SQL migrations go through exec() (same as migrations-from-scratch).
  const origQuery = pg.query.bind(pg);
  pg.query = async (query: string, params?: unknown[], options?: unknown) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  await migrate(db);
  const log: string[] = [];
  const state: { hook: (() => Promise<void>) | null } = { hook: null };
  instrument(pg, log, state);
  return {
    db,
    log,
    arm: (hook) => void (state.hook = hook),
    // Raw client on purpose: the hook runs while Kysely holds its only connection.
    closeSameSession: async (shiftId) => {
      await origQuery(`update cashier_shifts set status = 'closed' where id = $1`, [shiftId]);
    },
    destroy: () => db.destroy(),
  };
}

async function postgresHarness(url: string): Promise<Harness> {
  const { Pool } = require('pg');
  const name = `shift_lock_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  await admin.query(`create database ${name}`);
  const target = new URL(url);
  target.pathname = `/${name}`;
  const pool = new Pool({ connectionString: target.toString(), max: 5 });
  const side = new Pool({ connectionString: target.toString(), max: 2 });
  const log: string[] = [];
  const state: { hook: (() => Promise<void>) | null } = { hook: null };
  const migrationDb = new Kysely<any>({ dialect: new PostgresDialect({ pool: side }) });
  await migrate(migrationDb);
  pool.on('connect', (client: any) => instrument(client, log, state));
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) });
  return {
    db,
    log,
    arm: (hook) => void (state.hook = hook),
    holdClose: async (shiftId) => {
      const client = await side.connect();
      await client.query('begin');
      await client.query('select id from cashier_shifts where id = $1 for update', [shiftId]);
      await client.query(`update cashier_shifts set status = 'closed', closed_at = now() where id = $1`, [shiftId]);
      return async () => {
        // Commit only once the service is really blocked on our row lock.
        for (let attempt = 0; ; attempt += 1) {
          const waiting = await side.query(
            `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
            [name],
          );
          if (waiting.rows.length) break;
          assert.ok(attempt < 500, 'the service never blocked on the shift row lock');
          await new Promise((done) => setTimeout(done, 20));
        }
        await client.query('commit');
        client.release();
      };
    },
    destroy: async () => {
      await db.destroy();
      await migrationDb.destroy();
      await admin.query(`drop database ${name} with (force)`);
      await admin.end();
    },
  };
}

interface Fixture {
  auth: AuthContext;
  shiftId: number;
  repId: number;
  customerId: number;
  saleId: () => Promise<number>;
  services: ServicesService;
  purchases: PurchasesWriteService;
  reps: DeliveryRepsService;
}

let seq = 0;

async function insertId(db: Kysely<any>, table: string, values: Record<string, unknown>): Promise<number> {
  const row = await db.insertInto(table).values(values).returning('id').executeTakeFirstOrThrow();
  return Number((row as { id: number | string }).id);
}

/** One fresh tenant per case: cashier with an open shift, a rep and a customer in debt. */
async function fixture(h: Harness): Promise<Fixture> {
  seq += 1;
  const db = h.db;
  const tenantId = `t${seq}`;
  const accountId = `a${seq}`;
  const scope = { tenant_id: tenantId, account_id: accountId };
  await db
    .insertInto('tenants')
    .values({
      id: tenantId,
      business_name: tenantId,
      slug: tenantId,
      owner_name: 'o',
      owner_phone: '010',
      trial_starts_at: new Date(),
      trial_ends_at: new Date(Date.now() + 864e5),
    })
    .execute();
  const userId = await insertId(db, 'users', {
    ...scope,
    username: `cashier${seq}`,
    password_hash: '',
    password_salt: '',
    role: 'cashier',
    is_active: true,
  });
  await db.insertInto('settings').values({ tenant_id: tenantId, key: 'currency', value: 'EGP' }).execute();
  const foundation = new AccountingTenantFoundationService();
  await foundation.ensureForScope(db as never, { tenantId, accountId } as never);
  const shiftId = await insertId(db, 'cashier_shifts', {
    ...scope,
    doc_no: `SHIFT-${seq}`,
    opened_by: userId,
    status: 'open',
    opening_cash: 0,
    expected_cash: 0,
  });
  const repId = await insertId(db, 'delivery_representatives', { ...scope, name: 'Rep', is_active: true });
  const customerId = await insertId(db, 'customers', { ...scope, name: 'Customer', balance: 500 });
  const auth = {
    tenantId,
    accountId,
    userId,
    username: `cashier${seq}`,
    role: 'cashier',
    permissions: ['purchases'],
    sessionId: 'spec',
  } as unknown as AuthContext;
  const posting = new AccountingPostingService(foundation);
  const audit = new AuditService(db as never);
  const tx = new TransactionHelper();
  const idempotency = new IdempotencyService(db as never);
  return {
    auth,
    shiftId,
    repId,
    customerId,
    // A rep-prepaid delivery: its settlement is a treasury row only.
    saleId: () =>
      insertId(db, 'sales', {
        ...scope,
        doc_no: `S-${seq}-${Math.random()}`,
        total: 100,
        paid_amount: 100,
        subtotal: 100,
        delivery_fee: 0,
        delivery_fee_mode: 'store_fleet',
        delivery_rep_id: repId,
        collection_status: 'prepaid_by_rep',
        order_type: 'delivery',
        payment_type: 'cash',
        payment_channel: 'cash',
        status: 'posted',
        created_by: userId,
      }),
    services: new ServicesService(db as never, tx, audit, idempotency, posting),
    purchases: new PurchasesWriteService(
      db as never,
      tx,
      audit,
      new PurchasesFinanceService(),
      new PurchasesQueryService(db as never),
      posting,
      idempotency,
    ),
    reps: new DeliveryRepsService(db as never, audit, posting, new SalesFinanceService(db as never)),
  };
}

interface Scenario {
  name: string;
  run(f: Fixture, prepared: number): Promise<unknown>;
  prepare?(f: Fixture): Promise<number>;
  /** Tables that must stay empty for the tenant when the close wins. */
  cashTables: string[];
}

const scenarios: Scenario[] = [
  {
    name: 'settle single order',
    prepare: (f) => f.saleId(),
    run: (f, saleId) => f.reps.settleOrder(saleId, f.auth),
    cashTables: ['treasury_transactions'],
  },
  {
    name: 'settle all orders',
    prepare: (f) => f.saleId(),
    run: (f) => f.reps.settleAllOrders(f.repId, 100, f.auth),
    cashTables: ['treasury_transactions'],
  },
  {
    name: 'cash service',
    run: (f) =>
      f.services.createService(
        {
          service: { name: 'svc', amount: 50, notes: '', date: new Date().toISOString(), paymentChannel: 'cash' },
        } as never,
        f.auth,
      ),
    cashTables: ['services', 'treasury_transactions'],
  },
  {
    name: 'cash customer receipt',
    run: (f) =>
      f.purchases.createCustomerPayment(
        { customerId: f.customerId, amount: 50, paymentChannel: 'cash' } as never,
        f.auth,
      ),
    cashTables: ['customer_payments', 'treasury_transactions'],
  },
  {
    name: 'manager cash customer receipt',
    run: (f) =>
      f.purchases.createCustomerPayment(
        { customerId: f.customerId, amount: 50, paymentChannel: 'cash' } as never,
        { ...f.auth, role: 'admin' } as AuthContext,
      ),
    cashTables: ['customer_payments', 'treasury_transactions'],
  },
];

/**
 * Editing or deleting a cash service judges the shift that holds it under the
 * same row lock. The guard is one locking read, so there is no gap to simulate
 * on a single connection: only the lock and its position are asserted here.
 */
async function assertServiceEditsLockShift(h: Harness): Promise<void> {
  const service = (amount: number) =>
    ({
      service: { name: 'svc', amount, notes: '', date: new Date().toISOString(), paymentChannel: 'cash' },
    }) as never;
  const f = await fixture(h);
  const admin = { ...f.auth, role: 'admin' } as AuthContext;
  await f.services.createService(service(50), f.auth);
  const row = await h.db
    .selectFrom('services')
    .select('id')
    .where('tenant_id', '=', f.auth.tenantId as string)
    .executeTakeFirstOrThrow();
  h.log.length = 0;
  await f.services.updateService(Number(row.id), service(70), admin);
  assertLockedBeforeCash(h.log, ['treasury_transactions'], 'update cash service');
  h.log.length = 0;
  await f.services.deleteService(Number(row.id), admin);
  assertLockedBeforeCash(h.log, ['treasury_transactions'], 'delete cash service');
  console.log('  update/delete cash service: shift locked before cash passed');
}

async function count(db: Kysely<any>, table: string, tenantId: string): Promise<number> {
  const rows = await sql<{ n: string }>`select count(*)::text as n from ${sql.table(table)}
    where tenant_id = ${tenantId}`.execute(db);
  return Number(rows.rows[0].n);
}

/** FOR UPDATE on cashier_shifts and the first cash write share one transaction, lock first. */
function assertLockedBeforeCash(log: string[], cashTables: string[], name: string): void {
  const isCashWrite = (text: string) =>
    cashTables.some((table) => new RegExp(`insert\\s+into\\s+"?${table}"?\\b`, 'i').test(text));
  const write = log.findIndex(isCashWrite);
  assert.ok(write >= 0, `${name}: expected a cash write`);
  const begin = log
    .slice(0, write)
    .reduce((last, text, i) => (/^\s*(begin|start transaction)/i.test(text) ? i : last), -1);
  assert.ok(begin >= 0, `${name}: the cash write must be inside a transaction`);
  const inTrx = log.slice(begin, write);
  assert.ok(!inTrx.some((text) => /^\s*(commit|rollback)/i.test(text)), `${name}: transaction ended before the write`);
  assert.ok(
    inTrx.some((text) => /cashier_shifts/i.test(text) && /for update/i.test(text)),
    `${name}: cashier_shifts must be locked FOR UPDATE before the first cash write`,
  );
}

async function assertRefusedCleanly(h: Harness, f: Fixture, s: Scenario, call: Promise<unknown>): Promise<void> {
  await assert.rejects(
    call,
    (err: any) => err?.code === 'SHIFT_CLOSED_CONCURRENTLY' && err?.statusCode === 409,
    `${s.name}: a close that wins the race must yield 409`,
  );
  for (const table of s.cashTables) {
    assert.equal(await count(h.db, table, f.auth.tenantId as string), 0, `${s.name}: no ${table} row may be written`);
  }
}

async function main(): Promise<void> {
  const h = PG_URL ? await postgresHarness(PG_URL) : await pgliteHarness();
  const failures: string[] = [];
  try {
    for (const s of scenarios) {
      try {
        // (a) + (c): normal open-shift path succeeds, lock precedes the cash write.
        const ok = await fixture(h);
        const okInput = s.prepare ? await s.prepare(ok) : 0;
        h.log.length = 0;
        await s.run(ok, okInput);
        assertLockedBeforeCash(h.log, s.cashTables, s.name);
        assert.equal(await count(h.db, 'treasury_transactions', ok.auth.tenantId as string), 1, `${s.name}: cash row`);

        // (b) the close commits between the candidate read and the lock.
        const f = await fixture(h);
        const input = s.prepare ? await s.prepare(f) : 0;
        if (h.holdClose) {
          const commitClose = await h.holdClose(f.shiftId);
          const call = s.run(f, input);
          call.catch(() => undefined);
          await commitClose();
          await assertRefusedCleanly(h, f, s, call);
        } else {
          let fired = false;
          h.arm(async () => {
            fired = true;
            await h.closeSameSession!(f.shiftId);
          });
          await assertRefusedCleanly(h, f, s, s.run(f, input));
          assert.ok(fired, `${s.name}: the simulated close did not run`);
        }
        console.log(`  ${s.name}: locked before cash, concurrent close refused passed`);
      } catch (error) {
        failures.push(`${s.name}: ${(error as Error).message}`);
      }
    }
    try {
      await assertServiceEditsLockShift(h);
    } catch (error) {
      failures.push(`service edits: ${(error as Error).message}`);
    }
  } finally {
    await h.destroy();
  }
  assert.deepEqual(failures, []);
  console.log(
    `shift row lock concurrent close tests passed (${PG_URL ? 'real PostgreSQL' : 'PGlite, simulated close'})`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
