import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { SaasAdminLifecycle } from '../../src/modules/saas-admin/saas-admin/saas-admin-lifecycle';
import { PublicTrialSignupService } from '../../src/modules/public/public-trial-signup.service';

/*
 * INV-CORE4-TENANT-LIFECYCLE-CLEANUP + INV-CORE4-TRANSFER-PLAN-GATE
 * 1. Suspend/expire delete DB sessions in the status transaction and
 *    invalidate tenant caches; activation pins a plan when none exists.
 * 2. deleteTenant removes manufacturing child rows (bom lines, work
 *    order consumptions/operations) and disk purchase attachments
 *    post-commit, preserving another tenant's shared file reference.
 * 3. Trial signup SMTP-failure cleanup removes accounting foundation
 *    rows with every other provisioned row, in one transaction.
 * 4. Transfer manifest plan/extraFeatures apply only on explicit
 *    super-admin/activation opt-in (source pins at both import sites).
 */

const PLATFORM_AUTH: AuthContext = {
  userId: 1,
  sessionId: 'sess-platform',
  username: 'superadmin',
  role: 'super_admin',
  permissions: ['*'],
  tenantId: 'zs',
  accountId: 'zs',
};

function makeLifecycle(db: Kysely<any>, cacheCalls: string[], tenantRow: Record<string, unknown>) {
  return new SaasAdminLifecycle(
    db as never,
    { log: async () => undefined } as never,
    { invalidateTenant: (tid: string) => cacheCalls.push(`auth:${tid}`) } as never,
    new Logger('LifecycleCleanupSpec'),
    {
      assertPlatformAccess: () => undefined,
      getTenantForMutation: async () => tenantRow as never,
      assertNotPlatformTenantTarget: () => undefined,
      normalizeOptional: (v: unknown) => (v == null ? null : String(v)),
      addDays: (d: Date, days: number) => new Date(d.getTime() + days * 86400000),
      getOwnerUserForTenant: async () => ({ id: 1 }) as never,
      generateStrongTemporaryPassword: () => 'TempPass123!',
      assertSuperAdminPassword: async () => undefined,
      invalidateTenantCaches: (tenantId: string, slug: string | null) => cacheCalls.push(`caches:${tenantId}:${slug}`),
    },
  );
}

async function count(db: Kysely<any>, query: ReturnType<typeof sql>): Promise<number> {
  const result = await query.execute(db);
  return Number((result.rows[0] as { n: string }).n);
}

async function testSuspendExpireActivate(
  db: Kysely<any>,
  pg: { exec: (s: string) => Promise<unknown> },
): Promise<void> {
  await pg.exec(`
    CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, status TEXT, plan_id TEXT,
      owner_email TEXT, owner_phone TEXT,
      trial_ends_at TIMESTAMPTZ, activated_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE sessions (id TEXT PRIMARY KEY, tenant_id TEXT, user_id BIGINT);
    INSERT INTO tenants (id, slug, status, plan_id) VALUES ('t-susp', 'susp', 'active', NULL);
    INSERT INTO sessions (id, tenant_id, user_id) VALUES ('s1', 't-susp', 1), ('s2', 't-susp', 2), ('s3', 'other', 3);
  `);
  const cacheCalls: string[] = [];
  const lifecycle = makeLifecycle(db, cacheCalls, { id: 't-susp', slug: 'susp', status: 'active', plan_id: null });

  await lifecycle.suspendTenant('t-susp', {} as never, PLATFORM_AUTH);
  assert.equal(
    await count(db, sql`SELECT COUNT(*) AS n FROM sessions WHERE tenant_id = 't-susp'`),
    0,
    'suspend deletes sessions',
  );
  assert.equal(
    await count(db, sql`SELECT COUNT(*) AS n FROM sessions WHERE tenant_id = 'other'`),
    1,
    'other tenant sessions untouched',
  );
  assert.ok(
    cacheCalls.includes('auth:t-susp') && cacheCalls.includes('caches:t-susp:susp'),
    'suspend invalidates caches',
  );

  await sql`INSERT INTO sessions (id, tenant_id, user_id) VALUES ('s4', 't-susp', 1)`.execute(db);
  await lifecycle.expireTenant('t-susp', {} as never, PLATFORM_AUTH);
  assert.equal(
    await count(db, sql`SELECT COUNT(*) AS n FROM sessions WHERE tenant_id = 't-susp'`),
    0,
    'expire deletes sessions',
  );

  await lifecycle.activateTenant('t-susp', {} as never, PLATFORM_AUTH);
  const tenant = await sql<{
    status: string;
    plan_id: string;
  }>`SELECT status, plan_id FROM tenants WHERE id = 't-susp'`.execute(db);
  assert.equal(tenant.rows[0].status, 'active');
  assert.equal(tenant.rows[0].plan_id, 'plan_ultimate', 'activation pins a plan instead of failing closed everywhere');
  console.log('  PASS §1: suspend/expire sessions+caches, activation plan pin');
}

async function testDeleteTenant(db: Kysely<any>, pg: { exec: (s: string) => Promise<unknown> }): Promise<void> {
  await pg.exec(`
    CREATE TABLE products (id BIGINT PRIMARY KEY, tenant_id TEXT);
    CREATE TABLE manufacturing_boms (id BIGINT PRIMARY KEY, tenant_id TEXT, product_id BIGINT REFERENCES products(id));
    CREATE TABLE manufacturing_bom_lines (tenant_id text, id BIGINT PRIMARY KEY, bom_id BIGINT REFERENCES manufacturing_boms(id) ON DELETE CASCADE,
      component_product_id BIGINT REFERENCES products(id) ON DELETE RESTRICT);
    CREATE TABLE manufacturing_work_orders (id BIGINT PRIMARY KEY, tenant_id TEXT, bom_id BIGINT);
    CREATE TABLE manufacturing_wo_consumptions (id BIGINT PRIMARY KEY, tenant_id TEXT,
      work_order_id BIGINT REFERENCES manufacturing_work_orders(id) ON DELETE CASCADE,
      component_product_id BIGINT REFERENCES products(id) ON DELETE RESTRICT);
    CREATE TABLE manufacturing_wo_operations (id BIGINT PRIMARY KEY, tenant_id TEXT,
      work_order_id BIGINT REFERENCES manufacturing_work_orders(id) ON DELETE CASCADE);
    CREATE TABLE purchase_attachments (id BIGINT PRIMARY KEY, tenant_id TEXT, file_url TEXT);
    INSERT INTO tenants (id, slug, status, plan_id) VALUES ('t-del', 'del', 'suspended', 'plan_basic'),
      ('t-keep', 'keep', 'active', 'plan_basic');
    INSERT INTO products (id, tenant_id) VALUES (10, 't-del'), (20, 't-keep');
    INSERT INTO manufacturing_boms (id, tenant_id, product_id) VALUES (1, 't-del', 10), (2, 't-keep', 20);
    INSERT INTO manufacturing_bom_lines (id, bom_id, component_product_id) VALUES (1, 1, 10), (2, 2, 20);
    INSERT INTO manufacturing_work_orders (id, tenant_id, bom_id) VALUES (1, 't-del', 1), (2, 't-keep', 2);
    INSERT INTO manufacturing_wo_consumptions (id, tenant_id, work_order_id, component_product_id)
      VALUES (1, 't-del', 1, 10), (2, 't-keep', 2, 20);
    INSERT INTO manufacturing_wo_operations (id, tenant_id, work_order_id) VALUES (1, 't-del', 1), (2, 't-keep', 2);
    INSERT INTO purchase_attachments (id, tenant_id, file_url) VALUES
      (1, 't-del', 'core4-del-only.pdf'), (2, 't-del', 'core4-shared.pdf'), (3, 't-keep', 'core4-shared.pdf');
  `);

  const uploadDir = join(process.cwd(), 'uploads', 'purchases');
  mkdirSync(uploadDir, { recursive: true });
  writeFileSync(join(uploadDir, 'core4-del-only.pdf'), 'x');
  writeFileSync(join(uploadDir, 'core4-shared.pdf'), 'y');
  try {
    const cacheCalls: string[] = [];
    const lifecycle = makeLifecycle(db, cacheCalls, {
      id: 't-del',
      slug: 'del',
      status: 'suspended',
      plan_id: 'plan_basic',
    });
    process.env.NODE_ENV = 'test';
    const result = await lifecycle.deleteTenant('t-del', PLATFORM_AUTH);
    assert.equal(result.ok, true);
    for (const table of ['manufacturing_bom_lines', 'manufacturing_wo_consumptions', 'manufacturing_wo_operations']) {
      assert.equal(
        await count(db, sql`SELECT COUNT(*) AS n FROM ${sql.table(table)}`),
        1,
        `${table}: only keep-tenant row remains`,
      );
    }
    assert.equal(await count(db, sql`SELECT COUNT(*) AS n FROM tenants WHERE id = 't-del'`), 0);
    assert.equal(await count(db, sql`SELECT COUNT(*) AS n FROM tenants WHERE id = 't-keep'`), 1);
    assert.ok(!existsSync(join(uploadDir, 'core4-del-only.pdf')), 'unreferenced attachment file unlinked post-commit');
    assert.ok(existsSync(join(uploadDir, 'core4-shared.pdf')), 'file still referenced by keep tenant preserved');
    assert.ok(cacheCalls.includes('caches:t-del:del'), 'delete invalidates caches');
  } finally {
    rmSync(join(uploadDir, 'core4-del-only.pdf'), { force: true });
    rmSync(join(uploadDir, 'core4-shared.pdf'), { force: true });
  }
  console.log('  PASS §2: deleteTenant manufacturing children + disk attachments');
}

async function testTrialCleanup(db: Kysely<any>, pg: { exec: (s: string) => Promise<unknown> }): Promise<void> {
  await pg.exec(`
    CREATE TABLE branches (id BIGINT PRIMARY KEY, tenant_id TEXT, default_stock_location_id BIGINT);
    CREATE TABLE stock_locations (id BIGINT PRIMARY KEY, tenant_id TEXT);
    CREATE TABLE user_branches (tenant_id TEXT, user_id BIGINT);
    CREATE TABLE settings (tenant_id TEXT, key TEXT);
    CREATE TABLE tenant_subscriptions (id BIGINT PRIMARY KEY, tenant_id TEXT);
    CREATE TABLE users (id BIGINT PRIMARY KEY, tenant_id TEXT);
    CREATE TABLE trial_signups (id BIGINT PRIMARY KEY, tenant_id TEXT, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE accounting_settings (id BIGINT PRIMARY KEY, tenant_id TEXT);
    CREATE TABLE accounting_accounts (id BIGINT PRIMARY KEY, tenant_id TEXT, parent_id BIGINT REFERENCES accounting_accounts(id));
    INSERT INTO tenants (id, slug, status, plan_id) VALUES ('t-trial', 'trial', 'trial', 'plan_pro');
    INSERT INTO branches (id, tenant_id, default_stock_location_id) VALUES (1, 't-trial', 1);
    INSERT INTO stock_locations (id, tenant_id) VALUES (1, 't-trial');
    INSERT INTO user_branches (tenant_id, user_id) VALUES ('t-trial', 1);
    INSERT INTO settings (tenant_id, key) VALUES ('t-trial', 'k');
    INSERT INTO tenant_subscriptions (id, tenant_id) VALUES (1, 't-trial');
    INSERT INTO users (id, tenant_id) VALUES (1, 't-trial');
    INSERT INTO trial_signups (id, tenant_id) VALUES (1, 't-trial');
    INSERT INTO accounting_settings (id, tenant_id) VALUES (1, 't-trial');
    INSERT INTO accounting_accounts (id, tenant_id, parent_id) VALUES (1, 't-trial', NULL), (2, 't-trial', 1);
  `);

  const service = new PublicTrialSignupService(
    db as never,
    { hit: async () => ({ allowed: true }) } as never,
    {
      normalizePhoneDigits: (v: unknown) => String(v).replace(/\D/g, ''),
      createTrialTenant: async () => ({
        tenant: { id: 't-trial', slug: 'trial', businessName: 'Trial Co', trialEndsAt: new Date() },
        owner: { username: 'owner', temporaryPassword: 'TempPass123!' },
      }),
    } as never,
    {
      sendTrialCredentials: async () => {
        throw new Error('SMTP down');
      },
    } as never,
  );
  const previousMode = process.env.MAIL_DELIVERY_MODE;
  process.env.MAIL_DELIVERY_MODE = 'smtp';
  try {
    await assert.rejects(
      () =>
        service.signup(
          { businessName: 'Trial Co', ownerEmail: 'owner@example.com', ownerPhone: '01000000000' } as never,
          '127.0.0.1',
        ),
      /تعذر إرسال بيانات الدخول/,
    );
  } finally {
    if (previousMode === undefined) delete process.env.MAIL_DELIVERY_MODE;
    else process.env.MAIL_DELIVERY_MODE = previousMode;
  }
  for (const table of [
    'branches',
    'stock_locations',
    'user_branches',
    'settings',
    'tenant_subscriptions',
    'users',
    'trial_signups',
    'accounting_settings',
    'accounting_accounts',
  ]) {
    assert.equal(
      await count(db, sql`SELECT COUNT(*) AS n FROM ${sql.table(table)} WHERE tenant_id = 't-trial'`),
      0,
      `${table} cleaned on SMTP failure`,
    );
  }
  assert.equal(await count(db, sql`SELECT COUNT(*) AS n FROM tenants WHERE id = 't-trial'`), 0, 'tenant row cleaned');
  console.log('  PASS §3: trial SMTP cleanup removes accounting + provisioning rows');
}

function testTransferPins(): void {
  const pkg = readFileSync(join(__dirname, '..', '..', 'src/core/tenant-transfer/tenant-package.ts'), 'utf8');
  assert.ok(
    pkg.includes('const applyManifestPlan = target.allowTenantPlanUpdate === true;'),
    'desktop import gates manifest plan',
  );
  assert.ok(
    pkg.includes('CASE WHEN ${applyManifestPlan} THEN excluded.extra_features ELSE tenants.extra_features END'),
  );
  const transfer = readFileSync(
    join(__dirname, '..', '..', 'src/modules/saas-admin/saas-admin/saas-admin-transfer.ts'),
    'utf8',
  );
  assert.ok(
    transfer.includes('applyManifestPlan ? (manifest.tenant.extraFeatures ?? []) : []'),
    'new-tenant import ignores manifest extras by default',
  );
  assert.ok(
    transfer.includes('applyManifestPlan: dto.applyManifestPlan === true'),
    'existing-tenant import honors explicit opt-in only',
  );
  console.log('  PASS §4: transfer manifest plan gate pinned at both sites');
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await testSuspendExpireActivate(db, pg);
    await testDeleteTenant(db, pg);
    await testTrialCleanup(db, pg);
    testTransferPins();
  } finally {
    await db.destroy().catch(() => undefined);
    await pg.close();
  }
  console.log('tenant-lifecycle-cleanup.spec: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
