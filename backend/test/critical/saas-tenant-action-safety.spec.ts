import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { SaasAdminLifecycle } from '../../src/modules/saas-admin/saas-admin/saas-admin-lifecycle';
import { SettingsDemoDataTenant } from '../../src/modules/settings/services/demo-data/settings-demo-data-tenant';

/* INV-SAAS-TENANT-ACTION-SAFETY */
const AUTH: AuthContext = {
  userId: 1,
  sessionId: 's',
  username: 'superadmin',
  role: 'super_admin',
  permissions: ['*'],
  tenantId: 'zs',
  accountId: 'zs',
};

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, business_name TEXT, status TEXT, updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE sessions (id TEXT PRIMARY KEY, tenant_id TEXT, user_id BIGINT);
      CREATE TABLE users (id BIGINT PRIMARY KEY, username TEXT, account_id TEXT, tenant_id TEXT, created_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE settings (tenant_id TEXT, account_id TEXT, key TEXT, value TEXT, UNIQUE(tenant_id, key));
      CREATE TABLE sales (id BIGINT PRIMARY KEY, tenant_id TEXT);
      CREATE TABLE journal_entries (id BIGINT PRIMARY KEY, tenant_id TEXT);
      INSERT INTO tenants VALUES ('t-active','active-shop','Active','active',now()), ('t-trial','trial-shop','Trial','trial',now());
      INSERT INTO users VALUES (1,'owner','t-active:main','t-active',now()), (2,'owner2','t-trial:main','t-trial',now());
    `);

    const tenantSvc = new SettingsDemoDataTenant(db as never, { log: async () => undefined } as never, {
      assertSuperAdminAndPassword: async () => undefined,
      takeAutoBackup: async () => undefined,
      seedComprehensiveDemoData: async () => ({ ok: true, message: 'seeded' }),
    });
    await assert.rejects(
      () => tenantSvc.seedTenantDemoData('t-active', {}, AUTH),
      /DEMO_SEED_TRIAL_ONLY|تجريبية/,
      'demo seed blocked on active tenant',
    );
    await sql`INSERT INTO sales VALUES (1,'t-trial')`.execute(db);
    await assert.rejects(
      () => tenantSvc.seedTenantDemoData('t-trial', {}, AUTH),
      /DEMO_SEED_NOT_EMPTY|مبيعات/,
      'demo seed blocked on non-empty trial',
    );
    await assert.rejects(
      () => tenantSvc.wipeTenantData('t-active', 'x', AUTH, false, 'active-shop'),
      /FACTORY_RESET_ACTIVE_TENANT_LOCKED|مقفول/,
      'factory reset blocked on active tenant',
    );
    await assert.rejects(
      () => tenantSvc.wipeTenantData('t-trial', 'x', AUTH, false, 'wrong'),
      /SLUG_CONFIRMATION_REQUIRED|Slug/,
      'factory reset requires slug confirmation',
    );

    const lifecycle = new SaasAdminLifecycle(
      db as never,
      { log: async () => undefined } as never,
      { invalidateTenant: () => undefined } as never,
      new Logger('TenantActionSafetySpec'),
      {
        assertPlatformAccess: () => undefined,
        getTenantForMutation: async (id: string) =>
          db.selectFrom('tenants').selectAll().where('id', '=', id).executeTakeFirstOrThrow() as never,
        assertNotPlatformTenantTarget: () => undefined,
        normalizeOptional: (v: unknown) => (v == null ? null : String(v)),
        addDays: (d: Date, days: number) => new Date(d.getTime() + days * 86400000),
        getOwnerUserForTenant: async () => ({ id: 1 }) as never,
        generateStrongTemporaryPassword: () => 'TempPass123!',
        assertSuperAdminPassword: async () => undefined,
      },
    );
    await assert.rejects(
      () => lifecycle.archiveTenant('t-trial', { superAdminPassword: 'x', slugConfirmation: 'wrong' }, AUTH),
      /Slug/,
      'archive requires slug confirmation',
    );
    await assert.rejects(
      () => lifecycle.deleteTenant('t-trial', 'x', AUTH),
      /الأرشفة|مهلة الاسترجاع/,
      'purge blocked before archive retention expires',
    );
    await sql`
      INSERT INTO settings VALUES ('t-trial','t-trial:main','tenantArchiveRetention',
        ${JSON.stringify({ archivedAt: new Date().toISOString(), purgeAfter: new Date(Date.now() + 86400000).toISOString(), backupFile: 'x.zsbak' })})
    `.execute(db);
    await sql`UPDATE tenants SET status='suspended' WHERE id='t-trial'`.execute(db);
    await assert.rejects(
      () => lifecycle.deleteTenant('t-trial', 'x', AUTH),
      /الأرشفة|مهلة الاسترجاع/,
      'purge blocked while retention record is in the future',
    );

    await assert.rejects(
      () =>
        lifecycle.purgeTenant(
          't-trial',
          { superAdminPassword: 'x', slugConfirmation: 'trial-shop', permanentConfirmation: 'احذف' },
          AUTH,
        ),
      /حذف نهائي/,
      'immediate purge requires the strong-confirmation phrase',
    );
    const purged = await lifecycle.purgeTenant(
      't-trial',
      { superAdminPassword: 'x', slugConfirmation: 'trial-shop', permanentConfirmation: 'حذف نهائي' },
      AUTH,
    );
    assert.equal(purged.ok, true, 'archived tenant purges immediately with strong confirmation');
    const remaining = await sql<{ id: string }>`SELECT id FROM tenants WHERE id = 't-trial'`.execute(db);
    assert.equal(remaining.rows.length, 0, 'purged tenant row is gone');
    const remainingSales = await sql<{ id: number }>`SELECT id FROM sales WHERE tenant_id = 't-trial'`.execute(db);
    assert.equal(remainingSales.rows.length, 0, 'purged tenant data is gone');

    const controller = readFileSync(
      join(__dirname, '..', '..', 'src/modules/saas-admin/saas-admin.controller.ts'),
      'utf8',
    );
    assert.ok(controller.includes('service.archiveTenant(id, body, req.authContext!)'), 'delete route archives');
    assert.ok(!controller.includes('service.deleteTenant('), 'legacy delete route never purges directly');
    assert.ok(controller.includes('service.purgeTenant(id, body, req.authContext!)'), 'purge route is explicit');
    const transfer = readFileSync(
      join(__dirname, '..', '..', 'src/modules/saas-admin/saas-admin/saas-admin-transfer.ts'),
      'utf8',
    );
    assert.ok(transfer.includes("writeTenantSnapshot(this.db, tenant, 'before-import')"), 'import snapshot first');
    console.log('saas-tenant-action-safety.spec: ALL PASSED');
  } finally {
    await db.destroy().catch(() => undefined);
    await pg.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
