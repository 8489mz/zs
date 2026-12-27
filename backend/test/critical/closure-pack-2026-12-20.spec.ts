/*
 * Evaluation closure pack 2026-12-20 — behavioural + census pins for the
 * 12-item closure + Wave-2 pre-activation hardening:
 *  - TenantGuard assert readiness on live paths (driver login, ERP login/logout,
 *    db-maintenance, owner-alert outbox worker, POS trip attribution,
 *    tenant_document_sequences) while default mode stays 'warn'
 *  - zs_app least-privilege readiness (no runtime DDL in production for
 *    daily-sequence & biometric-staging, MIGRATION_DATABASE_USER override in
 *    migration-runner, REVOKE CREATE + FOR ROLE zs_migrator in db-roles.sql)
 *  - Nginx security headers (camera/geolocation=(self), Google Fonts CSP,
 *    no inline onload in index.html, per-location header re-include + 512m
 *    transfer upload + reserved-subdomain exclusion)
 *  - Real DNS rebinding protection + real PostgreSQL-backed Rate Limiter
 *    persistence across service restarts (on PGlite)
 *  - Real solo-admin single-active-admin lock + zs-eta-signer fail-closed
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import type { Database } from '../../src/database/database.types';
import { TenantGuardKyselyPlugin, resolveTenantGuardMode } from '../../src/database/tenant-guard-kysely.plugin';
import { runWithoutTenantScope, runWithTenantScope } from '../../src/core/tenant/tenant-scope.storage';
import { SafeOutboundNetworkService } from '../../src/core/network/safe-outbound-network.service';
import { InMemoryRateLimitService } from '../../src/common/security/in-memory-rate-limit.service';
import { convertToBase, assertIntegerMultipliersForDiscrete } from '../../src/common/utils/packaging-units.util';
import { currencyMoneyDigits, roundMoney } from '../../src/modules/accounting/engines/money-minor-units.engine';
import { allocateInvoiceDiscount } from '../../src/modules/sales/engines/invoice-discount.engine';
import { resolveFxRate } from '../../src/modules/accounting/fx-rate-resolution';
import { nextTenantSequence } from '../../src/common/utils/daily-sequence.util';
import { resolveDatabaseConfigFromEnv } from '../../src/database/migration-runner';
import { SessionService } from '../../src/core/auth/services/session.service';
import { DatabaseMaintenanceService } from '../../src/core/health/db-maintenance.service';
import { OwnerAlertOutboxWorkerService } from '../../src/core/owner-alerts/services/owner-alert-outbox-worker.service';
import { resolvePosTripAttribution } from '../../src/modules/sales/services/create-sale/resolve-pos-trip-attribution';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { isSoloAdminOverride } from '../../src/common/utils/manager-approval';
import { migration as rateLimitsMigration } from '../../src/database/migrations/20260601000300_auth_rate_limits_table';
import {
  assertBiometricStagingSkipsProductionDdl,
  assertDriverLoginUnderTenantGuardAssert,
} from '../helpers/wave2-assert-readiness';

const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function tenantTableNode(table: string, withPredicate: boolean): never {
  return {
    kind: 'SelectQueryNode',
    from: {
      kind: 'FromNode',
      froms: [
        {
          kind: 'TableNode',
          table: { kind: 'TableIdentifierNode', identifier: { kind: 'IdentifierNode', name: table } },
        },
      ],
    },
    ...(withPredicate
      ? {
          where: {
            kind: 'WhereNode',
            where: {
              kind: 'BinaryOperationNode',
              operator: { kind: 'OperatorNode', operator: '=' },
              leftOperand: { kind: 'IdentifierNode', name: 'tenant_id' },
              rightOperand: { kind: 'ValueNode', value: 't1' },
            },
          },
        }
      : {}),
  } as never;
}

async function main(): Promise<void> {
  // 1a. tenant-guard: default stays 'warn'; assert mode refuses unscoped
  // tenant tables (including tenant_document_sequences from 0371), passes
  // tenant-scoped queries and explicit runWithoutTenantScope bypasses.
  assert.equal(resolveTenantGuardMode(''), 'warn'); // unset/blank env stays warn (env-independent under assert gate)
  assert.equal(resolveTenantGuardMode('assert'), 'assert');
  assert.equal(resolveTenantGuardMode('garbage'), 'warn');
  const assertPlugin = new TenantGuardKyselyPlugin('assert');
  for (const table of ['sales', 'tenant_document_sequences']) {
    assert.throws(
      () =>
        runWithTenantScope({ tenantId: 't1' }, () =>
          assertPlugin.transformQuery({ node: tenantTableNode(table, false) } as never),
        ),
      /without a tenant_id predicate/,
      `assert mode must block unscoped ${table}`,
    );
    runWithTenantScope({ tenantId: 't1' }, () =>
      assertPlugin.transformQuery({ node: tenantTableNode(table, true) } as never),
    );
  }
  runWithoutTenantScope('closure-spec platform sweep', () =>
    assertPlugin.transformQuery({ node: tenantTableNode('sales', false) } as never),
  );
  const warnPlugin = new TenantGuardKyselyPlugin('warn');
  runWithTenantScope({ tenantId: 't1' }, () =>
    warnPlugin.transformQuery({ node: tenantTableNode('sales', false) } as never),
  );

  // 1b. Live production paths under TenantGuardKyselyPlugin('assert') on real PGlite.
  const pg = await freshPGlite();
  const assertDb = new Kysely<Database>({
    dialect: new PGliteDialect(pg),
    plugins: [new TenantGuardKyselyPlugin('assert')],
  });
  const plainDb = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (
        id text PRIMARY KEY, slug text, business_name text, status text DEFAULT 'active',
        trial_ends_at timestamptz, plan_id text, extra_features text, activity_type text DEFAULT 'general',
        owner_email text, plan_tier text DEFAULT 'enterprise', industry_profile text DEFAULT 'general',
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE tenant_feature_overrides (
        tenant_id text NOT NULL, feature_code text NOT NULL, is_enabled boolean NOT NULL
      );
      CREATE TABLE tenant_subscriptions (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, plan_id text, status text NOT NULL,
        current_period_end timestamptz, grace_period_end timestamptz,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE saas_plans (
        id text PRIMARY KEY, feature_plan_id text
      );
      CREATE TABLE users (
        id bigint PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
        username text NOT NULL, phone text, role text NOT NULL,
        password_hash text, password_salt text, permissions_json text DEFAULT '[]',
        is_active boolean DEFAULT true, locked_until timestamptz, failed_login_count int DEFAULT 0,
        last_login_at timestamptz
      );
      CREATE TABLE sessions (
        id text PRIMARY KEY, user_id bigint NOT NULL, tenant_id text NOT NULL, account_id text NOT NULL,
        expires_at timestamptz NOT NULL, last_seen_at timestamptz DEFAULT now(),
        ip_address text DEFAULT '', user_agent text DEFAULT '', created_at timestamptz DEFAULT now()
      );
      CREATE TABLE delivery_representatives (
        id bigint PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
        name text NOT NULL, full_name text, phone text NOT NULL, vehicle_plate text,
        is_active boolean DEFAULT true, pin_hash text, pin_salt text,
        is_van_rep boolean DEFAULT true, van_location_id bigint, permissions jsonb DEFAULT '{}'::jsonb,
        metadata jsonb DEFAULT '{}'::jsonb
      );
      CREATE TABLE van_sales_trips (
        id bigint PRIMARY KEY, tenant_id text NOT NULL, rep_id bigint NOT NULL, status text NOT NULL
      );
      CREATE TABLE marketplace_webhook_events (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL,
        processed_at timestamptz, received_at timestamptz DEFAULT now()
      );
      CREATE TABLE operation_executions (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, document_id text, status text NOT NULL,
        response_payload text, completed_at timestamptz, updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE storefront_abandoned_carts (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, recovered boolean DEFAULT false,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE online_orders (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, order_number text,
        payment_method text, status text, payment_status text, sale_id bigint,
        stock_reserved boolean DEFAULT false, stock_reserved_at timestamptz,
        created_at timestamptz DEFAULT now(), items_json text, coupon_code text,
        reserved_branch_id bigint, reserved_location_id bigint, branch_id bigint,
        customer_notes text, updated_at timestamptz
      );
      CREATE TABLE owner_alert_outbox (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, recipient_id bigint,
        telegram_chat_id text NOT NULL, message_html text NOT NULL, status text NOT NULL,
        attempts int DEFAULT 0, max_attempts int DEFAULT 5, next_attempt_at timestamptz DEFAULT now(),
        sent_at timestamptz, last_error text, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE owner_alert_recipients (
        id bigint PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL,
        last_error text, updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE tenant_document_sequences (
        tenant_id text NOT NULL, scope_key text NOT NULL, last_value bigint NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, scope_key)
      );
      CREATE TABLE user_mfa (
        user_id bigint NOT NULL, tenant_id text NOT NULL, is_enabled boolean DEFAULT false,
        confirmed_at timestamptz, secret_encrypted text, recovery_codes text, updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE plan_features (
        plan_id text NOT NULL, feature_code text NOT NULL, is_enabled boolean NOT NULL DEFAULT true
      );
    `);
    await rateLimitsMigration.up(plainDb as never);

    const repPin = await createPasswordRecord('482910');
    const adminPass = await createPasswordRecord('StrongPass!2026');
    await pg.query(
      `INSERT INTO tenants (id, slug, business_name, status, plan_id) VALUES ('t1', 't1', 'T1 Co', 'active', 'enterprise')`,
    );
    await pg.query(
      `INSERT INTO tenant_subscriptions (tenant_id, plan_id, status, current_period_end) VALUES ('t1', 'enterprise', 'active', now() + interval '30 days')`,
    );
    await pg.query(`INSERT INTO saas_plans (id, feature_plan_id) VALUES ('enterprise', 'enterprise')`);
    await pg.query(
      `INSERT INTO users (id, tenant_id, account_id, username, phone, role, password_hash, password_salt, is_active)
       VALUES (1, 't1', 'a1', 'admin1', '01012345678', 'admin', $1, $2, true)`,
      [adminPass.hash, adminPass.salt],
    );
    await pg.query(
      `INSERT INTO delivery_representatives (id, tenant_id, account_id, name, phone, is_active, pin_hash, pin_salt, is_van_rep)
       VALUES (11, 't1', 'a1', 'Rep One', '01012345678', true, $1, $2, true)`,
      [repPin.hash, repPin.salt],
    );
    await pg.query(`INSERT INTO van_sales_trips (id, tenant_id, rep_id, status) VALUES (91, 't1', 11, 'open')`);
    await pg.query(
      `INSERT INTO sessions (id, user_id, tenant_id, account_id, expires_at) VALUES ('s-expired', 1, 't1', 'a1', now() - interval '1 hour'), ('s-logout', 1, 't1', 'a1', now() + interval '1 hour')`,
    );

    // Driver login without companyCode under assert mode.
    await assertDriverLoginUnderTenantGuardAssert(assertDb);

    // ERP login without companyCode + logout without auth under assert mode.
    const cfgStub = {
      get: (key: string) => (key === 'APP_MODE' ? 'CLOUD_SAAS' : undefined),
    } as never;
    const auditStub = { log: async () => undefined } as never;
    const sessionSvc = new SessionService(assertDb, cfgStub, auditStub);
    const authRes = await sessionSvc.authenticate('admin1', 'StrongPass!2026');
    assert.ok(authRes && 'sessionId' in authRes, 'ERP login without companyCode must pass TenantGuard assert');
    await sessionSvc.logout('s-logout');

    // DB maintenance cron under assert mode.
    const dbMaint = new DatabaseMaintenanceService(assertDb);
    const purged = await dbMaint.purgeMarketplaceWebhookEvents();
    assert.equal(purged, 0);
    const cleanup = await dbMaint.runFastCleanup();
    assert.equal(cleanup.expiredSessionsCleaned, 1, 'db-maintenance cron must pass TenantGuard assert');

    // Owner-alert outbox worker under assert mode.
    const outboxWorker = new OwnerAlertOutboxWorkerService(
      assertDb,
      {
        getBotToken: () => 'test-token',
        sendHtmlMessage: async () => ({ ok: true as const }),
      } as never,
      { invalidate: () => undefined } as never,
    );
    const tick = await outboxWorker.processBatch();
    assert.equal(tick.claimed, 0);
    assert.equal(await outboxWorker.cleanupOldRows(), 0, 'owner-alert worker must pass TenantGuard assert');

    // POS trip attribution under assert mode (and compute-totals-and-gates tenant_id check).
    const attribution = await resolvePosTripAttribution(assertDb, {
      tenantId: 't1',
      auth: { userId: 1, username: 'admin1', role: 'admin', tenantId: 't1', accountId: 'a1' } as never,
      explicitRepId: null,
    });
    assert.deepEqual(attribution, { repId: 11, tripId: 91 });
    assert.ok(
      read('backend/src/modules/sales/services/create-sale/compute-totals-and-gates.ts').includes(
        ".where('tenant_id', '=', scope.tenantId)",
      ),
    );

    // 2. zs_app least-privilege readiness: roles SQL + zero runtime DDL in production + migrator override.
    const roles = read('deploy/scripts/db-roles.sql');
    for (const needle of [
      'zs_app',
      'zs_migrator',
      'zs_backup',
      'NOSUPERUSER',
      'NOBYPASSRLS',
      'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
      'ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zs_app',
      'ALTER DEFAULT PRIVILEGES FOR ROLE zs_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO zs_app',
    ]) {
      assert.ok(roles.includes(needle), `db-roles.sql must include: ${needle}`);
    }
    assert.ok(!/GRANT ALL ON ALL TABLES IN SCHEMA public TO zs_app/.test(roles), 'zs_app must not get ALL');
    assert.ok(!roles.includes('-v zs_app_pw='), 'db-roles.sql must not contradict interactive \\password policy');

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // Production nextTenantSequence must NEVER issue CREATE TABLE.
      const executedSql: string[] = [];
      const trackingDb = new Kysely<Database>({
        dialect: new PGliteDialect(pg),
        log(event) {
          if (event.level === 'query') executedSql.push(event.query.sql);
        },
      });
      const seq1 = await nextTenantSequence(trackingDb, 't1', 'closure.test', 0);
      const seq2 = await nextTenantSequence(trackingDb, 't1', 'closure.test', 0);
      assert.equal(seq1, 1);
      assert.equal(seq2, 2);
      assert.ok(executedSql.length >= 2, 'sequence queries must be recorded');
      assert.ok(
        executedSql.every((q) => !/CREATE\s+TABLE/i.test(q)),
        'nextTenantSequence must execute zero CREATE TABLE statements in production',
      );

      // Production BiometricStagingService must NEVER execute DDL.
      await assertBiometricStagingSkipsProductionDdl(auditStub);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    // Migration runner supports MIGRATION_DATABASE_USER/PASSWORD with fallback to DATABASE_USER/PASSWORD.
    const savedEnv = {
      DATABASE_HOST: process.env.DATABASE_HOST,
      DATABASE_PORT: process.env.DATABASE_PORT,
      DATABASE_USER: process.env.DATABASE_USER,
      DATABASE_PASSWORD: process.env.DATABASE_PASSWORD,
      DATABASE_NAME: process.env.DATABASE_NAME,
      MIGRATION_DATABASE_USER: process.env.MIGRATION_DATABASE_USER,
      MIGRATION_DATABASE_PASSWORD: process.env.MIGRATION_DATABASE_PASSWORD,
      NODE_ENV: process.env.NODE_ENV,
    };
    try {
      process.env.NODE_ENV = 'development';
      process.env.DATABASE_HOST = '127.0.0.1';
      process.env.DATABASE_PORT = '5432';
      process.env.DATABASE_USER = 'zs_app';
      process.env.DATABASE_PASSWORD = 'app-password-only';
      process.env.DATABASE_NAME = 'zsystems_db';
      delete process.env.MIGRATION_DATABASE_USER;
      delete process.env.MIGRATION_DATABASE_PASSWORD;
      const fallbackCfg = resolveDatabaseConfigFromEnv();
      assert.equal(fallbackCfg.user, 'zs_app');
      assert.equal(fallbackCfg.password, 'app-password-only');

      process.env.MIGRATION_DATABASE_USER = 'zs_migrator';
      assert.throws(() => resolveDatabaseConfigFromEnv(), /MIGRATION_DATABASE_PASSWORD/);

      process.env.MIGRATION_DATABASE_PASSWORD = 'migrator-password-only';
      const migratorCfg = resolveDatabaseConfigFromEnv();
      assert.equal(migratorCfg.user, 'zs_migrator');
      assert.equal(migratorCfg.password, 'migrator-password-only');
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // 10c. Real PostgreSQL-backed Rate Limiter persistence across service restarts (PGlite).
    const prodConfig = { get: (key: string) => (key === 'NODE_ENV' ? 'production' : undefined) } as never;
    const noDbLimiter = new InMemoryRateLimitService(undefined, prodConfig);
    await assert.rejects(() => noDbLimiter.hit('auth:login:ip:203.0.113.9', 10, 600), /Persistent rate limit store/);

    const rlKey = 'auth:login:ip:198.51.100.77';
    const limiterInstance1 = new InMemoryRateLimitService(plainDb, prodConfig);
    assert.equal((await limiterInstance1.hit(rlKey, 3, 600)).allowed, true);
    assert.equal((await limiterInstance1.hit(rlKey, 3, 600)).allowed, true);
    const third = await limiterInstance1.hit(rlKey, 3, 600);
    assert.equal(third.allowed, true);
    assert.equal(third.remaining, 0);

    // Brand-new instance (simulating process restart, empty memory Map) stays locked via Postgres.
    const limiterInstance2 = new InMemoryRateLimitService(plainDb, prodConfig);
    const fourth = await limiterInstance2.hit(rlKey, 3, 600);
    assert.equal(fourth.allowed, false, 'rate limit lock must persist across process restart via PostgreSQL');
    assert.equal(fourth.remaining, 0);
    assert.ok(fourth.retryAfterSeconds > 0);
    await limiterInstance2.reset(rlKey);
    const limiterInstance3 = new InMemoryRateLimitService(plainDb, prodConfig);
    assert.equal((await limiterInstance3.hit(rlKey, 3, 600)).allowed, true, 'reset clears persisted PG bucket');

    // 12a. Real runtime solo-admin check: single active admin only.
    const soleAdminAuth = { userId: 1, role: 'admin', tenantId: 't1', accountId: 'a1' } as never;
    const cashierAuth = { userId: 3, role: 'cashier', tenantId: 't1', accountId: 'a1' } as never;
    assert.equal(await isSoloAdminOverride(assertDb, 't1', soleAdminAuth), true, 'sole active admin allowed');
    assert.equal(await isSoloAdminOverride(assertDb, 't1', cashierAuth), false, 'non-admin refused');
    // Inactive second admin + other-tenant admin do not block the sole admin.
    await pg.query(
      `INSERT INTO users (id, tenant_id, account_id, username, role, is_active)
       VALUES (2, 't1', 'a1', 'admin2', 'admin', false), (9, 't2', 'a2', 'other', 'admin', true)`,
    );
    assert.equal(await isSoloAdminOverride(assertDb, 't1', soleAdminAuth), true, 'inactive/other-tenant ignored');
    // Activating a second admin in the same tenant MUST block solo override.
    await pg.query(`UPDATE users SET is_active = true WHERE id = 2`);
    assert.equal(
      await isSoloAdminOverride(assertDb, 't1', soleAdminAuth),
      false,
      'solo override MUST be refused when another active admin exists in the tenant',
    );
    const approvalWf = read('backend/src/modules/approvals/approval-workflow.service.ts');
    assert.ok(approvalWf.includes("from '../../common/utils/manager-approval'"));
    assert.ok(!approvalWf.includes('private async isSoloAdminOverride'));
  } finally {
    await assertDb.destroy();
  }

  // 3. nginx security headers + subdomains config + index.html CSP compatibility.
  const headers = read('deploy/nginx/security-headers.conf');
  assert.equal(read('frontend/security-headers.conf'), headers, 'frontend/security-headers.conf must stay synced');
  for (const needle of [
    'Strict-Transport-Security',
    'cdn.jsdelivr.net',
    'blob:',
    'wasm-unsafe-eval',
    'https://fonts.googleapis.com',
    'https://fonts.gstatic.com',
    'camera=(self), geolocation=(self), microphone=()',
  ]) {
    assert.ok(headers.includes(needle), `security-headers.conf must allow ${needle}`);
  }
  const indexHtml = read('frontend/index.html');
  assert.ok(!/\bonload\s*=/i.test(indexHtml), 'frontend/index.html must not rely on inline onload handler under CSP');
  const subdomainsConf = read('deploy/nginx/zsystemai-subdomains.conf');
  assert.ok(subdomainsConf.includes('client_max_body_size 512m;'), 'subdomains config must preserve 512m transfer cap');
  assert.ok(
    subdomainsConf.includes('(?!(?:app|www|api|admin|staging|'),
    'storefront wildcard regex must exclude reserved platform subdomains',
  );
  for (const block of subdomainsConf.match(/location\s+[^{]+\{[^}]+\}/g) || []) {
    if (block.includes('add_header ')) {
      assert.ok(
        block.includes('include /etc/nginx/snippets/zs-security-headers.conf;'),
        `every nginx location with add_header must re-include zs-security-headers.conf:\n${block}`,
      );
    }
    assert.ok(
      (block.match(/proxy_set_header\s+X-Forwarded-Host\b/g) || []).length <= 1,
      `no duplicate X-Forwarded-Host header in location:\n${block}`,
    );
  }

  // 4. Desktop keygen: refuses a private key inside the repo, writes the
  // private key only outside it and only the public key into the repo file.
  assert.ok(read('.gitignore').includes('*.pem') && read('.gitignore').includes('*.key'));
  const tmp = mkdtempSync(join(tmpdir(), 'zs-keygen-'));
  try {
    const keygenUrl = pathToFileURL(join(root, 'tools/activation-studio/keygen.mjs')).href;
    const script = `
      import { generateActivationKeypair } from ${JSON.stringify(keygenUrl)};
      const r = generateActivationKeypair({
        privateOut: ${JSON.stringify(join(tmp, 'activation-private.pem'))},
        publicKeyFile: ${JSON.stringify(join(tmp, 'activation-public-key.ts'))},
      });
      console.log(r.privatePath);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.ok(readFileSync(join(tmp, 'activation-private.pem'), 'utf8').includes('PRIVATE KEY'));
    const publicFile = readFileSync(join(tmp, 'activation-public-key.ts'), 'utf8');
    assert.ok(publicFile.includes('BEGIN PUBLIC KEY'));
    assert.ok(!publicFile.includes('PRIVATE KEY'), 'public file must never carry the private key');

    // Both generators must refuse a private key path inside the repo, before
    // writing anything. Public key outputs always point at the temp folder.
    const refusal = `
      import assert from 'node:assert/strict';
      import { existsSync } from 'node:fs';
      import { join } from 'node:path';
      import { generateActivationKeypair, generateEncryptedKeypair } from ${JSON.stringify(keygenUrl)};
      const tmp = ${JSON.stringify(tmp)};
      const probe = 'zs-refusal-probe-' + process.pid;
      const publicKeyFile = join(tmp, 'refused-public-key.ts');
      const electronPublicKeyFile = join(tmp, 'refused-public-key.cjs');
      // A temp stand-in repo, then the default root (this repository).
      const cases = [
        { repoRoot: join(tmp, 'repo'), dir: join(tmp, 'repo', probe) },
        { repoRoot: undefined, dir: join(${JSON.stringify(root)}, probe) },
      ];
      for (const { repoRoot, dir } of cases) {
        const privateOut = join(dir, 'activation-private.pem');
        const options = { privateOut, publicKeyFile, electronPublicKeyFile, repoRoot };
        for (const generate of [
          () => generateActivationKeypair(options),
          () => generateEncryptedKeypair({ ...options, passphrase: 'spec-only-passphrase' }),
        ]) {
          assert.throws(generate, /ممنوع حفظ المفتاح الخاص داخل مجلد المشروع/);
          assert.ok(!existsSync(dir), 'refused private key path must not be created');
          assert.ok(!existsSync(publicKeyFile) && !existsSync(electronPublicKeyFile));
        }
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', refusal], { encoding: 'utf8' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 5. OFFLINE.md states the architectural truth, no roadmap matrix.
  const offline = read('OFFLINE.md');
  assert.ok(offline.includes('SELF_CONTAINED') && offline.includes('every enabled module works offline'));
  assert.ok(offline.includes('CLOUD_SAAS') && offline.includes('POS') && offline.includes('Van rep'));
  assert.ok(!offline.includes('Capability Matrix'), 'misleading roadmap matrix must stay removed');

  // 6. Orphan-spec census (shrink-only).
  const critical = new Set((JSON.parse(read('backend/scripts/critical-specs.json')) as { specs: string[] }).specs);
  const infra = new Set((JSON.parse(read('backend/scripts/infra-specs.json')) as { specs: string[] }).specs);
  const allSpecs: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(join(root, 'backend', dir), { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), `${rel}/`);
      else if (entry.name.endsWith('.spec.ts')) allSpecs.push(rel);
    }
  };
  walk('test', 'test/');
  walk('src', 'src/');
  const orphans = allSpecs.filter((s) => !critical.has(s) && !infra.has(s));
  assert.ok(orphans.length <= 368, `orphan specs must only shrink (got ${orphans.length})`);
  assert.ok(critical.has('test/critical/closure-pack-2026-12-20.spec.ts'), 'this spec must be wired into CI');

  // 7. PR governance is documented.
  const contributing = read('CONTRIBUTING.md');
  assert.ok(contributing.includes('pull') && contributing.includes('Branch protection'));

  // 8. Pin-drift reversal ceilings.
  const beBaseline = JSON.parse(read('backend/scripts/baselines/file-size.json')) as {
    entries: Record<string, number>;
  };
  const feBaseline = JSON.parse(read('frontend/scripts/baselines/file-size.json')) as {
    entries: Record<string, number>;
  };
  const giant = Object.keys(beBaseline.entries).length + Object.keys(feBaseline.entries).length;
  assert.ok(giant <= 32, `giant-file baseline must stay <= 32 (got ${giant})`);

  // 9. Idempotency census over money/van controllers.
  const exceptions: Record<string, string> = {
    'src/modules/delivery-reps/driver-portal.controller.ts':
      'settle carries a service-level idempotency key; login/change-pin are auth, not money',
    'src/modules/delivery-reps/van-sales.controller.ts':
      'field sale/collection/return/requisition dedupe on stable clientTxId; settle takes the header key in the slice',
    'src/modules/sales/controllers/delivery-aggregators.controller.ts': 'aggregator config CRUD, no money posting',
    'src/modules/sales/controllers/kds.controller.ts': 'kitchen display state transitions, state-guarded',
    'src/modules/sales/controllers/kitchen-printers.controller.ts': 'printer config CRUD, no money posting',
    'src/modules/sales/controllers/price-lists.controller.ts': 'price-list config CRUD, no money posting',
    'src/modules/sales/controllers/restaurant-advanced-fnb.controller.ts':
      'table/order state transitions, state-guarded',
    'src/modules/sales/controllers/restaurant-food-waste.controller.ts': 'waste records, no treasury posting',
    'src/modules/sales/controllers/table-reservations.controller.ts': 'reservation state, no money posting',
    'src/modules/sales/controllers/table-service-calls.controller.ts': 'service-call state, no money posting',
    'src/modules/treasury/treasury.controller.ts':
      'mandatory body requestKey with unique (tenant, request_key) dedupe; cancel is marker-guarded',
    'src/modules/purchases/controllers/purchase-rfqs.controller.ts': 'RFQ documents, no money posting',
    'src/modules/inventory/controllers/quality-assurance.controller.ts': 'QA records, no money posting',
    'src/modules/inventory/controllers/reordering-rules.controller.ts': 'reorder-rule config CRUD',
    'src/modules/inventory/controllers/warehouse-bins.controller.ts': 'bin config CRUD',
    'src/modules/inventory/controllers/warehouse-packages.controller.ts': 'package records, sequence-numbered',
  };
  const moneyModules = [
    'delivery-reps',
    'sales',
    'returns',
    'treasury',
    'cash-drawer',
    'purchases',
    'accounting',
    'inventory',
    'services',
  ];
  const uncovered: string[] = [];
  for (const mod of moneyModules) {
    const base = join(root, 'backend', 'src', 'modules', mod);
    const stack = [base];
    while (stack.length) {
      const dir = stack.pop() as string;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.name.endsWith('.controller.ts')) {
          const src = readFileSync(full, 'utf8');
          if (/@(Post|Put|Patch|Delete)\b/.test(src) && !src.includes('IdempotencyInterceptor')) {
            uncovered.push(
              full
                .slice(join(root, 'backend').length + 1)
                .split('\\')
                .join('/'),
            );
          }
        }
      }
    }
  }
  assert.deepEqual(
    uncovered.sort(),
    Object.keys(exceptions).sort(),
    'a new mutating money/van controller needs the interceptor or a documented exception here',
  );

  // 10a. SSRF DNS pinning + real DNS Rebinding defence (public -> private/metadata flip).
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`host=${req.headers.host}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    let lookups = 0;
    const svc = new SafeOutboundNetworkService(async () => {
      lookups += 1;
      return [{ address: '127.0.0.1', family: 4 }];
    });
    const res = await svc.fetchSafeOutbound(
      `http://pinned.local:${address.port}/probe`,
      { method: 'GET' },
      { allowLan: true },
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), `host=pinned.local:${address.port}`);
    assert.ok(lookups >= 1, 'pinned fetch must resolve through the validated lookup');
    await assert.rejects(() => svc.assertSafeOutboundHost('169.254.169.254', { allowLan: true }), /metadata/);

    // Rebinding case 1 (early flip: lookup #1 public -> lookup #2 loopback 127.0.0.1).
    let rebindCalls1 = 0;
    const rebindSvc1 = new SafeOutboundNetworkService(async () => {
      rebindCalls1 += 1;
      return rebindCalls1 === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
    });
    await assert.rejects(
      () =>
        rebindSvc1.fetchSafeOutbound('https://rebind.example.com/hook', { method: 'GET' }, { appMode: 'CLOUD_SAAS' }),
      /blocked/,
      'DNS rebinding from public IP to loopback must be blocked before connect',
    );

    // Rebinding case 2 (late flip on pin lookup: #1 & #2 public -> #3 IMDS 169.254.169.254).
    let rebindCalls2 = 0;
    const rebindSvc2 = new SafeOutboundNetworkService(async () => {
      rebindCalls2 += 1;
      return rebindCalls2 <= 2
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    });
    await assert.rejects(
      () =>
        rebindSvc2.fetchSafeOutbound(
          'https://rebind-imds.example.com/hook',
          { method: 'GET' },
          { appMode: 'CLOUD_SAAS' },
        ),
      /blocked|metadata/,
      'late DNS rebinding to cloud metadata must be blocked before connect',
    );
  } finally {
    server.close();
  }

  // 10b. XSS ceiling after the maritime migration.
  const xss = read('frontend/src/shared/utils/frontend-xss-sinks.spec.ts');
  const ceiling = Number(xss.match(/ALLOWLIST_CEILING = (\d+)/)?.[1]);
  assert.ok(ceiling <= 26, `XSS sink ceiling must stay <= 26 (got ${ceiling})`);

  // 11a. DTO pins: zero convertible sites; the 15 exclusions are documented.
  const dto = read('backend/scripts/dto-coverage-check.mjs');
  assert.ok(dto.includes('const PINNED_COUNT = 15;'));
  assert.equal((dto.match(/reason:/g) || []).length >= 15, true);

  // 11b. Pack-5 behaviour: 3dp KWD money, discount+tax redistribution, UOM, FX.
  assert.equal(currencyMoneyDigits('KWD'), 3);
  assert.equal(currencyMoneyDigits('EGP'), 2);
  assert.equal(roundMoney(1.2345, 3), 1.235);
  const allocated = allocateInvoiceDiscount({
    lines: [
      { lineTotal: 60, qty: 1 },
      { lineTotal: 40, qty: 1 },
    ],
    invoiceDiscount: 10,
    invoiceTax: 12.6,
    pricesIncludeTax: false,
    digits: 2,
  });
  const allocatedDiscount = allocated.reduce((sum, line) => sum + line.allocatedDiscount, 0);
  assert.ok(Math.abs(allocatedDiscount - 10) < 0.001, `discount shares must sum to 10 (got ${allocatedDiscount})`);
  assert.equal(convertToBase(2, { name: 'carton', multiplier: 12, isWeight: false }), 24);
  assert.equal(convertToBase(1.5, { name: 'sack', multiplier: 2.5, isWeight: true }), 3.75);
  assert.throws(() => convertToBase(0.3333, { name: 'carton', multiplier: 12, isWeight: false }));
  assert.throws(() => assertIntegerMultipliersForDiscrete('piece', [{ name: 'carton', multiplier: 12.5 }]));
  const fakeDb = {
    selectFrom(table: string) {
      const chain = {
        select: () => chain,
        where: () => chain,
        executeTakeFirst: async () => (table === 'settings' ? { value: '"EGP"' } : { exchange_rate: 48.5 }),
        execute: async () => [{ currency_code: 'EGP', exchange_rate: 1 }],
      };
      return chain;
    },
  } as never;
  assert.equal(await resolveFxRate(fakeDb, 't1', 'EGP'), 1);
  assert.equal(await resolveFxRate(fakeDb, 't1', 'USD', { suppliedRate: 50 }), 50);
  assert.equal(await resolveFxRate(fakeDb, 't1', 'USD'), 48.5);
  await assert.rejects(() => resolveFxRate(fakeDb, 't1', 'USD', { suppliedRate: -1 }));
  await assert.rejects(() => resolveFxRate(fakeDb, 't1', 'USD', { suppliedRate: 50, asOf: new Date() }));

  // 11c. Perf baseline script exists and covers the bundle budget.
  const perf = read('scripts/perf-baseline.mjs');
  assert.ok(perf.includes('qa:perf:dist') || perf.includes('perf-budget'));
  assert.ok(perf.includes('/api/health/ready'));

  // 12b. zs-eta-signer fail-closed (Program.cs + server.js runtime pairingOk + frontend header).
  assert.ok(read('tools/zs-eta-signer/README.md').includes('REBUILD REQUIRED BEFORE SHIPPING'));
  const programCs = read('tools/zs-eta-signer/Program.cs');
  assert.ok(programCs.includes('ZS_ETA_PAIRING_TOKEN'));
  assert.ok(programCs.includes('if (string.IsNullOrEmpty(expected)) return false;'), 'Program.cs must fail closed');
  const serverJs = read('tools/zs-eta-signer/server.js');
  const pairingFnMatch = serverJs.match(/function pairingOk\(req\) \{[\s\S]*?\n\}/);
  assert.ok(pairingFnMatch, 'server.js must define pairingOk');
  const runPairingOk = (envToken: string | undefined, headerToken: string | undefined): boolean => {
    const sandbox = {
      crypto,
      Buffer,
      process: { env: envToken === undefined ? {} : { ZS_ETA_PAIRING_TOKEN: envToken } },
    };
    const fn = vm.runInNewContext(`(${pairingFnMatch[0]})`, sandbox) as (req: {
      headers: Record<string, string | undefined>;
    }) => boolean;
    return fn({ headers: { 'x-zs-pairing-token': headerToken } });
  };
  assert.equal(runPairingOk(undefined, 'anything'), false, 'server.js must fail closed when token unset');
  assert.equal(runPairingOk('   ', '   '), false, 'server.js must fail closed when token blank');
  assert.equal(runPairingOk('secret-123', 'wrong'), false, 'server.js must reject wrong token');
  assert.equal(runPairingOk('secret-123', 'سري-123456'), false, 'server.js must handle UTF-8 byte lengths safely');
  assert.equal(runPairingOk('secret-123', 'secret-123'), true, 'server.js must accept exact token');
  assert.ok(
    read('frontend/src/features/tax-integration/components/EtaTokenSignerModal.tsx').includes("'X-ZS-Pairing-Token'"),
    'EtaTokenSignerModal must send X-ZS-Pairing-Token header',
  );

  console.log('closure-pack-2026-12-20 checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
