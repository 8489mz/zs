import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TelegramAlertsService } from '../../src/core/alerts/telegram-alerts.service';
import type { AccountingIntegrityReport } from '../../src/modules/accounting/accounting-integrity';
import { AccountingIntegrityService } from '../../src/modules/accounting/services/accounting-integrity.service';
import { AccountingIntegritySchedulerService } from '../../src/modules/accounting/services/accounting-integrity-scheduler.service';

interface RecordedAlert {
  title: string;
  message: string;
  severity: string;
  metadata?: Record<string, unknown>;
}

async function setupSchedulerDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (
      id text PRIMARY KEY,
      slug text NOT NULL DEFAULT '',
      business_name text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT 'active'
    );
    CREATE TABLE settings (
      tenant_id text NOT NULL DEFAULT 'default',
      account_id text NOT NULL DEFAULT 'default',
      key text NOT NULL,
      value text NOT NULL,
      CONSTRAINT settings_tenant_key_uidx UNIQUE (tenant_id, key)
    );
  `);
  return { pg, db };
}

async function countHeldAdvisoryLocks(db: Kysely<Database>): Promise<number> {
  const res = await sql<{ n: string }>`
    SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted = true
  `.execute(db);
  return Number(res.rows[0]?.n || 0);
}

async function readLastRunDate(db: Kysely<Database>): Promise<string | null> {
  const row = await db
    .selectFrom('settings')
    .select(['value'])
    .where('tenant_id', '=', AccountingIntegritySchedulerService.SYSTEM_TENANT_ID)
    .where('key', '=', AccountingIntegritySchedulerService.LAST_RUN_SETTING_KEY)
    .executeTakeFirst();
  return row?.value ?? null;
}

async function testHealthyRunSilentAndDailyIdempotent(): Promise<void> {
  const { db } = await setupSchedulerDb();
  try {
    await sql`
      INSERT INTO tenants (id, slug, business_name, status) VALUES
        ('t_active', 'active-co', 'Active Co', 'active'),
        ('t_trial', 'trial-co', 'Trial Co', 'trial'),
        ('t_suspended', 'susp-co', 'Suspended Co', 'suspended'),
        ('t_expired', 'exp-co', 'Expired Co', 'expired')
    `.execute(db);

    const scanned: string[] = [];
    const alerts: RecordedAlert[] = [];

    const integrityStub = {
      runForTenant: async (tenantId: string): Promise<AccountingIntegrityReport> => {
        scanned.push(tenantId);
        return {
          tenantId,
          passed: true,
          checks: [{ code: 'POSTED_JOURNAL_BALANCE', count: 0, samples: [] }],
        };
      },
    } as unknown as AccountingIntegrityService;

    const telegramStub = {
      sendIncidentAlert: async (
        title: string,
        message: string,
        severity = 'warning',
        metadata?: Record<string, unknown>,
      ) => {
        alerts.push({ title, message, severity, metadata });
      },
    } as unknown as TelegramAlertsService;

    const scheduler = new AccountingIntegritySchedulerService(db, integrityStub, telegramStub);

    // Before 02:00 UTC => skipped without scanning or writing settings
    const early = await scheduler.tick({ now: new Date('2026-12-10T01:55:00Z') });
    assert.equal(early.status, 'skipped_before_hour', 'must not run before target UTC hour');
    assert.equal(scanned.length, 0);
    assert.equal(alerts.length, 0);
    assert.equal(await readLastRunDate(db), null);

    // After 02:00 UTC => scans only active + trial tenants, silent on Telegram, records UTC date
    const first = await scheduler.tick({ now: new Date('2026-12-10T02:05:00Z') });
    assert.equal(first.status, 'completed');
    assert.equal(first.checkedTenants, 2, 'only active and trial tenants must be checked');
    assert.equal(first.failedTenants, 0);
    assert.equal(first.errorTenants, 0);
    assert.equal(first.alertSent, false);
    assert.deepEqual(scanned, ['t_active', 't_trial'], 'suspended and expired tenants must be excluded');
    assert.equal(alerts.length, 0, 'healthy run must send zero Telegram alerts');
    assert.equal(await readLastRunDate(db), '2026-12-10', 'daily run date persisted in settings');
    assert.equal(await countHeldAdvisoryLocks(db), 0, 'advisory lock must be unlocked after run');

    // Second tick on same UTC day => skipped cleanly without re-running
    const repeat = await scheduler.tick({ now: new Date('2026-12-10T06:00:00Z') });
    assert.equal(repeat.status, 'skipped_already_ran');
    assert.equal(scanned.length, 2, 'must not re-scan on the same UTC day');
    assert.equal(alerts.length, 0);

    // Next UTC day => runs fresh again
    const nextDay = await scheduler.tick({ now: new Date('2026-12-11T02:01:00Z') });
    assert.equal(nextDay.status, 'completed');
    assert.equal(nextDay.checkedTenants, 2);
    assert.equal(await readLastRunDate(db), '2026-12-11');
    assert.equal(alerts.length, 0, 'healthy next-day run stays silent');
  } finally {
    await db.destroy();
  }
}

async function testSequentialDriftAndErrorAlerting(): Promise<void> {
  const { db } = await setupSchedulerDb();
  try {
    await sql`
      INSERT INTO tenants (id, slug, business_name, status) VALUES
        ('t_a', 'alpha', 'شركة <الألف>', 'active'),
        ('t_b', 'beta', 'شركة الباء', 'active'),
        ('t_c', 'gamma', 'شركة الجيم', 'trial')
    `.execute(db);

    const scanned: string[] = [];
    let currentInFlight = 0;
    let maxInFlight = 0;
    const alerts: RecordedAlert[] = [];

    const integrityStub = {
      runForTenant: async (tenantId: string): Promise<AccountingIntegrityReport> => {
        currentInFlight += 1;
        maxInFlight = Math.max(maxInFlight, currentInFlight);
        scanned.push(tenantId);
        await new Promise((resolve) => setTimeout(resolve, 5));
        try {
          if (tenantId === 't_a') {
            return {
              tenantId,
              passed: false,
              checks: [
                { code: 'POSTED_JOURNAL_BALANCE', count: 3, samples: [] },
                {
                  code: 'TREASURY_GL_RECONCILIATION',
                  count: 1,
                  samples: [{ scope: 'treasury_subledger_vs_gl:1120', drift: -500 }],
                },
                {
                  code: 'INVENTORY_GL_VALUATION',
                  count: 1,
                  samples: [{ stock_value: '1250.50', gl_value: '1000.00' }],
                },
                { code: 'JOURNAL_MONEY_VALID', count: 0, samples: [] },
              ],
            };
          }
          if (tenantId === 't_b') {
            throw new Error('canceling statement due to statement timeout <t_b> Bearer secret-token-xyz');
          }
          return {
            tenantId,
            passed: true,
            checks: [{ code: 'POSTED_JOURNAL_BALANCE', count: 0, samples: [] }],
          };
        } finally {
          currentInFlight -= 1;
        }
      },
    } as unknown as AccountingIntegrityService;

    const telegramStub = {
      sendIncidentAlert: async (
        title: string,
        message: string,
        severity = 'warning',
        metadata?: Record<string, unknown>,
      ) => {
        alerts.push({ title, message, severity, metadata });
      },
    } as unknown as TelegramAlertsService;

    const scheduler = new AccountingIntegritySchedulerService(db, integrityStub, telegramStub);
    const res = await scheduler.tick({ now: new Date('2026-12-10T02:15:00Z') });

    assert.equal(res.status, 'completed');
    assert.equal(res.checkedTenants, 3, 'all 3 active tenants scanned despite error on t_b');
    assert.equal(res.failedTenants, 1);
    assert.equal(res.errorTenants, 1);
    assert.equal(res.alertSent, true);
    assert.deepEqual(scanned, ['t_a', 't_b', 't_c'], 'error in one tenant must not stop subsequent tenants');
    assert.equal(maxInFlight, 1, 'tenants must be scanned strictly sequentially (never Promise.all)');
    assert.equal(await countHeldAdvisoryLocks(db), 0, 'advisory lock released even when tenant throws');

    assert.equal(alerts.length, 1, 'one consolidated Telegram alert must be sent');
    assert.equal(alerts[0].severity, 'critical');
    assert.ok(alerts[0].message.includes('POSTED_JOURNAL_BALANCE'), 'failing check code included');
    assert.ok(alerts[0].message.includes('=3'), 'failing check count included');
    assert.ok(alerts[0].message.includes('TREASURY_GL_RECONCILIATION'), 'second failing check included');
    assert.ok(alerts[0].message.includes('حساب 1120'), 'drift account named in alert');
    assert.ok(alerts[0].message.includes('انحراف -500'), 'drift amount named in alert');
    assert.ok(alerts[0].message.includes('INVENTORY_GL_VALUATION'), 'inventory check included');
    assert.ok(alerts[0].message.includes('مخزون 1250.5'), 'stock value named in alert');
    assert.ok(alerts[0].message.includes('دفتري 1000'), 'GL value named in alert');
    assert.ok(alerts[0].message.includes('فرق 250.5'), 'inventory difference named in alert');
    assert.ok(!alerts[0].message.includes('JOURNAL_MONEY_VALID'), 'passing check (count=0) excluded');
    assert.ok(alerts[0].message.includes('t_b'), 'errored tenant included');
    assert.ok(alerts[0].message.includes('statement timeout'), 'errored tenant reason included');
    assert.ok(!alerts[0].message.includes('secret-token-xyz'), 'bearer token redacted from alert');
    assert.ok(alerts[0].message.includes('&lt;الألف&gt;'), 'HTML characters in tenant name escaped');
    assert.ok(!alerts[0].message.includes('<t_b>'), 'HTML characters in error message escaped');
    assert.ok(!alerts[0].message.includes('t_c'), 'healthy tenant omitted from failure alert');

    // Broken Telegram must never break scheduler completion or leave lock held
    const brokenTelegram = {
      sendIncidentAlert: () => {
        throw new Error('Telegram unreachable');
      },
    } as unknown as TelegramAlertsService;
    const resilientScheduler = new AccountingIntegritySchedulerService(db, integrityStub, brokenTelegram);
    const resilientRes = await resilientScheduler.tick({ now: new Date('2026-12-11T02:15:00Z') });
    assert.equal(resilientRes.status, 'completed');
    assert.equal(resilientRes.checkedTenants, 3);
    assert.equal(await countHeldAdvisoryLocks(db), 0);
  } finally {
    await db.destroy();
  }
}

async function testAdvisoryLockContentionAndGuards(): Promise<void> {
  const { db } = await setupSchedulerDb();
  try {
    await sql`INSERT INTO tenants (id, slug, business_name, status) VALUES ('t1', 'one', 'One', 'active')`.execute(db);

    // 1. Simulated advisory lock contention (another worker holds pg_try_advisory_lock)
    let unlockCalls = 0;
    const contendedDb = {
      connection: () => ({
        execute: async <T>(cb: (conn: Kysely<Database>) => Promise<T>): Promise<T> => {
          const fakeConn = {
            executeQuery: async (compiled: { sql: string }) => {
              if (/pg_try_advisory_lock/i.test(compiled.sql)) {
                return { rows: [{ locked: false }] };
              }
              if (/pg_advisory_unlock/i.test(compiled.sql)) {
                unlockCalls += 1;
                return { rows: [{ pg_advisory_unlock: true }] };
              }
              throw new Error(`Unexpected query while lock not acquired: ${compiled.sql}`);
            },
            getExecutor: () => ({
              compileQuery: (node: unknown) => db.getExecutor().compileQuery(node as never, { queryId: 'q' }),
              executeQuery: async (compiled: { sql: string }) => {
                if (/pg_try_advisory_lock/i.test(compiled.sql)) {
                  return { rows: [{ locked: false }] };
                }
                if (/pg_advisory_unlock/i.test(compiled.sql)) {
                  unlockCalls += 1;
                  return { rows: [{ pg_advisory_unlock: true }] };
                }
                throw new Error(`Unexpected query while lock not acquired: ${compiled.sql}`);
              },
              transformQuery: (node: unknown) => node,
            }),
          } as unknown as Kysely<Database>;
          return cb(fakeConn);
        },
      }),
    } as unknown as Kysely<Database>;

    let scanCalls = 0;
    let alertCalls = 0;
    const integrityStub = {
      runForTenant: async (tenantId: string): Promise<AccountingIntegrityReport> => {
        scanCalls += 1;
        return { tenantId, passed: true, checks: [] };
      },
    } as unknown as AccountingIntegrityService;
    const telegramStub = {
      sendIncidentAlert: async () => {
        alertCalls += 1;
      },
    } as unknown as TelegramAlertsService;

    const contendedScheduler = new AccountingIntegritySchedulerService(contendedDb, integrityStub, telegramStub);
    const lockSkipped = await contendedScheduler.tick({ now: new Date('2026-12-10T02:20:00Z') });
    assert.equal(lockSkipped.status, 'skipped_locked', 'must skip cleanly when advisory lock is held');
    assert.equal(scanCalls, 0, 'must not scan any tenant when lock is held');
    assert.equal(alertCalls, 0, 'must not send Telegram alert when lock is held');
    assert.equal(unlockCalls, 0, 'must never unlock an advisory lock it did not acquire');
    assert.equal(await readLastRunDate(db), null, 'must not record daily run date when skipped');

    // 2. In-process concurrent tick re-entrancy guard
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const slowIntegrityStub = {
      runForTenant: async (tenantId: string): Promise<AccountingIntegrityReport> => {
        firstEntered();
        await firstGate;
        return { tenantId, passed: true, checks: [] };
      },
    } as unknown as AccountingIntegrityService;

    const reentrantScheduler = new AccountingIntegritySchedulerService(db, slowIntegrityStub, telegramStub);
    const p1 = reentrantScheduler.tick({ now: new Date('2026-12-10T02:30:00Z') });
    await enteredPromise;
    const p2 = await reentrantScheduler.tick({ now: new Date('2026-12-10T02:30:01Z') });
    assert.equal(p2.status, 'skipped_running', 'in-process overlapping tick must skip cleanly');
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 'completed');
    assert.equal(await countHeldAdvisoryLocks(db), 0);

    // 3. Environment disable guards (test / desktop / explicit disable flag)
    const savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      APP_MODE: process.env.APP_MODE,
      IS_ELECTRON: process.env.IS_ELECTRON,
      DISABLE_SCHEDULERS: process.env.DISABLE_SCHEDULERS,
      INTEGRITY_GUARD_UTC_HOUR: process.env.INTEGRITY_GUARD_UTC_HOUR,
    };
    try {
      process.env.NODE_ENV = 'test';
      process.env.APP_MODE = 'CLOUD_SAAS';
      delete process.env.IS_ELECTRON;
      delete process.env.DISABLE_SCHEDULERS;
      assert.equal(reentrantScheduler.isSchedulerEnabled(), false, 'disabled in NODE_ENV=test');

      process.env.NODE_ENV = 'production';
      process.env.APP_MODE = 'SELF_CONTAINED';
      assert.equal(reentrantScheduler.isSchedulerEnabled(), false, 'disabled in desktop SELF_CONTAINED mode');

      process.env.APP_MODE = 'CLOUD_SAAS';
      process.env.DISABLE_SCHEDULERS = 'true';
      assert.equal(reentrantScheduler.isSchedulerEnabled(), false, 'disabled when DISABLE_SCHEDULERS=true');

      delete process.env.DISABLE_SCHEDULERS;
      assert.equal(reentrantScheduler.isSchedulerEnabled(), true, 'enabled in Cloud SaaS production');

      process.env.INTEGRITY_GUARD_UTC_HOUR = '4';
      assert.equal(reentrantScheduler.resolveTargetUtcHour(), 4, 'custom UTC hour honored');
      process.env.INTEGRITY_GUARD_UTC_HOUR = '99';
      assert.equal(reentrantScheduler.resolveTargetUtcHour(), 2, 'invalid UTC hour falls back to default 2');
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await testHealthyRunSilentAndDailyIdempotent();
  await testSequentialDriftAndErrorAlerting();
  await testAdvisoryLockContentionAndGuards();
}

main().then(
  () => {
    console.log('accounting-integrity-scheduler.spec: ok');
    process.exit(0);
  },
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
