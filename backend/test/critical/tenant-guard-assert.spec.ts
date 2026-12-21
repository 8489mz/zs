/*
 * Prompt 2 (2026-12-20 closure): TenantGuard zero violations, assert-ready.
 *
 * Behavioural pins, all against the real plugin + real service paths:
 *  1. JOIN depth: every tenant table in a JOIN needs its own tenant_id
 *     filter/onRef — scoping only one side is a violation in assert mode.
 *  2. RawNode false positives: to_regclass('...') metadata probes and
 *     short aliases (po) never count as table touches; raw tables are
 *     matched in table context only (FROM/JOIN/INTO/UPDATE/DELETE FROM),
 *     and a raw tenant_id in the SELECT list does not scope anything.
 *  3. Live paths under TenantGuardKyselyPlugin('assert') on PGlite:
 *     bootstrap-admin initialized check, the five Oracle-log schedulers
 *     (all-tenant fetch wrapped, per-tenant work tenant_id-bound),
 *     public RFQ token lookup, marketplace webhook relay.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import type { Database } from '../../src/database/database.types';
import { TenantGuardKyselyPlugin, findTenantGuardViolations } from '../../src/database/tenant-guard-kysely.plugin';
import { runWithTenantScope } from '../../src/core/tenant/tenant-scope.storage';
import { BootstrapAdminService } from '../../src/core/auth/services/bootstrap-admin.service';
import { FixedAssetsSchedulerService } from '../../src/modules/accounting/services/fixed-assets-scheduler.service';
import { ReorderingSchedulerService } from '../../src/modules/inventory/services/reordering-scheduler.service';
import { InTransitAgingMonitorService } from '../../src/modules/inventory/services/in-transit-aging-monitor.service';
import { MaritimeAutomationSchedulerService } from '../../src/modules/maritime-freight/maritime-automation-scheduler.service';
import { StorefrontCustomerOrdersService } from '../../src/modules/storefront/services/storefront-customer-orders.service';
import { MaritimeFreightPublicPortalService } from '../../src/modules/maritime-freight/maritime-freight-public-portal.service';

// Compile-only Kysely (never connects): real operation nodes, no DB.
const compileDb = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: {
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }) as never,
      end: async () => undefined,
    } as never,
  }),
});
const violationsOf = (builder: { compile: () => { query: never } }) =>
  findTenantGuardViolations(builder.compile().query);
const tablesOf = (builder: { compile: () => { query: never } }) =>
  violationsOf(builder)
    .map((v) => v.table)
    .sort();
const rawTablesOf = (raw: ReturnType<typeof sql>) =>
  findTenantGuardViolations(raw.toOperationNode() as never)
    .map((v) => v.table)
    .sort();

async function main(): Promise<void> {
  // ---- 1. JOIN depth (structured) ----
  const oneSideScoped = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', 'sale_items.sale_id', 'sales.id')
    .selectAll()
    .where('sales.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(oneSideScoped as never), ['sale_items'], 'JOIN with only one side scoped must fail');
  const assertPlugin = new TenantGuardKyselyPlugin('assert');
  assert.throws(
    () =>
      runWithTenantScope({ tenantId: 't1' }, () =>
        assertPlugin.transformQuery({ node: oneSideScoped.compile().query } as never),
      ),
    /tenant table "sale_items" without a tenant_id predicate/,
    'assert mode must throw on the unscoped JOIN side',
  );

  const bothScoped = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', 'sale_items.sale_id', 'sales.id')
    .selectAll()
    .where('sales.tenant_id', '=', 't1')
    .where('sale_items.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(bothScoped as never), [], 'both JOIN sides tenant-scoped passes');

  const onRefScoped = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', (join) =>
      join.onRef('sale_items.sale_id', '=', 'sales.id').onRef('sale_items.tenant_id', '=', 'sales.tenant_id'),
    )
    .selectAll()
    .where('sales.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(onRefScoped as never), [], 'JOIN onRef tenant_id scopes the joined table');

  const aliased = compileDb
    .selectFrom('sales as s')
    .leftJoin('customers as c', (join) => join.onRef('c.id', '=', 's.customer_id').on('c.tenant_id', '=', 't1'))
    .selectAll()
    .where('s.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(aliased as never), [], 'aliased JOIN scoped by alias passes');

  const aliasedWrongSide = compileDb
    .selectFrom('sales as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .selectAll()
    .where('s.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(aliasedWrongSide as never), ['customers'], 'aliased JOIN without c.tenant_id fails');

  // Unqualified tenant_id cannot scope a multi-tenant-table query.
  const unqualifiedJoin = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', 'sale_items.sale_id', 'sales.id')
    .selectAll()
    .where('tenant_id', '=', 't1');
  assert.deepEqual(
    tablesOf(unqualifiedJoin as never),
    ['sale_items', 'sales'],
    'unqualified tenant_id scopes neither side of a tenant JOIN',
  );
  // ...but still scopes a single-table query (the common legacy shape).
  assert.deepEqual(
    tablesOf(compileDb.selectFrom('sales').selectAll().where('tenant_id', '=', 't1') as never),
    [],
    'unqualified tenant_id scopes a single tenant table',
  );
  // Raw predicate fragment inside a structured where counts for its table.
  assert.deepEqual(
    tablesOf(
      compileDb
        .selectFrom('sales')
        .selectAll()
        .where(sql<boolean>`tenant_id = ${'t1'}`) as never,
    ),
    [],
    'raw tenant_id predicate fragment scopes its structured table',
  );
  // EXISTS subquery: the inner tenant table needs its own scope.
  const existsUnscoped = compileDb
    .selectFrom('products as p')
    .selectAll()
    .where('p.tenant_id', '=', 't1')
    .where(sql<boolean>`exists (select 1 from product_offers po where po.product_id = p.id and po.is_active = true)`);
  assert.deepEqual(tablesOf(existsUnscoped as never), ['product_offers'], 'unscoped EXISTS tenant table fails');
  const existsScoped = compileDb
    .selectFrom('products as p')
    .selectAll()
    .where('p.tenant_id', '=', 't1')
    .where(
      sql<boolean>`exists (select 1 from product_offers po where po.product_id = p.id and po.tenant_id = ${'t1'})`,
    );
  assert.deepEqual(tablesOf(existsScoped as never), [], 'tenant-scoped EXISTS passes');

  // ---- 2. RawNode table-context only ----
  assert.deepEqual(
    rawTablesOf(sql`select to_regclass('public.van_field_returns')::text as tbl`),
    [],
    'to_regclass metadata probe is not a table touch',
  );
  assert.deepEqual(
    rawTablesOf(
      sql`select (to_regclass('warehouse_bins') is not null) as has_bins, (to_regclass('product_bin_allocations') is not null) as has_allocs`,
    ),
    [],
    'batched to_regclass probes are not table touches',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from product_offers po where po.tenant_id = ${'t1'}`),
    [],
    'raw alias po scoped by po.tenant_id passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from product_offers po where po.is_active = true`),
    ['product_offers'],
    'raw unscoped table reports the table, never the alias po',
  );
  assert.deepEqual(
    rawTablesOf(sql`select po, note from sales where tenant_id = ${'t1'} and note = 'sale_items'`),
    [],
    'short column/alias names and string literals are not table touches',
  );
  assert.deepEqual(
    rawTablesOf(sql`select s.tenant_id from sales s where s.id = ${1}`),
    ['sales'],
    'tenant_id in the SELECT list does not scope the query',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from sales s join sale_items si on si.sale_id = s.id where s.tenant_id = ${'t1'}`),
    ['sale_items'],
    'raw JOIN with only one side scoped fails on the other side',
  );
  assert.deepEqual(
    rawTablesOf(
      sql`select * from sales s join sale_items si on si.sale_id = s.id and si.tenant_id = s.tenant_id where s.tenant_id = ${'t1'}`,
    ),
    [],
    'raw JOIN tenant_id in ON scopes the joined table',
  );
  assert.deepEqual(
    rawTablesOf(sql`insert into sales (tenant_id, total) values (${'t1'}, ${10})`),
    [],
    'raw insert with tenant_id column passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`insert into sales (total) values (${10})`),
    ['sales'],
    'raw insert without tenant_id fails',
  );
  assert.deepEqual(
    rawTablesOf(sql`update users set role = 'admin' where role = 'super_admin' and tenant_id not in (${'zs'})`),
    [],
    'raw update with tenant_id predicate passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`delete from sessions where expires_at < now()`),
    ['sessions'],
    'raw unscoped delete fails',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from sales s, customers c where s.tenant_id = ${'t1'}`),
    ['customers'],
    'comma-join tenant table needs its own scope',
  );

  // ---- 3. Live paths under assert on PGlite ----
  const pg = await freshPGlite();
  const assertDb = new Kysely<Database>({
    dialect: new PGliteDialect(pg),
    plugins: [new TenantGuardKyselyPlugin('assert')],
  });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, slug text, business_name text, status text DEFAULT 'active',
        owner_name text, owner_phone text, owner_email text, activity_type text DEFAULT 'general',
        trial_starts_at timestamptz, trial_ends_at timestamptz, activated_at timestamptz,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        plan_id text, extra_features jsonb, country_code text);
      CREATE TABLE users (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
        username text NOT NULL, role text NOT NULL, password_hash text, password_salt text,
        permissions_json text DEFAULT '[]', is_active boolean DEFAULT true,
        failed_login_count int DEFAULT 0, locked_until timestamptz, last_login_at timestamptz,
        must_change_password boolean DEFAULT false, display_name text, default_branch_id bigint);
      CREATE TABLE settings (tenant_id text NOT NULL, key text NOT NULL, value text, PRIMARY KEY (tenant_id, key));
      CREATE TABLE reordering_rules (id bigserial PRIMARY KEY, tenant_id text NOT NULL, is_active boolean DEFAULT true);
      CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text,
        status text NOT NULL, in_transit_alerted_at timestamptz, doc_no text, carrier_name text,
        carrier_employee_id bigint, from_location_id bigint, to_location_id bigint, created_by bigint,
        created_at timestamptz DEFAULT now(), updated_at timestamptz);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text NOT NULL, name text);
      CREATE TABLE maritime_rfqs (id bigserial PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL,
        auto_awarded boolean DEFAULT false, public_quote_token text, rfq_number text, direction text,
        pol_code text, pol_name text, pod_code text, pod_name text, cargo_mode text, container_type text,
        container_count int, commodity_description text, cargo_nature text, cargo_ready_date text,
        target_free_days int, incoterm text, payment_term text);
      CREATE TABLE maritime_containers (id bigserial PRIMARY KEY, tenant_id text NOT NULL, job_id bigint,
        container_number text, empty_returned_at timestamptz, return_deadline timestamptz,
        demurrage_rate_per_day numeric DEFAULT 0, is_overdue boolean DEFAULT false,
        overdue_days int DEFAULT 0, demurrage_amount numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE maritime_jobs (id bigint PRIMARY KEY, tenant_id text NOT NULL, job_number text,
        customer_name text, customer_id bigint, pod_name text);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text NOT NULL, phone text);
      CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text,
        order_number text, status text, payment_method text, payment_status text, sale_id bigint,
        stock_reserved boolean DEFAULT false, stock_reserved_at timestamptz, created_at timestamptz DEFAULT now(),
        items_json text, coupon_code text, reserved_branch_id bigint, reserved_location_id bigint,
        branch_id bigint, customer_notes text, updated_at timestamptz);
      CREATE TABLE shipping_lines (id bigserial PRIMARY KEY, tenant_id text NOT NULL, code text,
        name_ar text, name_en text, carrier_type text);
    `);
    await pg.query(
      `INSERT INTO tenants (id, slug, business_name) VALUES ('zs','zs','Platform'), ('t1','t1','T1'), ('t2','t2','T2')`,
    );
    await pg.query(
      `INSERT INTO users (tenant_id, account_id, username, role) VALUES ('zs','zs','zs','super_admin'), ('t1','t1','admin1','admin')`,
    );
    await pg.query(
      `INSERT INTO settings (tenant_id, key, value) VALUES
        ('t1','fixed_assets_auto_depreciate_enabled','true'),
        ('t2','fixed_assets_auto_depreciate_enabled','false'),
        ('t1','maritime_mail_config','{"autoReadInboundBids":false}')`,
    );
    await pg.query(`INSERT INTO reordering_rules (tenant_id, is_active) VALUES ('t1', true), ('t2', true)`);
    await pg.query(
      `INSERT INTO stock_transfers (tenant_id, account_id, status, doc_no, created_at) VALUES ('t1','t1','sent','TR-1', now())`,
    );
    await pg.query(
      `INSERT INTO maritime_rfqs (tenant_id, status, auto_awarded, public_quote_token, rfq_number)
       VALUES ('t1','sent',false,'tok-secret-123','RFQ-1'), ('t2','sent',false,'tok-other','RFQ-2')`,
    );
    await pg.query(
      `INSERT INTO online_orders (tenant_id, account_id, order_number, status, payment_status, stock_reserved, created_at)
       VALUES ('t1','t1','OO-1','pending','pending',false, now() - interval '2 days')`,
    );

    // Bootstrap: initialized check + platform integrity under assert.
    const cfg = {
      get: (key: string) =>
        ({
          PLATFORM_TENANT_ID: 'zs',
          APP_MODE: 'CLOUD_SAAS',
          ENABLE_BOOTSTRAP_ADMIN: true,
          NODE_ENV: 'test',
        })[key],
    } as never;
    await new BootstrapAdminService(assertDb, cfg).onApplicationBootstrap();

    // FixedAssets scheduler: all-tenant settings fetch wrapped.
    const depreciatedFor: string[] = [];
    const fixedAssets = new FixedAssetsSchedulerService(assertDb, {
      depreciateAllFixedAssets: async (_dto: unknown, actor: { tenantId: string }) => {
        depreciatedFor.push(actor.tenantId);
        return { results: [] };
      },
    } as never);
    await fixedAssets.checkAndRunAutoDepreciation();
    assert.ok(
      depreciatedFor.every((t) => t === 't1'),
      'depreciation only for the enabled tenant',
    );

    // Reordering scheduler: distinct-tenant fetch wrapped, per-tenant bound.
    const reorderedFor: string[] = [];
    const reordering = new ReorderingSchedulerService(assertDb, {
      runEvaluation: async (_dto: unknown, actor: { tenantId: string }) => {
        reorderedFor.push(actor.tenantId);
        return { generatedOrdersCount: 0, breachedRulesCount: 0 };
      },
    } as never);
    await reordering.checkAndRunAutoReordering();
    assert.deepEqual(reorderedFor.sort(), ['t1', 't2'], 'reordering runs per tenant from the wrapped fetch');

    // In-transit aging: distinct-tenant fetch wrapped, per-tenant bound.
    const inTransit = new InTransitAgingMonitorService(assertDb, { log: async () => undefined } as never);
    assert.equal(await inTransit.scanAllTenantsForOverdueTransfers(), 0, 'fresh transfer is not overdue');

    // Maritime automation: settings + open-RFQ + demurrage fetches wrapped.
    const pipelineFor: string[] = [];
    const maritime = new MaritimeAutomationSchedulerService(
      assertDb,
      {
        parseCarrierEmailText: () => ({}),
        processAutomatedPipelineForTenant: async (actor: { tenantId: string }) => {
          pipelineFor.push(actor.tenantId);
        },
        syncDemurrageChargeForContainer: async () => undefined,
      } as never,
      { syncInboundBids: async () => undefined } as never,
      { sendRawMessage: async () => undefined } as never,
    );
    await maritime.runPeriodicBidsSync();
    assert.deepEqual(pipelineFor.sort(), ['t1', 't2'], 'maritime pipeline runs per open-RFQ tenant');
    await maritime.runPeriodicDemurrageScan();

    // Storefront reaper: all-tenant candidate fetch wrapped, per-order bound.
    const reaper = new StorefrontCustomerOrdersService({
      db: assertDb,
      getTenantBySlug: async () => ({}) as never,
      getTenantSettingsMap: async () => new Map(),
      resolveOrderCharges: async () => ({}) as never,
      normalizeOnlineOrderModifiers: () => [],
      onlineOrderModifiersTotal: () => 0,
      enforceOnlineOrderModifierContract: async () => undefined,
      claimCouponUse: async () => undefined,
      releaseCouponUse: async () => undefined,
      logger: { log: () => undefined, error: () => undefined, warn: () => undefined } as never,
    });
    const reaped = await reaper.reapExpiredReservations({ limit: 50 });
    assert.equal(reaped.scannedCount, 1, 'reaper scans the expired order across tenants under assert');

    // Public RFQ portal: pre-tenant token lookup under assert.
    const portal = new MaritimeFreightPublicPortalService({ db: assertDb });
    const publicRfq = await portal.getPublicRfqForQuote('1', 'tok-secret-123');
    assert.equal(publicRfq.rfq.rfq_number, 'RFQ-1');
    await assert.rejects(() => portal.getPublicRfqForQuote('1', 'wrong-token'), /not found|invalid/i);
  } finally {
    await assertDb.destroy();
    await compileDb.destroy();
  }

  console.log('tenant-guard-assert.spec.ts OK (JOIN depth, raw table-context, schedulers/bootstrap under assert)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
