import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { up as runMigration358 } from '../../src/database/migrations/2040000000358_owner_alerts_foundation';
import { up as runMigration359 } from '../../src/database/migrations/2040000000359_owner_alerts_phase2';
import { up as runMigration360 } from '../../src/database/migrations/2040000000360_owner_alerts_smart_stock';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import type { AuditService } from '../../src/core/audit/audit.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { AppError } from '../../src/common/errors/app-error';
import { OwnerAlertSettingsCacheService } from '../../src/core/owner-alerts/services/owner-alert-settings-cache.service';
import { OwnerAlertVelocityService } from '../../src/core/owner-alerts/services/owner-alert-velocity.service';
import { OwnerAlertTelegramClientService } from '../../src/core/owner-alerts/services/owner-alert-telegram-client.service';
import { OwnerAlertEmitterService } from '../../src/core/owner-alerts/services/owner-alert-emitter.service';
import { OwnerAlertManagementService } from '../../src/core/owner-alerts/services/owner-alert-management.service';
import { OwnerAlertQueryCacheService } from '../../src/core/owner-alerts/services/owner-alert-query-cache.service';
import { OwnerAlertQueriesService } from '../../src/core/owner-alerts/services/owner-alert-queries.service';
import { OwnerAlertReportQueriesService } from '../../src/core/owner-alerts/services/owner-alert-report-queries.service';
import { OwnerAlertWebhookService } from '../../src/core/owner-alerts/services/owner-alert-webhook.service';
import { OwnerAlertSchedulerService } from '../../src/core/owner-alerts/services/owner-alert-scheduler.service';
import {
  TG_BTN_CASH_SHIFT,
  TG_BTN_CREDIT_SUPPLIERS,
  TG_BTN_MY_PREFS,
  TG_BTN_RADAR_TODAY,
  TG_BTN_SALES_TODAY,
  TG_BTN_STOCK_LOW,
  TG_BTN_SWITCH_BRANCH,
} from '../../src/core/owner-alerts/engines/owner-alert-telegram-ui.engine';

interface TelegramCall {
  method: string;
  body: Record<string, unknown>;
}

async function buildHarness() {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  await pg.exec(`
    CREATE TABLE tenants (
      id text PRIMARY KEY,
      slug text,
      business_name text,
      status text DEFAULT 'active', trial_ends_at timestamptz, plan_id text, extra_features jsonb DEFAULT '["ownerAlerts"]'::jsonb, activity_type text
    );
    CREATE TABLE tenant_subscriptions (id bigserial PRIMARY KEY, tenant_id text, status text, ends_at timestamptz, grace_ends_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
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
      is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE cashier_shifts (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      opened_by bigint NOT NULL,
      opening_cash numeric(14,3) DEFAULT 0,
      status text NOT NULL DEFAULT 'open',
      variance numeric(14,3) DEFAULT 0,
      closed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE sales (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      payment_type text NOT NULL DEFAULT 'cash',
      payment_channel text NOT NULL DEFAULT 'cash',
      subtotal numeric(14,3) NOT NULL DEFAULT 0,
      discount numeric(14,3) NOT NULL DEFAULT 0,
      total numeric(14,3) NOT NULL DEFAULT 0,
      paid_amount numeric(14,3) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'posted',
      created_by bigint NULL,
      cancelled_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE sale_payments (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      sale_id bigint NOT NULL,
      payment_channel text NOT NULL,
      amount numeric(14,3) NOT NULL DEFAULT 0,
      applied_amount numeric(14,3) NULL
    );
    CREATE TABLE sale_items (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      sale_id bigint NOT NULL,
      product_id bigint NULL,
      product_name text NOT NULL,
      qty numeric(14,3) NOT NULL DEFAULT 1,
      cost_price numeric(14,3) NOT NULL DEFAULT 0,
      line_total numeric(14,3) NOT NULL DEFAULT 0,
      net_line_total numeric(14,3) NULL
    );
    CREATE TABLE return_documents (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      return_type text NOT NULL DEFAULT 'sale',
      refund_method text NOT NULL DEFAULT 'cash',
      total numeric(14,3) NOT NULL DEFAULT 0,
      created_by bigint NULL,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE expenses (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      amount numeric(14,3) NOT NULL DEFAULT 0,
      cash_source text NULL DEFAULT 'cash_drawer',
      created_by bigint NULL,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE products (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      item_type text NOT NULL DEFAULT 'product',
      stock_qty numeric(14,3) NOT NULL DEFAULT 0,
      min_stock_qty numeric(14,3) NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      product_id bigint NOT NULL,
      before_qty numeric(14,3) NOT NULL DEFAULT 0,
      after_qty numeric(14,3) NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE customers (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      balance numeric(14,3) NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT TRUE, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
    CREATE TABLE supplier_payment_schedules (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      due_date text NOT NULL,
      amount numeric(14,3) NOT NULL DEFAULT 0,
      paid_amount numeric(14,3) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'pending'
    );
  `);

  await runMigration358(db as unknown as Kysely<any>);
  await runMigration359(db as unknown as Kysely<any>);
  await runMigration360(db as unknown as Kysely<any>);

  await pg.exec(`
    INSERT INTO tenants (id, slug, business_name) VALUES
      ('t1', 'branch-1', 'فرع المعادي'),
      ('t2', 'branch-2', 'فرع مدينة نصر');
    INSERT INTO tenant_subscriptions (tenant_id, status, ends_at) VALUES ('t1', 'active', NOW() + INTERVAL '30 days'), ('t2', 'active', NOW() + INTERVAL '30 days');
    INSERT INTO settings (tenant_id, account_id, key, value) VALUES
      ('t1', 'a1', 'currency', '"EGP"'),
      ('t1', 'a1', 'timezone', '"Africa/Cairo"'),
      ('t2', 'a2', 'currency', '"EGP"'),
      ('t2', 'a2', 'timezone', '"Africa/Cairo"');
    INSERT INTO users (id, tenant_id, account_id, username, role) VALUES
      (1, 't1', 'a1', 'owner_admin', 'admin'),
      (2, 't1', 'a1', 'cashier_omar', 'cashier'),
      (3, 't2', 'a2', 'owner_t2', 'admin');
  `);

  const auditMock = { log: async () => undefined } as unknown as AuditService;
  const txHelper = new TransactionHelper();
  const settingsCache = new OwnerAlertSettingsCacheService(db);
  const velocity = new OwnerAlertVelocityService();
  const telegramClient = new OwnerAlertTelegramClientService();
  const emitter = new OwnerAlertEmitterService(db, settingsCache, velocity);
  const management = new OwnerAlertManagementService(db, txHelper, auditMock, settingsCache, emitter, telegramClient);
  const queryCache = new OwnerAlertQueryCacheService(settingsCache);
  const queries = new OwnerAlertQueriesService(db);
  const reportQueries = new OwnerAlertReportQueriesService(db);
  const webhook = new OwnerAlertWebhookService(db, telegramClient, settingsCache, queryCache, queries);
  const scheduler = new OwnerAlertSchedulerService(db, settingsCache, reportQueries, emitter);

  const authT1: AuthContext = {
    sessionId: 's1',
    userId: 1,
    username: 'owner_admin',
    role: 'admin',
    permissions: ['settings'],
    tenantId: 't1',
    accountId: 'a1',
  };
  const authT2: AuthContext = {
    sessionId: 's2',
    userId: 3,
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
    queryCache,
    emitter,
    management,
    webhook,
    scheduler,
    authT1,
    authT2,
  };
}

async function run(): Promise<void> {
  const prevAppMode = process.env.APP_MODE;
  const prevElectron = process.env.IS_ELECTRON;
  const prevBotToken = process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN;
  const prevBotUser = process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME;
  const prevSecret = process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET;
  const origFetch = globalThis.fetch;

  process.env.APP_MODE = 'CLOUD_SAAS';
  delete process.env.IS_ELECTRON;
  process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN = '123456789:TEST_PHASE2_TOKEN_ABC';
  process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME = 'ZSystemsRadarBot';
  const SECRET = 'phase2-webhook-secret-2026';
  process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET = SECRET;

  const calls: TelegramCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf('/') + 1);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    calls.push({ method, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 500 } }),
    } as unknown as Response;
  }) as typeof fetch;

  const h = await buildHarness();

  try {
    // 1) Link owner chat 555001 to BOTH t1 and t2, plus partner chat 555002 to t1
    const linkT1Owner = await h.management.createLinkToken({ label: 'هاتف المالك' }, h.authT1);
    const token1 = String(linkT1Owner.deepLinkUrl).split('start=link_')[1];
    const r1 = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: `/start link_${token1}`, chat: { id: 555001 } },
    });
    assert.equal(r1.action, 'linked');
    // First link has 1 branch -> Reply Keyboard attached WITHOUT switch-branch button
    const firstSend = calls.find((c) => c.method === 'sendMessage');
    assert.ok(firstSend && firstSend.body.reply_markup);
    assert.ok(!JSON.stringify(firstSend.body.reply_markup).includes(TG_BTN_SWITCH_BRANCH));

    const linkT2Owner = await h.management.createLinkToken({ label: 'هاتف المالك - فرع 2' }, h.authT2);
    const token2 = String(linkT2Owner.deepLinkUrl).split('start=link_')[1];
    const r2 = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: `/start link_${token2}`, chat: { id: 555001 } },
    });
    assert.equal(r2.action, 'linked');
    const secondSend = calls.filter((c) => c.method === 'sendMessage').slice(-1)[0];
    assert.ok(
      JSON.stringify(secondSend.body.reply_markup).includes(TG_BTN_SWITCH_BRANCH),
      'Linking 2nd tenant must attach switch-branch button on Reply Keyboard',
    );

    const linkPartner = await h.management.createLinkToken({ label: 'هاتف الشريك' }, h.authT1);
    const tokenP = String(linkPartner.deepLinkUrl).split('start=link_')[1];
    await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: `/start link_${tokenP}`, chat: { id: 555002 } },
    });

    const t1Recipients = await h.db
      .selectFrom('owner_alert_recipients')
      .select(['id', 'telegram_chat_id'])
      .where('tenant_id', '=', 't1')
      .where('status', '=', 'active')
      .orderBy('id', 'asc')
      .execute();
    const ownerT1RecId = Number(t1Recipients.find((x) => x.telegram_chat_id === '555001')?.id);
    const partnerT1RecId = Number(t1Recipients.find((x) => x.telegram_chat_id === '555002')?.id);
    const t2OwnerRec = await h.db
      .selectFrom('owner_alert_recipients')
      .select(['id'])
      .where('tenant_id', '=', 't2')
      .where('telegram_chat_id', '=', '555001')
      .executeTakeFirstOrThrow();

    // 2) Telegram `⚙️ إشعاراتي` + `callback_query` toggle + security_tamper lock
    calls.length = 0;
    const prefsMenuRes = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_MY_PREFS, chat: { id: 555001 } },
    });
    assert.equal(prefsMenuRes.action, 'prefs_menu_sent');
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);

    // Clicking locked security_tamper callback must NOT touch DB
    calls.length = 0;
    const lockedCb = await h.webhook.handleTelegramUpdate(SECRET, {
      callback_query: {
        id: 'cb-locked',
        data: `p:t:${ownerT1RecId}:security_tamper`,
        message: { message_id: 77, chat: { id: 555001 } },
      },
    });
    assert.equal(lockedCb.action, 'callback_locked_pref');
    assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 1);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);

    // Toggle `sale_cancelled` OFF for owner on t1 -> editMessageReplyMarkup + answerCallbackQuery (0 sendMessage)
    calls.length = 0;
    const toggleRes = await h.webhook.handleTelegramUpdate(SECRET, {
      callback_query: {
        id: 'cb-toggle-1',
        data: `p:t:${ownerT1RecId}:sale_cancelled`,
        message: { message_id: 77, chat: { id: 555001 } },
      },
    });
    assert.equal(toggleRes.action, 'pref_toggled');
    assert.equal(calls.filter((c) => c.method === 'editMessageReplyMarkup').length, 1);
    assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 1);
    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);

    // Verify in-memory filtering: owner opted out of sale_cancelled, partner still gets it
    await h.emitter.enqueueSaleCancelled(h.db, {
      tenantId: 't1',
      accountId: 'a1',
      saleId: 901,
      docNo: 'INV-261212-0901',
      total: 400,
      reason: 'خطأ',
      actorId: 2,
      actorName: 'cashier_omar',
      postCloseCancel: false,
    });
    const cancelRows = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['telegram_chat_id'])
      .where('tenant_id', '=', 't1')
      .where('event_type', '=', 'sale_cancelled')
      .execute();
    assert.deepEqual(
      cancelRows.map((r) => r.telegram_chat_id),
      ['555002'],
      'Only recipient with sale_cancelled enabled should receive outbox row',
    );

    // 3) Web updateRecipientPrefs: rejects security_tamper, and queues security_tamper when disabling below_cost
    await assert.rejects(
      () =>
        h.management.updateRecipientPrefs(partnerT1RecId, { notificationPrefs: { security_tamper: false } }, h.authT1),
      AppError,
    );
    const webPrefRes = await h.management.updateRecipientPrefs(
      partnerT1RecId,
      { notificationPrefs: { sale_cancelled: false, below_cost: false } },
      h.authT1,
    );
    assert.equal(webPrefRes.tamperAlertQueued, true);
    const tamperRows = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['telegram_chat_id'])
      .where('tenant_id', '=', 't1')
      .where('event_type', '=', 'security_tamper')
      .execute();
    assert.equal(tamperRows.length, 2, 'security_tamper must notify ALL active recipients');

    // Now BOTH t1 recipients have sale_cancelled=false -> zero-DB fast path writes 0 rows
    await h.settingsCache.getTenantBundle('t1', h.db); // warm cache
    await h.emitter.enqueueSaleCancelled(h.db, {
      tenantId: 't1',
      accountId: 'a1',
      saleId: 902,
      docNo: 'INV-261212-0902',
      total: 600,
      reason: 'تجربة',
      actorId: 2,
      actorName: 'cashier_omar',
      postCloseCancel: false,
    });
    const afterBothOff = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['id'])
      .where('tenant_id', '=', 't1')
      .where('dedupe_key', 'like', 'sale_cancel:902%')
      .execute();
    assert.equal(afterBothOff.length, 0);

    // 4) Seed live business data for t1 & t2 and verify instant query buttons + caching + rate limit + branch switch
    const now = new Date();
    const threeHoursAgo = new Date(now.getTime() - 180 * 60_000);
    await h.pg.exec(`
      INSERT INTO cashier_shifts (id, tenant_id, account_id, opened_by, opening_cash, status, created_at)
      VALUES (10, 't1', 'a1', 2, 500, 'open', '${threeHoursAgo.toISOString()}');
      INSERT INTO sales (id, tenant_id, account_id, payment_type, payment_channel, subtotal, discount, total, paid_amount, status, created_by, created_at)
      VALUES
        (100, 't1', 'a1', 'cash', 'cash', 1000, 0, 1000, 1000, 'posted', 2, '${now.toISOString()}'),
        (101, 't2', 'a2', 'card', 'card', 3333, 0, 3333, 3333, 'posted', 3, '${now.toISOString()}');
      INSERT INTO sale_payments (tenant_id, sale_id, payment_channel, amount)
      VALUES ('t1', 100, 'cash', 1000), ('t2', 101, 'card', 3333);
      INSERT INTO sale_items (tenant_id, sale_id, product_id, product_name, qty, cost_price, line_total, net_line_total)
      VALUES ('t1', 100, 1, 'قهوة عربية', 10, 60, 1000, 1000);
      INSERT INTO products (id, tenant_id, name, item_type, stock_qty, min_stock_qty, is_active)
      VALUES (1, 't1', 'قهوة عربية', 'product', 0, 5, TRUE);
      INSERT INTO customers (tenant_id, name, balance, is_active)
      VALUES ('t1', 'سوبرماركت الوفاء', 2400, TRUE);
      INSERT INTO supplier_payment_schedules (tenant_id, due_date, amount, paid_amount, status)
      VALUES ('t1', '${now.toISOString().slice(0, 10)}', 1800, 0, 'pending');
    `);

    // Sales Today (t1) -> live query + inline refresh button
    calls.length = 0;
    const q1 = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_SALES_TODAY, chat: { id: 555001 } },
    });
    assert.equal(q1.action, 'query_live');
    assert.ok(String(calls[0].body.text).includes('1,000.00 ج.م'));
    assert.ok(String(calls[0].body.text).includes('فرع المعادي'));
    assert.ok(JSON.stringify(calls[0].body.reply_markup).includes('q:r:sales_today'));

    // Immediate repeat click hits 45s RAM cache -> query_cached (0 DB)
    const q1Cached = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_SALES_TODAY, chat: { id: 555001 } },
    });
    assert.equal(q1Cached.action, 'query_cached');

    // Immediate click on DIFFERENT uncached query triggers 3s per-chat rate limit
    const qRateLimited = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_STOCK_LOW, chat: { id: 555001 } },
    });
    assert.equal(qRateLimited.action, 'query_rate_limited');

    // Refresh inline button edits message in place (editMessageText)
    calls.length = 0;
    const refreshRes = await h.webhook.handleTelegramUpdate(SECRET, {
      callback_query: {
        id: 'cb-ref-1',
        data: 'q:r:sales_today',
        message: { message_id: 88, chat: { id: 555001 } },
      },
    });
    assert.equal(refreshRes.action, 'query_cached');
    assert.equal(calls.filter((c) => c.method === 'editMessageText').length, 1);
    assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 1);

    // Other 4 query buttons work cleanly for a separate chat (555002 has its own rate limit bucket; clear rate map between calls via fresh chatId or sweep)
    for (const btn of [TG_BTN_CASH_SHIFT, TG_BTN_RADAR_TODAY, TG_BTN_STOCK_LOW, TG_BTN_CREDIT_SUPPLIERS]) {
      // Clear rate limit slot by sweeping far-future? Simply test with a short helper or verify direct response
      (h.queryCache as unknown as { lastUncachedAt: Map<string, number> }).lastUncachedAt.delete('555002');
      calls.length = 0;
      const res = await h.webhook.handleTelegramUpdate(SECRET, {
        message: { text: btn, chat: { id: 555002 } },
      });
      assert.equal(res.action, 'query_live', `Button ${btn} must return live query`);
      assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);
    }

    // Branch switcher: switch chat 555001 from t1 -> t2
    calls.length = 0;
    const branchMenu = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_SWITCH_BRANCH, chat: { id: 555001 } },
    });
    assert.equal(branchMenu.action, 'branch_menu_sent');

    calls.length = 0;
    const swRes = await h.webhook.handleTelegramUpdate(SECRET, {
      callback_query: {
        id: 'cb-branch-t2',
        data: `b:s:${Number(t2OwnerRec.id)}`,
        message: { message_id: 91, chat: { id: 555001 } },
      },
    });
    assert.equal(swRes.action, 'branch_switched');
    assert.equal(calls.filter((c) => c.method === 'editMessageText').length, 1);

    // Query Sales Today again for chat 555001 -> now returns t2 data (3,333.00 ج.م, فرع مدينة نصر)
    (h.queryCache as unknown as { lastUncachedAt: Map<string, number> }).lastUncachedAt.delete('555001');
    calls.length = 0;
    const qT2 = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_SALES_TODAY, chat: { id: 555001 } },
    });
    assert.equal(qT2.action, 'query_live');
    assert.ok(String(calls[0].body.text).includes('3,333.00 ج.م'));
    assert.ok(String(calls[0].body.text).includes('فرع مدينة نصر'));

    // Unlinked chat is blocked
    const unlinkedRes = await h.webhook.handleTelegramUpdate(SECRET, {
      message: { text: TG_BTN_SALES_TODAY, chat: { id: 999999 } },
    });
    assert.equal(unlinkedRes.action, 'ignored_unlinked');

    // 5) shiftDigestVarianceOnly skips zero-variance shifts
    await h.management.updateSettings({ shiftDigestVarianceOnly: true }, h.authT1);
    await h.emitter.enqueueShiftCloseAndShortage(h.db, {
      tenantId: 't1',
      accountId: 'a1',
      shiftId: 501,
      docNo: 'SHF-501',
      stage: 'closed_direct',
      openerUserId: 2,
      openerName: 'cashier_omar',
      closerName: 'cashier_omar',
      expectedCash: 1000,
      countedCash: 1000,
      cashVariance: 0,
      electronicVariance: { cardDelta: 0, walletDelta: 0, instapayDelta: 0, totalElectronicDelta: 0 },
      totalCombinedVariance: 0,
      cashSalesTotal: 1000,
      cardSalesTotal: 0,
      walletSalesTotal: 0,
      instapaySalesTotal: 0,
      creditSalesTotal: 0,
      returnsTotal: 0,
      grossSalesBeforeDiscount: 1000,
      shiftDiscountTotal: 0,
      shiftDiscountPct: 0,
      occurredAt: now,
    });
    const matchedShiftRows = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['id'])
      .where('tenant_id', '=', 't1')
      .where('dedupe_key', 'like', 'shift_digest:501%')
      .execute();
    assert.equal(matchedShiftRows.length, 0, 'shiftDigestVarianceOnly must suppress matched shifts');

    // 6) Staggered Scheduler: enable scheduled reports on t1 & t2, verify maxTenants=1 batching + outbox dedupe
    await h.management.updateSettings(
      {
        enabled: true,
        dailyDigestEnabled: true,
        dailyDigestTime: '22:00',
        morningBriefEnabled: true,
        morningBriefTime: '22:00',
        weeklyPulseEnabled: true,
        weeklyPulseDay: 5,
        weeklyPulseTime: '22:00',
        lateShiftOpenEnabled: true,
        expectedOpenTime: '09:00',
        lateOpenGraceMinutes: 15,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        zeroSaleGapEnabled: true,
        zeroSaleGapMinutes: 150,
      },
      h.authT1,
    );
    await h.management.updateSettings(
      {
        enabled: true,
        dailyDigestEnabled: true,
        dailyDigestTime: '22:00',
        lateShiftOpenEnabled: true,
        expectedOpenTime: '09:00',
        lateOpenGraceMinutes: 15,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
      },
      h.authT2,
    );

    // Friday 2026-12-11 20:05 UTC == 22:05 Africa/Cairo (dow=5)
    // Make shift 10 have no sales for >150m relative to simulatedNow (shift 10 created_at was `threeHoursAgo` relative to real now;
    // insert a dedicated old shift on t1 opened at 2026-12-11 16:00 UTC so zero_sale_gap fires cleanly on simulatedNow).
    const simulatedNow = new Date('2026-12-11T20:05:00.000Z');
    await h.pg.exec(`
      UPDATE cashier_shifts SET status = 'closed' WHERE id = 10;
      INSERT INTO cashier_shifts (id, tenant_id, account_id, opened_by, opening_cash, status, created_at)
      VALUES (20, 't1', 'a1', 2, 200, 'open', '2026-12-11T16:00:00.000Z');
    `);

    h.scheduler.resetCursor();
    // Staggered tick 1 (maxTenants = 1) processes ONLY t1
    const tick1 = await h.scheduler.runTick({ now: simulatedNow, maxTenants: 1 });
    assert.equal(tick1.processedTenants, 1);
    assert.ok(tick1.queuedRows >= 6, 't1 has 2 recipients × (daily + morning + weekly + zero_sale_gap)');

    // Staggered tick 2 (maxTenants = 1) processes ONLY t2 (daily_digest + late_shift_open because t2 has no shift opened)
    const tick2 = await h.scheduler.runTick({ now: simulatedNow, maxTenants: 1 });
    assert.equal(tick2.processedTenants, 1);
    assert.equal(tick2.queuedRows, 2, 't2 has 1 recipient × (daily_digest + late_shift_open)');

    // Reset cursor & re-run at same time -> dedupe prevents ANY duplicate outbox rows!
    h.scheduler.resetCursor();
    const tick3 = await h.scheduler.runTick({ now: simulatedNow, maxTenants: 10 });
    assert.equal(tick3.queuedRows, 0, 'Scheduler dedupe must queue 0 duplicates on re-run');

    const schedEvents = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['tenant_id', 'event_type'])
      .where('event_type', 'in', ['daily_digest', 'morning_brief', 'weekly_pulse', 'late_shift_open', 'zero_sale_gap'])
      .execute();
    const eventSet = new Set(schedEvents.map((e) => `${e.tenant_id}:${e.event_type}`));
    assert.ok(eventSet.has('t1:daily_digest'));
    assert.ok(eventSet.has('t1:morning_brief'));
    assert.ok(eventSet.has('t1:weekly_pulse'));
    assert.ok(eventSet.has('t1:zero_sale_gap'));
    assert.ok(!eventSet.has('t1:late_shift_open'), 't1 opened a shift today -> no late_shift_open');
    assert.ok(eventSet.has('t2:daily_digest'));
    assert.ok(eventSet.has('t2:late_shift_open'), 't2 opened NO shift today -> late_shift_open fired');

    console.log('owner-alerts-phase2-integration.spec.ts: PASS');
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
    if (prevSecret === undefined) delete process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET;
    else process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET = prevSecret;
    await h.pg.close();
  }
}

run().catch((err) => {
  console.error('owner-alerts-phase2-integration.spec.ts: FAIL', err);
  process.exit(1);
});
