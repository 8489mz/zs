import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { up as runMigration358 } from '../../src/database/migrations/2040000000358_owner_alerts_foundation';
import { up as runMigration359 } from '../../src/database/migrations/2040000000359_owner_alerts_phase2';
import {
  up as runMigration360,
  down as rollbackMigration360,
} from '../../src/database/migrations/2040000000360_owner_alerts_smart_stock';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import type { AuditService } from '../../src/core/audit/audit.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { OwnerAlertSettingsCacheService } from '../../src/core/owner-alerts/services/owner-alert-settings-cache.service';
import { OwnerAlertVelocityService } from '../../src/core/owner-alerts/services/owner-alert-velocity.service';
import { OwnerAlertTelegramClientService } from '../../src/core/owner-alerts/services/owner-alert-telegram-client.service';
import { OwnerAlertEmitterService } from '../../src/core/owner-alerts/services/owner-alert-emitter.service';
import { OwnerAlertManagementService } from '../../src/core/owner-alerts/services/owner-alert-management.service';
import { OwnerAlertQueryCacheService } from '../../src/core/owner-alerts/services/owner-alert-query-cache.service';
import { OwnerAlertQueriesService } from '../../src/core/owner-alerts/services/owner-alert-queries.service';
import { OwnerAlertReportQueriesService } from '../../src/core/owner-alerts/services/owner-alert-report-queries.service';
import { OwnerAlertStockQueriesService } from '../../src/core/owner-alerts/services/owner-alert-stock-queries.service';
import { OwnerAlertWebhookService } from '../../src/core/owner-alerts/services/owner-alert-webhook.service';
import { OwnerAlertSchedulerService } from '../../src/core/owner-alerts/services/owner-alert-scheduler.service';
import {
  TG_BTN_SALES_TODAY,
  TG_BTN_STOCK_LOW,
  TG_BTN_WAREHOUSE_LOAD,
} from '../../src/core/owner-alerts/engines/owner-alert-telegram-ui.engine';
import { PurchasesReorderService } from '../../src/modules/purchases/services/purchases-reorder.service';

interface TelegramCall {
  method: string;
  body: Record<string, unknown>;
}

const AUTH_OWNER: AuthContext = {
  userId: 1,
  sessionId: 'sess-1',
  username: 'owner_admin',
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  permissions: ['*'],
};

async function buildHarness() {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, slug text, business_name text, status text DEFAULT 'active', trial_ends_at timestamptz, plan_id text, extra_features jsonb DEFAULT '["ownerAlerts"]'::jsonb, activity_type text);
    CREATE TABLE tenant_subscriptions (id bigserial PRIMARY KEY, tenant_id text, status text, ends_at timestamptz, grace_ends_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE currency_exchange_rates (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, currency_code text NOT NULL,
      exchange_rate numeric(18,6) NOT NULL DEFAULT 1, is_base boolean NOT NULL DEFAULT FALSE
    );
    CREATE TABLE settings (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      key text NOT NULL, value text NOT NULL, UNIQUE (tenant_id, key)
    );
    CREATE TABLE users (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      username text NOT NULL, role text NOT NULL, is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE branches (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      name text NOT NULL, default_stock_location_id bigint NULL, is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE stock_locations (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      name text NOT NULL, code text NULL, branch_id bigint NULL,
      location_type text NOT NULL DEFAULT 'internal_warehouse', is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE product_categories (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL
    );
    CREATE TABLE suppliers (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      name text NOT NULL, phone text NULL, metadata jsonb NULL, is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE products (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      name text NOT NULL, barcode text NULL, category_id bigint NULL, supplier_id bigint NULL,
      default_location_id bigint NULL, item_type text NOT NULL DEFAULT 'product',
      stock_qty numeric(14,3) NOT NULL DEFAULT 0, reserved_qty numeric(14,3) NOT NULL DEFAULT 0,
      min_stock_qty numeric(14,3) NOT NULL DEFAULT 0, cost_price numeric(14,3) NOT NULL DEFAULT 0,
      retail_price numeric(14,3) NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE product_location_stock (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      product_id bigint NOT NULL, branch_id bigint NULL, location_id bigint NULL,
      qty numeric(14,3) NOT NULL DEFAULT 0, reserved_qty numeric(14,3) NOT NULL DEFAULT 0
    );
    CREATE TABLE product_units (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, product_id bigint NOT NULL,
      name text NOT NULL, multiplier numeric(14,3) NOT NULL DEFAULT 1, is_sale_unit_default boolean NOT NULL DEFAULT FALSE
    );
    CREATE TABLE reordering_rules (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      product_id bigint NOT NULL, warehouse_id bigint NULL, min_qty numeric(14,3) NOT NULL DEFAULT 0,
      max_qty numeric(14,3) NOT NULL DEFAULT 0, qty_multiple numeric(14,3) NOT NULL DEFAULT 1,
      is_active boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE sales (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      payment_type text NOT NULL DEFAULT 'cash', payment_channel text NOT NULL DEFAULT 'cash',
      subtotal numeric(14,3) NOT NULL DEFAULT 0, discount numeric(14,3) NOT NULL DEFAULT 0,
      total numeric(14,3) NOT NULL DEFAULT 0, paid_amount numeric(14,3) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'posted', created_by bigint NULL,
      cancelled_at timestamptz NULL, created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE sale_payments (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, sale_id bigint NOT NULL,
      payment_channel text NOT NULL, amount numeric(14,3) NOT NULL DEFAULT 0, applied_amount numeric(14,3) NULL
    );
    CREATE TABLE sale_items (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, sale_id bigint NOT NULL,
      product_id bigint NULL, product_name text NOT NULL, qty numeric(14,3) NOT NULL DEFAULT 0,
      cost_price numeric(14,3) NOT NULL DEFAULT 0, line_total numeric(14,3) NOT NULL DEFAULT 0,
      net_line_total numeric(14,3) NULL
    );
    CREATE TABLE return_documents (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, return_type text NOT NULL DEFAULT 'sale',
      total numeric(14,3) NOT NULL DEFAULT 0, refund_method text NULL,
      created_by bigint NULL, created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE return_items (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, return_document_id bigint NOT NULL,
      product_id bigint NULL, qty numeric(14,3) NOT NULL DEFAULT 0
    );
    CREATE TABLE expenses (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, amount numeric(14,3) NOT NULL DEFAULT 0,
      cash_source text NULL, created_by bigint NULL, created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE cashier_shifts (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      opened_by bigint NOT NULL, opening_cash numeric(14,3) DEFAULT 0,
      status text NOT NULL DEFAULT 'open', variance numeric(14,3) DEFAULT 0,
      closed_at timestamptz NULL, created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE purchases (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      supplier_id bigint NULL, status text NOT NULL DEFAULT 'posted', created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE purchase_items (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, purchase_id bigint NOT NULL,
      product_id bigint NULL, qty numeric(14,3) NOT NULL DEFAULT 0, unit_cost numeric(14,3) NOT NULL DEFAULT 0
    );
    CREATE TABLE purchase_orders (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      order_number text NOT NULL, supplier_id bigint NULL, supplier_name text NULL, supplier_phone text NULL,
      warehouse_id bigint NULL, warehouse_name text NULL, subtotal numeric(14,3) NOT NULL DEFAULT 0,
      tax_amount numeric(14,3) NOT NULL DEFAULT 0, discount_amount numeric(14,3) NOT NULL DEFAULT 0,
      total_amount numeric(14,3) NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'draft',
      notes text NULL, created_by bigint NULL, created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE purchase_order_items (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      purchase_order_id bigint NOT NULL, product_id bigint NOT NULL, product_name text NOT NULL,
      quantity numeric(14,3) NOT NULL DEFAULT 0, received_quantity numeric(14,3) NOT NULL DEFAULT 0,
      unit_cost numeric(14,3) NOT NULL DEFAULT 0, tax_rate numeric(6,2) NOT NULL DEFAULT 0,
      discount numeric(14,3) NOT NULL DEFAULT 0, total numeric(14,3) NOT NULL DEFAULT 0, notes text NULL
    );
    CREATE TABLE stock_transfers (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, doc_no text NULL,
      status text NOT NULL DEFAULT 'received', created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE stock_transfer_items (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, transfer_id bigint NOT NULL,
      product_id bigint NOT NULL, qty numeric(14,3) NOT NULL DEFAULT 0
    );
    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      product_id bigint NULL, movement_type text NOT NULL,
      qty numeric(14,3) NOT NULL DEFAULT 0, before_qty numeric(14,3) NOT NULL DEFAULT 0,
      after_qty numeric(14,3) NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_stock_mov_tenant_type_created ON stock_movements (tenant_id, movement_type, created_at DESC);
  `);

  // Verify migration 0360 up -> down -> up idempotency
  await runMigration358(db as unknown as Kysely<any>);
  await runMigration359(db as unknown as Kysely<any>);
  await runMigration360(db as unknown as Kysely<any>);
  await rollbackMigration360(db as unknown as Kysely<any>);
  await runMigration360(db as unknown as Kysely<any>);

  await pg.exec(`
    INSERT INTO tenants (id, slug, business_name) VALUES ('t1', 'main', 'سوبر ماركت النور');
    INSERT INTO tenant_subscriptions (tenant_id, status, ends_at) VALUES ('t1', 'active', NOW() + INTERVAL '30 days');
    INSERT INTO settings (tenant_id, account_id, key, value) VALUES
      ('t1', 'a1', 'currency', '"EGP"'),
      ('t1', 'a1', 'timezone', '"Africa/Cairo"');
    INSERT INTO users (id, tenant_id, account_id, username, role) VALUES (1, 't1', 'a1', 'owner_admin', 'admin');
    INSERT INTO branches (id, tenant_id, account_id, name, default_stock_location_id) VALUES (1, 't1', 'a1', 'الفرع الرئيسي', 10);
    INSERT INTO stock_locations (id, tenant_id, account_id, name, branch_id, location_type) VALUES
      (10, 't1', 'a1', 'صالة المحل', 1, 'branch_stock'),
      (20, 't1', 'a1', 'المخزن الرئيسي', 1, 'internal_warehouse'),
      (30, 't1', 'a1', 'مخزن التوالف', 1, 'damaged');
    INSERT INTO suppliers (id, tenant_id, account_id, name, phone) VALUES (5, 't1', 'a1', 'شركة التوريدات المتحدة', '01001234567');

    INSERT INTO products (id, tenant_id, account_id, name, barcode, supplier_id, item_type, stock_qty, min_stock_qty, cost_price, retail_price) VALUES
      (1, 't1', 'a1', 'شاي ليبتون', 'B1', 5, 'product', 100, 10, 45, 60),
      (2, 't1', 'a1', 'قهوة عميد', 'B2', 5, 'product', 125, 5, 90, 120),
      (3, 't1', 'a1', 'حليب جهينة', 'B3', 5, 'product', 2, 15, 30, 42),
      (4, 't1', 'a1', 'خدمة تغليف', 'SRV1', NULL, 'service', 0, 0, 0, 10);

    -- P1: shop=0 (zero!), WH=100 -> triggers both scheduled replenish & fast zero alert!
    -- P2: shop=25, WH=100, sells 10/day -> 2.5 days cover -> Smart Co-Load in WH 20!
    -- P3: shop=2, WH=0 (damaged has 50 -> excluded!) -> External Purchase from Supplier 5!
    INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES
      ('t1', 'a1', 1, 1, 10, 0, 0),
      ('t1', 'a1', 1, 1, 20, 100, 0),
      ('t1', 'a1', 2, 1, 10, 25, 0),
      ('t1', 'a1', 2, 1, 20, 100, 0),
      ('t1', 'a1', 3, 1, 10, 2, 0),
      ('t1', 'a1', 3, 1, 30, 50, 0);

    INSERT INTO sales (id, tenant_id, account_id, status, total, paid_amount, created_at) VALUES
      (1, 't1', 'a1', 'posted', 5000, 5000, NOW() - INTERVAL '2 days');
    INSERT INTO sale_items (tenant_id, sale_id, product_id, product_name, qty, line_total) VALUES
      ('t1', '1', 1, 'شاي ليبتون', 140, 1000),
      ('t1', '1', 2, 'قهوة عميد', 140, 2000),
      ('t1', '1', 3, 'حليب جهينة', 70, 2000);

    -- Today's transfer + overdue in-transit transfer for daily_digest test (fixed UTC timestamps for Cairo day 2026-12-13)
    INSERT INTO stock_transfers (id, tenant_id, doc_no, status, created_at) VALUES
      (1, 't1', 'TR-TODAY-1', 'received', '2026-12-13T09:00:00.000Z'),
      (2, 't1', 'TR-LATE-2', 'sent', '2026-12-12T20:00:00.000Z');
    INSERT INTO stock_transfer_items (tenant_id, transfer_id, product_id, qty) VALUES
      ('t1', 1, 1, 24);
  `);

  process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN = 'test-bot-token';
  process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME = 'ZSystemsRadarBot';
  process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET = 'secret-360';

  const telegramCalls: TelegramCall[] = [];
  const telegramClient = new OwnerAlertTelegramClientService();
  (telegramClient as any).callApi = async (method: string, body: Record<string, unknown>) => {
    telegramCalls.push({ method, body });
    return { ok: true, result: { message_id: 99 } };
  };

  const settingsCache = new OwnerAlertSettingsCacheService(db);
  const velocity = new OwnerAlertVelocityService();
  const emitter = new OwnerAlertEmitterService(db, settingsCache, velocity);
  const tx = new TransactionHelper();
  const auditMock = { log: async () => undefined } as unknown as AuditService;
  const management = new OwnerAlertManagementService(db, tx, auditMock, settingsCache, emitter, telegramClient);
  const queryCache = new OwnerAlertQueryCacheService(settingsCache);
  const queries = new OwnerAlertQueriesService(db);
  const reportQueries = new OwnerAlertReportQueriesService(db);
  const stockQueries = new OwnerAlertStockQueriesService(db);
  const webhook = new OwnerAlertWebhookService(db, telegramClient, settingsCache, queryCache, queries, stockQueries);
  const scheduler = new OwnerAlertSchedulerService(db, settingsCache, reportQueries, emitter, stockQueries);
  const purchasesReorder = new PurchasesReorderService(db, {} as never);

  return {
    pg,
    db,
    telegramCalls,
    management,
    webhook,
    scheduler,
    reportQueries,
    stockQueries,
    purchasesReorder,
  };
}

async function main() {
  const h = await buildHarness();
  try {
    // 1. Web & Telegram Single Source of Truth Parity + Draft PO creation in `purchase_orders` + Draft Quench
    const webResult = await h.purchasesReorder.getReorderSuggestions(AUTH_OWNER, {
      daysAnalysis: 14,
      stockTargetCoverDays: 4,
    });
    const tgPlan = await h.stockQueries.computeSmartStockPlan('t1', {
      windowDays: 14,
      targetCoverDays: 4,
    });

    assert.equal(webResult.warehouseTrips.length, tgPlan.warehouseTrips.length);
    assert.equal(webResult.warehouseTrips[0].urgentItems[0].productId, 1);
    assert.equal(webResult.warehouseTrips[0].coLoadItems[0].productId, 2);
    assert.equal(
      webResult.warehouseTrips[0].urgentItems[0].suggestedQty,
      tgPlan.warehouseTrips[0].urgentItems[0].suggestedQty,
    );
    assert.ok(!webResult.allSuggestions.some((i) => i.productId === 4), 'service excluded from /purchases/reorder');
    assert.equal(webResult.supplierGroups.length, 1);
    assert.equal(webResult.supplierGroups[0].items[0].productId, 3);

    const draftRes1 = await h.purchasesReorder.generateDraftPurchaseOrders(AUTH_OWNER, {
      orders: [
        {
          supplierId: 5,
          note: 'ملاحظة شراء مخصصة',
          items: [{ productId: 3, qty: 100, cost: 30, name: 'حليب جهينة' }],
        },
      ],
    });
    assert.equal(draftRes1.count, 1);
    assert.equal(draftRes1.skippedAlreadyInDraftCount, 0);
    assert.ok(String(draftRes1.createdOrders[0].docNo).startsWith('PO-'), 'must generate PO-YYMMDD-XXXX');

    const poRows = await sql<Record<string, unknown>>`
      SELECT id, order_number, status, notes, total_amount FROM purchase_orders WHERE tenant_id = 't1'
    `.execute(h.db);
    assert.equal(poRows.rows.length, 1);
    assert.equal(poRows.rows[0].status, 'draft');
    assert.equal(poRows.rows[0].notes, 'ملاحظة شراء مخصصة', 'singular note must be preserved');

    // Second call triggers Draft Quench (0 duplicated POs!)
    const draftRes2 = await h.purchasesReorder.generateDraftPurchaseOrders(AUTH_OWNER, {
      orders: [
        {
          supplierId: 5,
          note: 'مكرر',
          items: [{ productId: 3, qty: 100, cost: 30, name: 'حليب جهينة' }],
        },
      ],
    });
    assert.equal(draftRes2.count, 0, 'Draft Quench must prevent duplicating open draft PO');
    assert.equal(draftRes2.skippedAlreadyInDraftCount, 1);

    // 2. Link 2 recipients: Owner (chat 1001) + Warehouse Keeper (chat 2002)
    await h.db
      .insertInto('owner_alert_recipients')
      .values([
        {
          tenant_id: 't1',
          account_id: 'a1',
          label: 'هاتف المالك',
          status: 'active',
          recipient_role: 'owner',
          telegram_chat_id: '1001',
          linked_at: new Date(),
        },
        {
          tenant_id: 't1',
          account_id: 'a1',
          label: 'أمين المخزن',
          status: 'active',
          recipient_role: 'warehouse_keeper',
          telegram_chat_id: '2002',
          linked_at: new Date(),
        },
      ])
      .execute();

    await h.management.updateSettings(
      {
        enabled: true,
        stockReplenishAlertEnabled: true,
        stockPurchaseAlertEnabled: true,
        stockImminentAlertEnabled: true,
        stockZeroFastAlertEnabled: true,
        stockAlertTimeAm: '10:00',
        stockAlertTimePm: '15:00',
        stockTargetCoverDays: 4,
        stockImminentDaysThreshold: 5,
      },
      AUTH_OWNER,
    );

    // 3. RBAC enforcement on Telegram Webhook: warehouse_keeper blocked from sales_today & financial callbacks!
    const deniedText = await h.webhook.handleTelegramUpdate('secret-360', {
      message: { chat: { id: '2002' }, text: TG_BTN_SALES_TODAY },
    });
    assert.equal(deniedText.action, 'query_forbidden_for_role');

    const deniedRefreshCb = await h.webhook.handleTelegramUpdate('secret-360', {
      callback_query: {
        id: 'cb-1',
        data: 'q:r:sales_today',
        message: { message_id: 10, chat: { id: '2002' } },
      },
    });
    assert.equal(deniedRefreshCb.action, 'callback_query_forbidden_for_role');

    const whRec = await h.db
      .selectFrom('owner_alert_recipients')
      .select('id')
      .where('telegram_chat_id', '=', '2002')
      .executeTakeFirstOrThrow();
    const deniedPrefCb = await h.webhook.handleTelegramUpdate('secret-360', {
      callback_query: {
        id: 'cb-2',
        data: `p:t:${whRec.id}:daily_digest`,
        message: { message_id: 11, chat: { id: '2002' } },
      },
    });
    assert.equal(deniedPrefCb.action, 'callback_pref_forbidden_for_role');

    // Warehouse keeper pressing allowed button gets pickup sheet WITHOUT prices or supplier names!
    h.telegramCalls.length = 0;
    const allowedWh = await h.webhook.handleTelegramUpdate('secret-360', {
      message: { chat: { id: '2002' }, text: TG_BTN_WAREHOUSE_LOAD },
    });
    assert.equal(allowedWh.action, 'query_live');
    const whHtml = String(h.telegramCalls[0]?.body?.text || '');
    assert.ok(whHtml.includes('شاي ليبتون'), 'urgent item included');
    assert.ok(whHtml.includes('قهوة عميد'), 'Co-Load item included');
    assert.ok(!whHtml.includes('شركة التوريدات المتحدة'), 'supplier redacted for warehouse_keeper');
    assert.ok(!whHtml.includes('ج.م'), 'prices redacted for warehouse_keeper');

    // 4. Scheduler fires `stock_radar:am` + `stock_zero_replenish` with deduplication
    // Velocity anchor for the pinned tick: sale 1 is seeded at NOW()-2d for
    // the real-now plans above, so once the real clock passes 2026-12-15 it
    // falls AFTER this tick and outside its 14-day window. Sale 11 repeats
    // the same basket at a fixed instant inside the tick window.
    await h.pg.exec(`
      INSERT INTO sales (id, tenant_id, account_id, status, total, paid_amount, created_at) VALUES
        (11, 't1', 'a1', 'posted', 5000, 5000, '2026-12-11T10:00:00.000Z');
      INSERT INTO sale_items (tenant_id, sale_id, product_id, product_name, qty, line_total) VALUES
        ('t1', '11', 1, 'شاي ليبتون', 140, 1000),
        ('t1', '11', 2, 'قهوة عميد', 140, 2000),
        ('t1', '11', 3, 'حليب جهينة', 70, 2000);
    `);
    const tickAt1005Cairo = new Date('2026-12-13T08:05:00.000Z'); // 10:05 Africa/Cairo (UTC+2)
    const tick1 = await h.scheduler.runTick({ now: tickAt1005Cairo });
    assert.ok(tick1.queuedRows >= 3, 'queues stock_radar (owner + wh) and stock_zero_replenish');

    const outboxRows = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['telegram_chat_id', 'event_type', 'dedupe_key', 'message_html'])
      .where('tenant_id', '=', 't1')
      .execute();

    const ownerRadar = outboxRows.find((r) => r.telegram_chat_id === '1001' && r.event_type === 'stock_radar');
    const whRadar = outboxRows.find((r) => r.telegram_chat_id === '2002' && r.event_type === 'stock_replenish');
    const fastZero = outboxRows.find((r) => r.event_type === 'stock_zero_replenish');

    assert.ok(ownerRadar, 'owner received stock_radar');
    assert.ok(ownerRadar.message_html.includes('شركة التوريدات المتحدة'), 'owner sees supplier & purchase section');
    assert.ok(whRadar, 'warehouse_keeper received stock_replenish');
    assert.ok(!whRadar.message_html.includes('شركة التوريدات المتحدة'), 'warehouse_keeper outbox strictly redacted');
    assert.ok(fastZero, 'fast zero-stock alert enqueued');
    assert.ok(fastZero.dedupe_key.startsWith('stock_zero_replenish:1:10:2026-12-13'));
    assert.ok(fastZero.message_html.includes('قهوة عميد'), 'fast zero-stock alert bundles Co-Load from same warehouse');

    // Re-running scheduler 1 minute later queues 0 duplicates!
    h.scheduler.resetCursor();
    const tick2 = await h.scheduler.runTick({ now: new Date('2026-12-13T08:06:00.000Z') });
    assert.equal(tick2.queuedRows, 0, 'dedupe must prevent duplicate stock_radar and stock_zero_replenish rows');

    // 5. Daily digest includes aggregated transfers & overdue in-transit count (0 N+1)
    const digest = await h.reportQueries.dailyDigest(
      't1',
      'Africa/Cairo',
      '2026-12-13',
      new Date('2026-12-13T10:00:00.000Z'),
    );
    assert.equal(digest.transfersTodayCount, 1);
    assert.equal(digest.transfersTodayTotalQty, 24);
    assert.equal(digest.overdueInTransitCount, 1);

    // 6. Untracked / Negative-Stock Tenant (`t_neg`):
    //    - Scheduler injects ZERO rows in owner_alert_outbox at 10:00, 15:00, and fast zero alert!
    //    - Manual Telegram button `📦 نواقص المخزن` returns clean explanatory Arabic message!
    await h.pg.exec(`
      INSERT INTO tenants (id, slug, business_name) VALUES ('t_neg', 'neg', 'بقالة البيع بالسالب');
    INSERT INTO tenant_subscriptions (tenant_id, status, ends_at) VALUES ('t_neg', 'active', NOW() + INTERVAL '30 days');
      INSERT INTO settings (tenant_id, account_id, key, value) VALUES
        ('t_neg', 'a_neg', 'currency', '"EGP"'),
        ('t_neg', 'a_neg', 'timezone', '"Africa/Cairo"'),
        ('t_neg', 'a_neg', 'allowNegativeStockSales', 'true');
      INSERT INTO users (id, tenant_id, account_id, username, role) VALUES (20, 't_neg', 'a_neg', 'neg_owner', 'admin');
      INSERT INTO branches (id, tenant_id, account_id, name, default_stock_location_id) VALUES (20, 't_neg', 'a_neg', 'الفرع', 210);
      INSERT INTO stock_locations (id, tenant_id, account_id, name, branch_id, location_type) VALUES
        (210, 't_neg', 'a_neg', 'المحل', 20, 'branch_stock');
      INSERT INTO products (id, tenant_id, account_id, name, barcode, item_type, stock_qty, min_stock_qty, cost_price, retail_price) VALUES
        (201, 't_neg', 'a_neg', 'صنف بيع بالسالب 1', 'NEG1', 'product', -15, 0, 20, 30),
        (202, 't_neg', 'a_neg', 'صنف صفر غير مجرود 2', 'NEG2', 'product', 0, 0, 10, 15);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES
        ('t_neg', 'a_neg', 201, 20, 210, -15, 0),
        ('t_neg', 'a_neg', 202, 20, 210, 0, 0);
      INSERT INTO sales (id, tenant_id, account_id, status, total, paid_amount, created_at) VALUES
        (201, 't_neg', 'a_neg', 'posted', 900, 900, NOW() - INTERVAL '1 day');
      INSERT INTO sale_items (tenant_id, sale_id, product_id, product_name, qty, line_total) VALUES
        ('t_neg', 201, 201, 'صنف بيع بالسالب 1', 30, 900);
      INSERT INTO stock_movements (tenant_id, account_id, product_id, movement_type, qty, before_qty, after_qty) VALUES
        ('t_neg', 'a_neg', 201, 'sale', -15, 0, -15);
    `);

    await h.db
      .insertInto('owner_alert_recipients')
      .values({
        tenant_id: 't_neg',
        account_id: 'a_neg',
        label: 'مالك البيع بالسالب',
        status: 'active',
        recipient_role: 'owner',
        telegram_chat_id: '9001',
        linked_at: new Date(),
      })
      .execute();

    const AUTH_NEG: AuthContext = {
      ...AUTH_OWNER,
      userId: 20,
      username: 'neg_owner',
      tenantId: 't_neg',
      accountId: 'a_neg',
    };

    await h.management.updateSettings(
      {
        enabled: true,
        stockReplenishAlertEnabled: true,
        stockPurchaseAlertEnabled: true,
        stockImminentAlertEnabled: true,
        stockZeroFastAlertEnabled: true,
        stockAlertTimeAm: '10:00',
        stockAlertTimePm: '15:00',
        stockTargetCoverDays: 4,
        stockImminentDaysThreshold: 5,
      },
      AUTH_NEG,
    );

    h.scheduler.resetCursor();
    await h.scheduler.runTick({ now: new Date('2026-12-13T08:05:00.000Z') }); // 10:05 Cairo (AM slot + fast zero)
    h.scheduler.resetCursor();
    await h.scheduler.runTick({ now: new Date('2026-12-13T13:05:00.000Z') }); // 15:05 Cairo (PM slot + fast zero)

    const negOutboxRows = await h.db
      .selectFrom('owner_alert_outbox')
      .select(['id', 'event_type'])
      .where('tenant_id', '=', 't_neg')
      .execute();
    assert.equal(
      negOutboxRows.length,
      0,
      'OwnerAlertSchedulerService MUST NOT enqueue ANY outbox message for untracked_inventory_mode tenant',
    );

    // Manual Telegram press on `📦 نواقص المخزن` sends clean explanatory message
    h.telegramCalls.length = 0;
    const negManualRes = await h.webhook.handleTelegramUpdate('secret-360', {
      message: { chat: { id: '9001' }, text: TG_BTN_STOCK_LOW },
    });
    assert.equal(negManualRes.action, 'query_live');
    const negManualHtml = String(h.telegramCalls[0]?.body?.text || '');
    assert.ok(negManualHtml.includes('بدون أرصدة مخزنية مسجلة'), 'manual stock query explains untracked mode');
    assert.ok(negManualHtml.includes('البيع بالسالب'), 'manual stock query explains negative-stock sales');

    // Web `/purchases/reorder` returns untrackedInventoryMode=true + 0 default suggestions + opt-in reveals all
    const webNegDefault = await h.purchasesReorder.getReorderSuggestions(AUTH_NEG, { daysAnalysis: 14 });
    assert.equal(webNegDefault.untrackedInventoryMode, true);
    assert.equal(webNegDefault.allSuggestions.length, 0);
    assert.equal(webNegDefault.summary.excludedUntrackedZeroCount, 2);

    const webNegOptIn = await h.purchasesReorder.getReorderSuggestions(AUTH_NEG, {
      daysAnalysis: 14,
      includeUntrackedZeroStock: 'true',
    });
    assert.equal(webNegOptIn.untrackedInventoryMode, true);
    assert.equal(webNegOptIn.allSuggestions.length, 2);

    // 7. Partial inventory tenant (`t_partial`) with real indexed `stock_movements` query
    await h.pg.exec(`
      INSERT INTO tenants (id, slug, business_name) VALUES ('t_partial', 'partial', 'متجر جرد جزئي');
    INSERT INTO tenant_subscriptions (tenant_id, status, ends_at) VALUES ('t_partial', 'active', NOW() + INTERVAL '30 days');
      INSERT INTO settings (tenant_id, account_id, key, value) VALUES ('t_partial', 'a_p', 'currency', '"EGP"');
      INSERT INTO branches (id, tenant_id, account_id, name, default_stock_location_id) VALUES (30, 't_partial', 'a_p', 'الفرع', 310);
      INSERT INTO stock_locations (id, tenant_id, account_id, name, branch_id, location_type) VALUES (310, 't_partial', 'a_p', 'المحل', 30, 'branch_stock');
      INSERT INTO products (id, tenant_id, account_id, name, barcode, item_type, stock_qty, min_stock_qty, cost_price, retail_price) VALUES
        (301, 't_partial', 'a_p', 'صنف مجرود متوفر', 'P301', 'product', 40, 5, 10, 15),
        (302, 't_partial', 'a_p', 'صنف مجرود نفد بعد شراء', 'P302', 'product', 0, 0, 20, 30),
        (303, 't_partial', 'a_p', 'صنف بيع بالسالب غير مجرود', 'P303', 'product', -8, 0, 15, 25);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES
        ('t_partial', 'a_p', 301, 30, 310, 40, 0),
        ('t_partial', 'a_p', 302, 30, 310, 0, 0),
        ('t_partial', 'a_p', 303, 30, 310, -8, 0);
      INSERT INTO stock_movements (tenant_id, account_id, product_id, movement_type, qty, before_qty, after_qty) VALUES
        ('t_partial', 'a_p', 301, 'opening_balance', 40, 0, 40),
        ('t_partial', 'a_p', 302, 'purchase', 20, 0, 20),
        ('t_partial', 'a_p', 302, 'sale', -20, 20, 0),
        ('t_partial', 'a_p', 303, 'sale', -8, 0, -8);
      INSERT INTO sales (id, tenant_id, account_id, status, total, paid_amount, created_at) VALUES
        (301, 't_partial', 'a_p', 'posted', 1000, 1000, NOW() - INTERVAL '1 day');
      INSERT INTO sale_items (tenant_id, sale_id, product_id, product_name, qty, line_total) VALUES
        ('t_partial', 301, 302, 'صنف مجرود نفد بعد شراء', 20, 600),
        ('t_partial', 301, 303, 'صنف بيع بالسالب غير مجرود', 50, 400);
    `);

    const AUTH_PARTIAL: AuthContext = { ...AUTH_OWNER, tenantId: 't_partial', accountId: 'a_p' };
    const partialTgPlan = await h.stockQueries.computeSmartStockPlan('t_partial', { windowDays: 14 });
    const partialWebPlan = await h.purchasesReorder.getReorderSuggestions(AUTH_PARTIAL, { daysAnalysis: 14 });

    assert.equal(partialTgPlan.untrackedInventoryMode, false);
    assert.deepEqual(
      partialTgPlan.externalPurchases.map((i) => i.productId),
      [302],
      'Telegram partial-inventory plan includes prior-supply depleted item 302 and excludes negative-sale 303',
    );
    assert.deepEqual(
      partialWebPlan.allSuggestions.map((i) => i.productId),
      [302],
      'Web partial-inventory plan matches Telegram 100%',
    );

    console.log('owner-alerts-smart-stock-integration.spec: ALL PGlite integration tests passed!');
  } finally {
    await h.db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
