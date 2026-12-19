import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { UnauthorizedException } from '@nestjs/common';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { up as runOwnerAlertsMigration } from '../../src/database/migrations/2040000000358_owner_alerts_foundation';
import { up as runOwnerAlertsPhase2Migration } from '../../src/database/migrations/2040000000359_owner_alerts_phase2';
import { up as runOwnerAlertsSmartStockMigration } from '../../src/database/migrations/2040000000360_owner_alerts_smart_stock';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import type { AuditService } from '../../src/core/audit/audit.service';
import type { AuthCacheService } from '../../src/core/auth/services/auth-cache.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { OwnerAlertSettingsCacheService } from '../../src/core/owner-alerts/services/owner-alert-settings-cache.service';
import { OwnerAlertVelocityService } from '../../src/core/owner-alerts/services/owner-alert-velocity.service';
import { OwnerAlertTelegramClientService } from '../../src/core/owner-alerts/services/owner-alert-telegram-client.service';
import { OwnerAlertEmitterService } from '../../src/core/owner-alerts/services/owner-alert-emitter.service';
import { OwnerAlertManagementService } from '../../src/core/owner-alerts/services/owner-alert-management.service';
import { OwnerAlertWebhookService } from '../../src/core/owner-alerts/services/owner-alert-webhook.service';
import { OwnerAlertOutboxWorkerService } from '../../src/core/owner-alerts/services/owner-alert-outbox-worker.service';
import {
  OwnerAlertPresetService,
  SILENT_PRESET_FORBIDDEN_PERMS,
} from '../../src/core/owner-alerts/services/owner-alert-preset.service';

async function buildHarness() {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  await pg.exec(`
    CREATE TABLE tenants (
      id text PRIMARY KEY,
      slug text,
      business_name text,
      currency_code text DEFAULT 'EGP',
      timezone text DEFAULT 'Africa/Cairo',
      status text DEFAULT 'active',
      trial_ends_at timestamptz,
      plan_id text,
      extra_features jsonb DEFAULT '["ownerAlerts"]'::jsonb,
      activity_type text
    );
    CREATE TABLE tenant_subscriptions (id bigserial PRIMARY KEY, tenant_id text, status text, ends_at timestamptz, grace_ends_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE plan_features (plan_id text, feature_code text);
    CREATE TABLE tenant_feature_overrides (tenant_id text, feature_code text, granted boolean);
    CREATE TABLE settings (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      key text NOT NULL,
      value text NOT NULL,
      UNIQUE (tenant_id, key)
    );
    CREATE TABLE users (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      username text NOT NULL,
      role text NOT NULL,
      is_active boolean NOT NULL DEFAULT TRUE,
      permissions_json text DEFAULT '[]'
    );
    CREATE TABLE cashier_shifts (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      opened_by bigint NOT NULL,
      status text NOT NULL DEFAULT 'open'
    );
    CREATE TABLE tx_probe (
      id bigserial PRIMARY KEY,
      note text NOT NULL
    );
  `);

  await runOwnerAlertsMigration(db as unknown as Kysely<any>);
  await runOwnerAlertsPhase2Migration(db as unknown as Kysely<any>);
  await runOwnerAlertsSmartStockMigration(db as unknown as Kysely<any>);

  await pg.exec(`
    INSERT INTO tenants (id, slug, business_name, currency_code, timezone)
    VALUES
      ('t1', 'shop-one', 'متجر الاختبار', 'EGP', 'Africa/Cairo'),
      ('t2', 'shop-two', 'متجر فارغ', 'EGP', 'Africa/Cairo');
    INSERT INTO tenant_subscriptions (tenant_id, status, ends_at) VALUES ('t1', 'active', NOW() + INTERVAL '30 days'), ('t2', 'active', NOW() + INTERVAL '30 days');

    INSERT INTO settings (tenant_id, account_id, key, value)
    VALUES
      ('t1', 'a1', 'posMaxDiscountThresholdEnabled', 'true'),
      ('t1', 'a1', 'posMaxDiscountThresholdType', '"percentage"'),
      ('t1', 'a1', 'posMaxDiscountThresholdValue', '15'),
      ('t1', 'a1', 'posLargeCashRefundThreshold', '500');

    INSERT INTO users (id, tenant_id, account_id, username, role, is_active, permissions_json)
    VALUES
      (1, 't1', 'a1', 'owner_admin', 'admin', TRUE, '["settings","sales"]'),
      (2, 't1', 'a1', 'cashier_ali', 'cashier', TRUE, '["sales","pos"]');
  `);

  const auditLogs: Array<{ action: string; detail: string }> = [];
  const auditMock = {
    log: async (action: string, detail: string) => {
      auditLogs.push({ action, detail });
    },
  } as unknown as AuditService;

  const invalidatedUserIds: number[] = [];
  const authCacheMock = {
    invalidateUserSessions: (userId: number) => {
      invalidatedUserIds.push(userId);
    },
  } as unknown as AuthCacheService;

  const txHelper = new TransactionHelper();
  const settingsCache = new OwnerAlertSettingsCacheService(db);
  const velocity = new OwnerAlertVelocityService();
  const telegramClient = new OwnerAlertTelegramClientService();
  const emitter = new OwnerAlertEmitterService(db, settingsCache, velocity);
  const management = new OwnerAlertManagementService(db, txHelper, auditMock, settingsCache, emitter, telegramClient);
  const webhook = new OwnerAlertWebhookService(db, telegramClient, settingsCache);
  const worker = new OwnerAlertOutboxWorkerService(db, telegramClient, settingsCache);
  const preset = new OwnerAlertPresetService(
    db,
    txHelper,
    auditMock,
    authCacheMock,
    management,
    settingsCache,
    emitter,
  );

  const authT1: AuthContext = {
    sessionId: 'sess-t1',
    userId: 1,
    username: 'owner_admin',
    role: 'admin',
    permissions: ['settings', 'sales'],
    tenantId: 't1',
    accountId: 'a1',
  };
  const authT2: AuthContext = {
    sessionId: 'sess-t2',
    userId: 9,
    username: 'owner_t2',
    role: 'admin',
    permissions: ['settings'],
    tenantId: 't2',
    accountId: 'a2',
  };

  return {
    pg,
    db,
    settingsCache,
    velocity,
    telegramClient,
    emitter,
    management,
    webhook,
    worker,
    preset,
    authT1,
    authT2,
    auditLogs,
    invalidatedUserIds,
  };
}

async function run(): Promise<void> {
  const prevAppMode = process.env.APP_MODE;
  const prevElectron = process.env.IS_ELECTRON;
  const prevBotToken = process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN;
  const prevBotUser = process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME;
  const prevWebhookSecret = process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET;
  const origFetch = globalThis.fetch;

  process.env.APP_MODE = 'CLOUD_SAAS';
  delete process.env.IS_ELECTRON;
  process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN = '123456789:TEST_OWNER_ALERTS_BOT_TOKEN_XYZ';
  process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME = 'ZSystemsOwnerTestBot';
  process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET = 'super-secret-webhook-token-2026';

  const sentMessages: Array<{ chatId: string; text: string }> = [];
  let fetchMode: 'ok' | '403_for_chat2' | '429' | '500' = 'ok';

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as { chat_id?: string; text?: string };
    const chatId = String(body.chat_id || '');
    sentMessages.push({ chatId, text: String(body.text || '') });

    if (fetchMode === '403_for_chat2' && chatId === '200200') {
      return {
        ok: false,
        status: 403,
        json: async () => ({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
      } as unknown as Response;
    }
    if (fetchMode === '429') {
      return {
        ok: false,
        status: 429,
        json: async () => ({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 30',
          parameters: { retry_after: 30 },
        }),
      } as unknown as Response;
    }
    if (fetchMode === '500') {
      return {
        ok: false,
        status: 500,
        json: async () => ({ ok: false, error_code: 500, description: 'Telegram upstream outage' }),
      } as unknown as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 999 } }),
    } as unknown as Response;
  }) as typeof fetch;

  const h = await buildHarness();

  try {
    // -------------------------------------------------------------------------
    // 1. Deep-link token creation (SHA-256 only in DB) + Webhook linking flow
    // -------------------------------------------------------------------------
    const link1 = await h.management.createLinkToken({ label: 'هاتف المالك الأساسي' }, h.authT1);
    const rawToken1 = String(link1.deepLinkUrl).split('start=link_')[1];
    assert.ok(rawToken1 && rawToken1.length >= 20, 'Deep link must include strong raw token');

    const storedPending = await h.db
      .selectFrom('owner_alert_recipients')
      .select(['id', 'link_token_hash', 'status'])
      .where('tenant_id', '=', 't1')
      .executeTakeFirstOrThrow();
    assert.equal(storedPending.status, 'pending_link');
    assert.ok(
      storedPending.link_token_hash && storedPending.link_token_hash !== rawToken1,
      'DB must store SHA-256 hash only',
    );
    assert.equal(storedPending.link_token_hash.length, 64);

    // Invalid webhook secret MUST reject with 401
    await assert.rejects(
      () =>
        h.webhook.handleTelegramUpdate('wrong-secret', {
          message: { text: `/start link_${rawToken1}`, chat: { id: 100100 } },
        }),
      UnauthorizedException,
    );

    // Plain /start without link token (user discovered bot via search) MUST send Arabic welcome pointing to Settings -> رادار المالك
    const beforeWelcomeCount = sentMessages.length;
    const welcomeRes = await h.webhook.handleTelegramUpdate('super-secret-webhook-token-2026', {
      update_id: 99,
      message: { text: '/start', chat: { id: 777001, first_name: 'زائر' } },
    });
    assert.equal(welcomeRes.ok, true);
    assert.equal(welcomeRes.action, 'welcome_sent');
    assert.equal(sentMessages.length, beforeWelcomeCount + 1);
    assert.equal(sentMessages[sentMessages.length - 1].chatId, '777001');
    assert.ok(sentMessages[sentMessages.length - 1].text.includes('رادار المالك'));
    assert.ok(sentMessages[sentMessages.length - 1].text.includes('الإعدادات ← رادار المالك'));

    // Valid secret + /start link_<token> links recipient #1 and auto-enables settings
    const res1 = await h.webhook.handleTelegramUpdate('super-secret-webhook-token-2026', {
      update_id: 1,
      message: {
        text: `/start link_${rawToken1}`,
        chat: { id: 100100, username: 'owner_one', first_name: 'محمود' },
        from: { username: 'owner_one', first_name: 'محمود' },
      },
      extra_unknown_telegram_field: { should_passthrough: true },
    });
    assert.equal(res1.action, 'linked');

    // Reusing the same token MUST fail safely (expired_or_invalid) with 200-style ok:true
    const replayRes = await h.webhook.handleTelegramUpdate('super-secret-webhook-token-2026', {
      update_id: 2,
      message: { text: `/start link_${rawToken1}`, chat: { id: 999999 } },
    });
    assert.equal(replayRes.action, 'expired_or_invalid');

    // Link a 2nd active recipient for fan-out testing
    const link2 = await h.management.createLinkToken({ label: 'هاتف الشريك' }, h.authT1);
    const rawToken2 = String(link2.deepLinkUrl).split('start=link_')[1];
    const res2 = await h.webhook.handleTelegramUpdate('super-secret-webhook-token-2026', {
      update_id: 3,
      message: { text: `/start link_${rawToken2}`, chat: { id: 200200, first_name: 'شريك' } },
    });
    assert.equal(res2.action, 'linked');

    // -------------------------------------------------------------------------
    // 2. Transaction Rollback Atomicity (0 phantom rows if sale/cancel rolls back)
    // -------------------------------------------------------------------------
    await assert.rejects(async () => {
      await h.db.transaction().execute(async (trx) => {
        await h.emitter.enqueueSaleCancelled(trx, {
          tenantId: 't1',
          accountId: 'a1',
          saleId: 501,
          docNo: 'INV-ROLLBACK',
          total: 900,
          actorId: 1,
          actorName: 'owner_admin',
          reason: 'rollback test',
          postCloseCancel: false,
        });
        throw new Error('SIMULATED_SALE_ROLLBACK');
      });
    }, /SIMULATED_SALE_ROLLBACK/);

    const afterRollbackCount = await h.db
      .selectFrom('owner_alert_outbox')
      .select(sql<number>`COUNT(*)::int`.as('c'))
      .executeTakeFirstOrThrow();
    assert.equal(afterRollbackCount.c, 0, 'Rolled-back business tx must leave 0 phantom outbox rows');

    // -------------------------------------------------------------------------
    // 3. SAVEPOINT sp_owner_alert Isolation (inner SQL error must NEVER abort outer tx)
    // -------------------------------------------------------------------------
    await h.db.transaction().execute(async (trx) => {
      await sql`INSERT INTO tx_probe (note) VALUES ('before_savepoint')`.execute(trx);
      await h.emitter.runSafelyInTransaction(trx, async () => {
        // Trigger a genuine PostgreSQL SQL error inside savepoint
        await sql`SELECT * FROM non_existent_table_for_savepoint_probe`.execute(trx);
      });
      await sql`INSERT INTO tx_probe (note) VALUES ('after_savepoint_still_alive')`.execute(trx);
    });
    const probeRows = await sql<{ note: string }>`SELECT note FROM tx_probe ORDER BY id ASC`.execute(h.db);
    assert.deepEqual(
      probeRows.rows.map((r) => r.note),
      ['before_savepoint', 'after_savepoint_still_alive'],
      'SAVEPOINT sp_owner_alert must prevent PostgreSQL 25P02 transaction abort',
    );

    // -------------------------------------------------------------------------
    // 4. Fan-out (2 recipients -> 2 rows) + Dedupe Idempotency + Threshold Check
    // -------------------------------------------------------------------------
    await h.db.transaction().execute(async (trx) => {
      await h.emitter.enqueueSaleCancelled(trx, {
        tenantId: 't1',
        accountId: 'a1',
        saleId: 601,
        docNo: 'INV-261211-0601',
        total: 1200,
        actorId: 1,
        actorName: 'owner_admin',
        reason: 'عميل غيّر رأيه',
        postCloseCancel: true,
      });
      // Duplicate call with same saleId -> ON CONFLICT DO NOTHING
      await h.emitter.enqueueSaleCancelled(trx, {
        tenantId: 't1',
        accountId: 'a1',
        saleId: 601,
        docNo: 'INV-261211-0601',
        total: 1200,
        actorId: 1,
        actorName: 'owner_admin',
        reason: 'duplicate',
        postCloseCancel: true,
      });

      // Return below default threshold (200) -> 0 rows
      await h.emitter.enqueueSaleReturn(trx, {
        tenantId: 't1',
        accountId: 'a1',
        returnId: 701,
        docNo: 'RET-261211-0701',
        saleId: 602,
        refundTotal: 150,
        refundMethod: 'cash',
        actorId: 2,
        actorName: 'cashier_ali',
      });
      // Return above default threshold (200) -> 2 rows
      await h.emitter.enqueueSaleReturn(trx, {
        tenantId: 't1',
        accountId: 'a1',
        returnId: 702,
        docNo: 'RET-261211-0702',
        saleId: 603,
        refundTotal: 250,
        refundMethod: 'cash',
        actorId: 2,
        actorName: 'cashier_ali',
      });
    });

    const outboxAfterFanout = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['id', 'event_type', 'telegram_chat_id', 'status'])
      .orderBy('id', 'asc')
      .execute();
    assert.equal(
      outboxAfterFanout.length,
      4,
      'Expected 2 cancel rows + 2 return rows (below-threshold & duplicate skipped)',
    );
    assert.equal(outboxAfterFanout.filter((r) => r.event_type === 'sale_cancelled').length, 2);
    assert.equal(outboxAfterFanout.filter((r) => r.event_type === 'return_above_threshold').length, 2);

    // -------------------------------------------------------------------------
    // 5. Outbox Worker: 200 OK, 403 blocked_by_user, 429 retry_after, dead_letter, 30d cleanup
    // -------------------------------------------------------------------------
    fetchMode = '403_for_chat2';
    const tick1 = await h.worker.processBatch();
    assert.equal(tick1.claimed, 4);
    assert.equal(tick1.sent, 2, 'Recipient 100100 should receive both alerts');
    assert.equal(tick1.blocked, 2, 'Recipient 200200 returning 403 should fail permanently');

    const r2Row = await h.db
      .selectFrom('owner_alert_recipients')
      .select(['status'])
      .where('telegram_chat_id', '=', '200200')
      .executeTakeFirstOrThrow();
    assert.equal(r2Row.status, 'blocked_by_user', '403 must automatically mark recipient as blocked_by_user');

    // Test 429 rate-limit retry_after scheduling
    await h.db
      .insertInto('owner_alert_outbox')
      .values({
        tenant_id: 't1',
        account_id: 'a1',
        recipient_id: null,
        telegram_chat_id: '100100',
        event_type: 'test_alert',
        severity: 'info',
        dedupe_key: 'rate_limit_probe:1',
        message_html: '<b>rate limit test</b>',
        payload_json: '{}',
        status: 'pending',
        attempts: 0,
        max_attempts: 2,
        next_attempt_at: new Date(Date.now() - 1000),
      })
      .execute();

    fetchMode = '429';
    const before429 = Date.now();
    const tick429 = await h.worker.processBatch();
    assert.equal(tick429.retried, 1);
    const rlRow = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['status', 'attempts', 'next_attempt_at'])
      .where('dedupe_key', '=', 'rate_limit_probe:1')
      .executeTakeFirstOrThrow();
    assert.equal(rlRow.status, 'pending');
    assert.equal(rlRow.attempts, 1);
    assert.ok(new Date(rlRow.next_attempt_at).getTime() >= before429 + 25_000, '429 must honor retry_after=30s');

    // Force due and fail with 500 -> hits max_attempts=2 -> dead_letter
    await h.db
      .updateTable('owner_alert_outbox')
      .set({ next_attempt_at: new Date(Date.now() - 1000) })
      .where('dedupe_key', '=', 'rate_limit_probe:1')
      .execute();
    fetchMode = '500';
    const tick500 = await h.worker.processBatch();
    assert.equal(tick500.deadLettered, 1);
    const dlRow = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['status'])
      .where('dedupe_key', '=', 'rate_limit_probe:1')
      .executeTakeFirstOrThrow();
    assert.equal(dlRow.status, 'dead_letter');

    // Cleanup >30d old rows
    await sql`
      UPDATE owner_alert_outbox
      SET created_at = NOW() - INTERVAL '35 days'
      WHERE dedupe_key = 'rate_limit_probe:1'
    `.execute(h.db);
    const pruned = await h.worker.cleanupOldRows(30);
    assert.equal(pruned, 1, 'Retention cleanup must delete >30d terminal rows only');

    // -------------------------------------------------------------------------
    // 6. Tamper Alert on Weakening Settings & Recipient Revoke (snapshots removed chat_id)
    // -------------------------------------------------------------------------
    fetchMode = 'ok';
    // Re-link a second active recipient (300300) so we can verify revoke notifies BOTH removed & remaining
    const link3 = await h.management.createLinkToken({ label: 'مدير فرع' }, h.authT1);
    const rawToken3 = String(link3.deepLinkUrl).split('start=link_')[1];
    await h.webhook.handleTelegramUpdate('super-secret-webhook-token-2026', {
      update_id: 4,
      message: { text: `/start link_${rawToken3}`, chat: { id: 300300, first_name: 'مدير' } },
    });

    // Weaken threshold 10% -> 25% -> must enqueue tamper alert
    const upd = await h.management.updateSettings({ manualDiscountAlertPct: 25 }, h.authT1);
    assert.equal(upd.tamperAlertQueued, true);

    const recipient3 = await h.db
      .selectFrom('owner_alert_recipients')
      .select(['id'])
      .where('telegram_chat_id', '=', '300300')
      .where('status', '=', 'active')
      .executeTakeFirstOrThrow();

    await h.management.revokeRecipient(Number(recipient3.id), h.authT1);
    const tamperRowsForRevoke = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['telegram_chat_id', 'message_html'])
      .where('event_type', '=', 'security_tamper')
      .where('dedupe_key', 'like', `tamper:revoke:${recipient3.id}:%`)
      .execute();
    const notifiedChats = tamperRowsForRevoke.map((r) => r.telegram_chat_id).sort();
    assert.deepEqual(
      notifiedChats,
      ['100100', '300300'],
      'Revoking a recipient must notify BOTH remaining active recipients and the snapshotted removed recipient',
    );

    // -------------------------------------------------------------------------
    // 7. Silent Monitoring Preset: Requires Telegram, Applies Caps + Safe Cashier Perms, 1-Click Revert
    // -------------------------------------------------------------------------
    // Tenant t2 has 0 linked Telegram recipients -> MUST reject
    await assert.rejects(
      () =>
        h.preset.applySilentMonitoringPreset(
          { discountHardCapPct: 40, cashRefundHardCap: 2000, manualDiscountAlertPct: 10, returnAlertThreshold: 200 },
          h.authT2,
        ),
      (err: unknown) => (err as { code?: string })?.code === 'SILENT_PRESET_REQUIRES_TELEGRAM',
    );

    // Apply preset on t1 with optional safe cashier operational perms
    const applied = await h.preset.applySilentMonitoringPreset(
      {
        discountHardCapPct: 40,
        cashRefundHardCap: 2000,
        manualDiscountAlertPct: 10,
        returnAlertThreshold: 200,
        grantSafeCashierOperationalPerms: true,
      },
      h.authT1,
    );
    assert.equal(applied.presetActive, true);
    assert.equal(applied.updatedCashiersCount, 1);
    assert.ok(h.invalidatedUserIds.includes(2), 'Must invalidate updated cashier session cache');

    const gatesAfterApply = await h.management.readPosBlockingGates('t1');
    assert.equal(gatesAfterApply.posMaxDiscountThresholdEnabled, true);
    assert.equal(gatesAfterApply.posMaxDiscountThresholdValue, 40);
    assert.equal(gatesAfterApply.posLargeCashRefundThreshold, 2000);

    const cashierRow = await h.db
      .selectFrom('users')
      .select(['permissions_json'])
      .where('id', '=', 2)
      .executeTakeFirstOrThrow();
    const cashierPerms = JSON.parse(String(cashierRow.permissions_json)) as string[];
    assert.ok(cashierPerms.includes('canDiscount'));
    assert.ok(cashierPerms.includes('canEditPrice'));
    assert.ok(cashierPerms.includes('returns'));
    for (const forbidden of SILENT_PRESET_FORBIDDEN_PERMS) {
      assert.ok(!cashierPerms.includes(forbidden), `Silent preset must NEVER grant forbidden perm ${forbidden}`);
    }

    // Revert preset -> restores original Hard Caps (15% / 500) and soft alert threshold (25% before apply)
    const reverted = await h.preset.revertSilentMonitoringPreset(h.authT1);
    assert.equal(reverted.presetActive, false);
    const gatesAfterRevert = await h.management.readPosBlockingGates('t1');
    assert.equal(gatesAfterRevert.posMaxDiscountThresholdValue, 15);
    assert.equal(gatesAfterRevert.posLargeCashRefundThreshold, 500);
    const settingsAfterRevert = await h.settingsCache.getTenantBundle('t1', h.db, { bypassCache: true });
    assert.equal(settingsAfterRevert.settings.silentMonitoringPresetActive, false);
    assert.equal(settingsAfterRevert.settings.manualDiscountAlertPct, 25);

    console.log('owner-alerts-outbox.spec.ts: PASS');
  } finally {
    globalThis.fetch = origFetch;
    if (prevAppMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = prevAppMode;
    if (prevElectron === undefined) delete process.env.IS_ELECTRON;
    else process.env.IS_ELECTRON = prevElectron;
    if (prevBotToken === undefined) delete process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN;
    else process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN = prevBotToken;
    if (prevBotUser === undefined) delete process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME;
    else process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME = prevBotUser;
    if (prevWebhookSecret === undefined) delete process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET;
    else process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET = prevWebhookSecret;
    await h.db.destroy();
  }
}

run().catch((err) => {
  console.error('owner-alerts-outbox.spec.ts: FAIL', err);
  process.exit(1);
});
