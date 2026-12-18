import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { ArgumentsHost, BadRequestException, NotFoundException } from '@nestjs/common';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { GlobalExceptionFilter } from '../../src/common/filters/global-exception.filter';
import { LoggerService } from '../../src/core/logging/logger.service';
import { TelegramAlertsService } from '../../src/core/alerts/telegram-alerts.service';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AccountingRecoveryService } from '../../src/modules/accounting/services/accounting-recovery.service';
import { up as raceWindowMigrationUp } from '../../src/database/migrations/2040000000267_race_window_journal_uniqueness';

interface RecordedAlert {
  title: string;
  message: string;
  severity: string;
  metadata?: Record<string, unknown>;
}

function makeHost(opts: { method?: string; url?: string; tenantId?: string; requestId?: string }): {
  host: ArgumentsHost;
  getStatus: () => number;
  getPayload: () => Record<string, unknown> | null;
} {
  let responseStatus = 0;
  let responsePayload: Record<string, unknown> | null = null;
  const req = {
    method: opts.method ?? 'POST',
    url: opts.url ?? '/api/v1/sales/42',
    headers: opts.requestId ? { 'x-request-id': opts.requestId } : {},
    authContext: opts.tenantId ? { tenantId: opts.tenantId } : undefined,
  };
  const res = {
    status(code: number) {
      responseStatus = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      responsePayload = payload;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ArgumentsHost;

  return {
    host,
    getStatus: () => responseStatus,
    getPayload: () => responsePayload,
  };
}

function makeSilentLogger(): LoggerService {
  return {
    error: () => undefined,
    warn: () => undefined,
    log: () => undefined,
    debug: () => undefined,
  } as unknown as LoggerService;
}

async function testGlobalExceptionFilterTelegramThrottling(): Promise<void> {
  const originalConsoleError = console.error;
  console.error = () => undefined;
  try {
    const alerts: RecordedAlert[] = [];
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

    let clock = 1_700_000_000_000;
    const filter = new GlobalExceptionFilter(makeSilentLogger(), telegramStub, () => clock);

    // 1. First 500 sends 1 alert, redacts secrets, escapes HTML, includes tenantId
    {
      const { host, getStatus, getPayload } = makeHost({
        method: 'POST',
        url: '/api/v1/sales/42?token=supersecretquery',
        tenantId: 'acme-tenant',
        requestId: 'req-1',
      });
      filter.catch(new Error('DB failure password=mysecretpass <script>'), host);
      assert.equal(getStatus(), 500, '500 status returned');
      assert.equal(getPayload()?.statusCode, 500, '500 payload returned');
      assert.equal(alerts.length, 1, 'first 500 must trigger one Telegram alert');
      assert.equal(alerts[0].severity, 'critical', '500 alert severity is critical');
      assert.ok(alerts[0].message.includes('acme-tenant'), 'alert includes tenantId');
      assert.ok(!alerts[0].message.includes('supersecretquery'), 'query token is redacted');
      assert.ok(!alerts[0].message.includes('mysecretpass'), 'error secret is redacted');
      assert.ok(!alerts[0].message.includes('<script>'), 'HTML tags are escaped');
      assert.ok(alerts[0].message.includes('&lt;script&gt;'), 'escaped HTML is present');
      assert.equal(alerts[0].metadata?.path, '/api/v1/sales/:id', 'numeric path segment normalized');
    }

    // 2. Repeated 500 with same signature (even different numeric id) within 5 minutes is throttled
    clock += 60_000;
    {
      const { host } = makeHost({ method: 'POST', url: '/api/v1/sales/99', tenantId: 'acme-tenant' });
      filter.catch(new Error('Another DB failure'), host);
    }
    clock += 180_000;
    {
      const { host } = makeHost({ method: 'POST', url: '/api/v1/sales/100', tenantId: 'acme-tenant' });
      filter.catch(new Error('Third DB failure'), host);
    }
    assert.equal(alerts.length, 1, 'repeated 500s inside 5-minute window must be suppressed');

    // 3. After 5-minute window expires, next 500 alerts again with suppressedCount = 2
    clock += GlobalExceptionFilter.TELEGRAM_THROTTLE_WINDOW_MS;
    {
      const { host } = makeHost({ method: 'POST', url: '/api/v1/sales/101', tenantId: 'acme-tenant' });
      filter.catch(new Error('Post-window DB failure'), host);
    }
    assert.equal(alerts.length, 2, '500 after 5-minute window sends a fresh alert');
    assert.equal(alerts[1].metadata?.suppressedCount, 2, 'suppressed count reflects the 2 throttled occurrences');
    assert.ok(alerts[1].message.includes('2'), 'alert body mentions suppressed count');

    // 4. Distinct route/error signature within same window alerts immediately
    {
      const { host } = makeHost({ method: 'GET', url: '/api/v1/reports/5', tenantId: 'acme-tenant' });
      filter.catch(new TypeError('Unexpected null'), host);
    }
    assert.equal(alerts.length, 3, 'different signature alerts independently');

    // 5. 4xx errors NEVER trigger Telegram alerts
    {
      const { host, getStatus } = makeHost({ method: 'POST', url: '/api/v1/sales', tenantId: 'acme-tenant' });
      filter.catch(new BadRequestException('Invalid payload'), host);
      assert.equal(getStatus(), 400);
    }
    {
      const { host, getStatus } = makeHost({ method: 'GET', url: '/api/v1/sales/999', tenantId: 'acme-tenant' });
      filter.catch(new NotFoundException('Sale not found'), host);
      assert.equal(getStatus(), 404);
    }
    assert.equal(alerts.length, 3, '4xx errors must never send Telegram alerts');

    // 6. Failing Telegram (rejected promise OR sync throw) never breaks HTTP response
    const rejectingTelegram = {
      sendIncidentAlert: () => Promise.reject(new Error('Telegram network down')),
    } as unknown as TelegramAlertsService;
    const throwingTelegram = {
      sendIncidentAlert: () => {
        throw new Error('Telegram sync crash');
      },
    } as unknown as TelegramAlertsService;

    {
      const f = new GlobalExceptionFilter(makeSilentLogger(), rejectingTelegram, () => clock);
      const { host, getStatus, getPayload } = makeHost({ url: '/api/v1/boom', requestId: 'req-reject' });
      f.catch(new Error('Boom async'), host);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(getStatus(), 500, 'rejected Telegram promise must not break 500 response');
      assert.equal(getPayload()?.requestId, 'req-reject');
    }
    {
      const f = new GlobalExceptionFilter(makeSilentLogger(), throwingTelegram, () => clock);
      const { host, getStatus, getPayload } = makeHost({ url: '/api/v1/boom-sync', requestId: 'req-sync' });
      f.catch(new Error('Boom sync'), host);
      assert.equal(getStatus(), 500, 'sync Telegram throw must not break 500 response');
      assert.equal(getPayload()?.requestId, 'req-sync');
    }
  } finally {
    console.error = originalConsoleError;
  }
}

async function setupAccountingDb(telegramAlerts?: TelegramAlertsService): Promise<{
  db: Kysely<Database>;
  recovery: AccountingRecoveryService;
}> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
      name_ar text DEFAULT '', name_en text DEFAULT '', is_active boolean DEFAULT true,
      allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false, account_group text DEFAULT '',
      is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false,
      account_type text DEFAULT 'asset');
    CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
      bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
      inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
      cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
      purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
      lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text,
      period_number int, start_date date, end_date date);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint,
      status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint,
      posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint,
      reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text,
      dedup_key text, cash_flow_category text);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint,
      tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
      partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    CREATE TABLE tenants (id text PRIMARY KEY);
    INSERT INTO tenants VALUES ('t1'), ('t_broken');
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text NOT NULL,
      account_id text NOT NULL, source_type text NOT NULL, source_id bigint NOT NULL,
      error_message text NOT NULL DEFAULT '', attempts integer NOT NULL DEFAULT 1,
      first_failed_at timestamptz NOT NULL DEFAULT NOW(), last_attempt_at timestamptz NOT NULL DEFAULT NOW(),
      resolved_at timestamptz NULL,
      CONSTRAINT uq_accounting_posting_failures_source UNIQUE (tenant_id, source_type, source_id));
    CREATE TABLE restaurant_food_waste_logs (id bigint PRIMARY KEY, tenant_id text, total_cost numeric,
      reason text, branch_id bigint, created_at timestamptz, logged_by bigint);
  `);
  const accountTypes: Record<number, string> = { 2110: 'liability', 5300: 'expense', 5100: 'expense' };
  for (const code of [1110, 1120, 1122, 1130, 1140, 2110, 5300, 5100]) {
    await sql`INSERT INTO accounting_accounts (id, tenant_id, code, is_tax, account_type) VALUES (${code}, 't1', ${String(code)}, false, ${accountTypes[code] || 'asset'})`.execute(
      db,
    );
  }
  await sql`INSERT INTO accounting_settings VALUES (1, 't1', 1110, 1120, 1130, 2110, 1140, NULL, NULL, 5100, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`.execute(
    db,
  );
  await sql`INSERT INTO settings VALUES ('t1', 'currency', 'EGP')`.execute(db);
  await sql`INSERT INTO currency_exchange_rates VALUES ('t1', 'EGP', true, 1)`.execute(db);
  await raceWindowMigrationUp(db as never);

  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const recovery = new AccountingRecoveryService(db, foundation, posting, telegramAlerts);
  return { db, recovery };
}

async function testAccountingRecoveryAlertsAndAntiStarvation(): Promise<void> {
  // 1. Threshold (attempts >= 3) alerts once only & permanent error alerts once only
  {
    const alerts: RecordedAlert[] = [];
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

    const { db, recovery } = await setupAccountingDb(telegramStub);
    try {
      // Transient/repeated failure: tenant 't_broken' has a real food_waste row (9001)
      // but lacks chart-of-accounts / accounting_settings, so postFoodWaste genuinely throws
      await sql`
        INSERT INTO restaurant_food_waste_logs VALUES (9001, 't_broken', 50, 'spoiled', NULL, NOW(), 1)
      `.execute(db);
      await sql`
        INSERT INTO accounting_posting_failures (tenant_id, account_id, source_type, source_id, error_message, attempts)
        VALUES ('t_broken', 't_broken:main', 'food_waste', 9001, 'transient error', 1)
      `.execute(db);

      // Pass 1: attempts 1 -> 2, below threshold 3 => no alert
      const pass1 = await recovery.retryFailedPostings();
      assert.deepEqual(pass1, { attempted: 1, recovered: 0 }, 'pass 1 must fail to post for broken tenant');
      assert.equal(alerts.length, 0, 'attempts=2 must not alert yet');

      // Pass 2: attempts 2 -> 3, hits threshold => 1 alert
      const pass2 = await recovery.retryFailedPostings();
      assert.deepEqual(pass2, { attempted: 1, recovered: 0 }, 'pass 2 must fail to post for broken tenant');
      assert.equal(alerts.length, 1, 'attempts=3 must alert once');
      assert.equal(alerts[0].metadata?.tenantId, 't_broken');
      assert.equal(alerts[0].metadata?.sourceType, 'food_waste');
      assert.equal(alerts[0].metadata?.sourceId, 9001);
      assert.equal(alerts[0].metadata?.attempts, 3);
      assert.equal(alerts[0].metadata?.permanent, false);

      // Simulate 40 minutes elapsed so backoff allows attempt 4
      await sql`
        UPDATE accounting_posting_failures
        SET last_attempt_at = NOW() - INTERVAL '40 minutes'
        WHERE source_type = 'food_waste' AND source_id = 9001
      `.execute(db);
      const pass3 = await recovery.retryFailedPostings();
      assert.deepEqual(pass3, { attempted: 1, recovered: 0 }, 'pass 3 runs after 30-min backoff');
      assert.equal(alerts.length, 1, 'subsequent failure for same failure.id must not duplicate alert');

      // Permanent failure (no retry handler): alerts once on first detection, then skipped on next pass
      await sql`
        INSERT INTO accounting_posting_failures (tenant_id, account_id, source_type, source_id, error_message, attempts)
        VALUES ('t1', 't1:main', 'delivery_rep_settlement', 7001, 'initial failure', 1)
      `.execute(db);
      await recovery.retryFailedPostings();
      assert.equal(alerts.length, 2, 'permanent failure alerts immediately on first detection');
      assert.equal(alerts[1].severity, 'critical');
      assert.equal(alerts[1].metadata?.permanent, true);
      assert.equal(alerts[1].metadata?.sourceType, 'delivery_rep_settlement');
      assert.equal(alerts[1].metadata?.sourceId, 7001);

      // Second pass must skip permanently classified row without deleting it
      const passAfterPermanent = await recovery.retryFailedPostings();
      assert.deepEqual(passAfterPermanent, { attempted: 0, recovered: 0 }, 'permanent row is not re-attempted');
      assert.equal(alerts.length, 2, 'permanent row does not duplicate alert');

      const stillVisible = await sql<{ n: string }>`
        SELECT count(*) AS n FROM accounting_posting_failures
        WHERE resolved_at IS NULL AND source_type = 'delivery_rep_settlement' AND source_id = 7001
      `.execute(db);
      assert.equal(Number(stillVisible.rows[0].n), 1, 'permanent row stays in table for review');
    } finally {
      await db.destroy();
    }
  }

  // 2. Anti-starvation: 55 permanently failed / exhausted / backed-off rows NEVER block fresh rows in LIMIT 50
  {
    const { db, recovery } = await setupAccountingDb();
    try {
      // 30 permanently classified rows (older timestamps)
      for (let i = 1; i <= 30; i += 1) {
        await sql`
          INSERT INTO accounting_posting_failures
            (tenant_id, account_id, source_type, source_id, error_message, attempts, first_failed_at, last_attempt_at)
          VALUES
            ('t1', 't1:main', 'delivery_rep_settlement', ${1000 + i},
             'No retry handler for source type "delivery_rep_settlement"', 2,
             NOW() - INTERVAL '12 hours', NOW() - INTERVAL '12 hours')
        `.execute(db);
      }
      // 15 exhausted rows (attempts >= MAX_AUTO_RETRY_ATTEMPTS)
      for (let i = 1; i <= 15; i += 1) {
        await sql`
          INSERT INTO accounting_posting_failures
            (tenant_id, account_id, source_type, source_id, error_message, attempts, first_failed_at, last_attempt_at)
          VALUES
            ('t1', 't1:main', 'food_waste', ${2000 + i},
             'missing waste log', ${AccountingRecoveryService.MAX_AUTO_RETRY_ATTEMPTS},
             NOW() - INTERVAL '24 hours', NOW() - INTERVAL '24 hours')
        `.execute(db);
      }
      // 10 high-attempt rows currently inside backoff window (or older attempts=4)
      for (let i = 1; i <= 10; i += 1) {
        await sql`
          INSERT INTO accounting_posting_failures
            (tenant_id, account_id, source_type, source_id, error_message, attempts, first_failed_at, last_attempt_at)
          VALUES
            ('t1', 't1:main', 'food_waste', ${3000 + i},
             'still broken', 4,
             NOW() - INTERVAL '10 hours', NOW() - INTERVAL '5 minutes')
        `.execute(db);
      }

      // 2 fresh recoverable food_waste rows
      await sql`INSERT INTO restaurant_food_waste_logs VALUES (501, 't1', 35, 'spoiled', NULL, NOW(), 1)`.execute(db);
      await sql`INSERT INTO restaurant_food_waste_logs VALUES (502, 't1', 45, 'spoiled', NULL, NOW(), 1)`.execute(db);
      await sql`
        INSERT INTO accounting_posting_failures (tenant_id, account_id, source_type, source_id, error_message, attempts)
        VALUES
          ('t1', 't1:main', 'food_waste', 501, 'lock timeout', 1),
          ('t1', 't1:main', 'food_waste', 502, 'lock timeout', 1)
      `.execute(db);

      const res = await recovery.retryFailedPostings();
      assert.deepEqual(
        res,
        { attempted: 2, recovered: 2 },
        'fresh rows recovered without starvation behind 55 stuck rows',
      );

      const unresolvedCount = await sql<{ n: string }>`
        SELECT count(*) AS n FROM accounting_posting_failures WHERE resolved_at IS NULL
      `.execute(db);
      assert.equal(Number(unresolvedCount.rows[0].n), 55, 'all 55 stuck rows remain untouched in table for review');
    } finally {
      await db.destroy();
    }
  }

  // 3. Telegram errors during recovery never break retry loop
  {
    const brokenTelegram = {
      sendIncidentAlert: () => {
        throw new Error('Telegram down');
      },
    } as unknown as TelegramAlertsService;
    const { db, recovery } = await setupAccountingDb(brokenTelegram);
    try {
      await sql`INSERT INTO restaurant_food_waste_logs VALUES (601, 't1', 20, 'spoiled', NULL, NOW(), 1)`.execute(db);
      await sql`
        INSERT INTO accounting_posting_failures (tenant_id, account_id, source_type, source_id, error_message, attempts)
        VALUES
          ('t1', 't1:main', 'delivery_rep_settlement', 8001, 'initial', 1),
          ('t1', 't1:main', 'food_waste', 601, 'transient', 1)
      `.execute(db);

      const res = await recovery.retryFailedPostings();
      assert.deepEqual(res, { attempted: 2, recovered: 1 }, 'broken Telegram alert never aborts recovery batch');
    } finally {
      await db.destroy();
    }
  }
}

async function main(): Promise<void> {
  await testGlobalExceptionFilterTelegramThrottling();
  await testAccountingRecoveryAlertsAndAntiStarvation();
}

main().then(
  () => {
    console.log('observability-silent-failures.spec: ok');
    process.exit(0);
  },
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
