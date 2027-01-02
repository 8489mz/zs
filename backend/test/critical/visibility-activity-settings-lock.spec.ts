/*
 * Activity/settings lock batch, backend half, driven on the real
 * services over PGlite:
 * - the recorded activity switches only in the initial-setup
 *   window (settings permission + zero products/sales/posted
 *   journals), for the platform (platform tenant or impersonation),
 *   or for a desktop copy's own super_admin; after real data on
 *   the cloud it is platform-only with a specific Arabic 403;
 * - a switch intersects its module patch with plan + extra
 *   features + overrides + identity defaults, and grants the
 *   vertical permission keys to tenant admins (union-only);
 * - the settings write allowlist refuses secrets, strips computed
 *   and identity and protected keys, preserves unchanged foreign
 *   activity-scoped keys while stripping+reporting changed ones,
 *   and lets the full form and every partial writer save clean;
 * - deliveryReps / services / maintenance feature walls.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { SettingsService } from '../../src/modules/settings/settings.service';
import { PlanFeatureService } from '../../src/core/auth/services/plan-feature.service';
import { TrialTenantProvisioningService } from '../../src/modules/saas-admin/trial-tenant-provisioning.service';
import { resolvePillarScopedFeatures } from '../../src/core/tenant/industry-profiles';
import { CONTRACTING_PERMISSIONS, MARITIME_PERMISSIONS } from '../../src/core/auth/constants/vertical-permissions';
import { up as verticalBackfillUp } from '../../src/database/migrations/2040000000384_vertical_permission_backfill';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { GUARD_TAIL_INV } from '../pins';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const ACCOUNT = 'a1';

function actor(tenantId: string, extra: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: 1,
    sessionId: 's1',
    username: 'owner',
    role: 'admin',
    permissions: ['canManageSettings'],
    tenantId,
    accountId: ACCOUNT,
    ...extra,
  } as unknown as AuthContext;
}

async function makeDb(): Promise<Kysely<Database>> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, slug text, business_name text, owner_name text, owner_phone text, owner_email text, status text, plan_id text, extra_features text, activity_type text, country_code text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE settings (key text NOT NULL, value text, tenant_id text NOT NULL, account_id text NOT NULL, PRIMARY KEY (tenant_id, key));
    CREATE TABLE users (id bigserial PRIMARY KEY, tenant_id text, account_id text, username text, role text, permissions_json jsonb DEFAULT '[]'::jsonb, is_active boolean DEFAULT true);
    CREATE TABLE plan_features (plan_id text NOT NULL, feature_code text NOT NULL, PRIMARY KEY (plan_id, feature_code));
    CREATE TABLE tenant_feature_overrides (id bigserial PRIMARY KEY, tenant_id text NOT NULL, feature_code text NOT NULL, granted boolean NOT NULL);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, status text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE products (id bigserial PRIMARY KEY, tenant_id text);
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text);
    CREATE TABLE branches (id bigserial PRIMARY KEY, tenant_id text, account_id text, is_active boolean DEFAULT true, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text);
  `);
  return db;
}

async function seedTenant(
  db: Kysely<Database>,
  id: string,
  activityType: string,
  options: {
    settings?: Record<string, unknown>;
    established?: boolean;
    planId?: string;
    adminPermissions?: string[];
  } = {},
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('tenants')
    .values({
      id,
      slug: id,
      business_name: 'Test Shop',
      status: 'active',
      plan_id: options.planId ?? 'plan_test',
      activity_type: activityType,
      country_code: 'EG',
    })
    .execute();
  await anyDb
    .insertInto('users')
    .values([
      {
        tenant_id: id,
        account_id: ACCOUNT,
        username: 'owner',
        role: 'admin',
        permissions_json: JSON.stringify(options.adminPermissions ?? ['canManageSettings']),
      },
      {
        tenant_id: id,
        account_id: ACCOUNT,
        username: 'cashier',
        role: 'cashier',
        permissions_json: JSON.stringify(['sales']),
      },
    ])
    .execute();
  for (const [key, value] of Object.entries(options.settings ?? {})) {
    await anyDb
      .insertInto('settings')
      .values({ key, value: JSON.stringify(value), tenant_id: id, account_id: ACCOUNT })
      .execute();
  }
  if (options.established) {
    await anyDb.insertInto('products').values({ tenant_id: id }).execute();
  }
}

async function readSetting(db: Kysely<Database>, tenantId: string, key: string): Promise<unknown> {
  const row = await (db as any)
    .selectFrom('settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', key)
    .executeTakeFirst();
  return row ? JSON.parse(String(row.value)) : null;
}

async function tenantActivity(db: Kysely<Database>, tenantId: string): Promise<string> {
  const row = await (db as any)
    .selectFrom('tenants')
    .select('activity_type')
    .where('id', '=', tenantId)
    .executeTakeFirstOrThrow();
  return String(row.activity_type);
}

async function userPermissions(db: Kysely<Database>, tenantId: string, username: string): Promise<string[]> {
  const row = await (db as any)
    .selectFrom('users')
    .select('permissions_json')
    .where('tenant_id', '=', tenantId)
    .where('username', '=', username)
    .executeTakeFirstOrThrow();
  return Array.isArray(row.permissions_json) ? row.permissions_json : JSON.parse(String(row.permissions_json));
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<any> {
  try {
    await promise;
  } catch (error: any) {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return error;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function main(): Promise<void> {
  const db = await makeDb();
  const auditLogs: string[] = [];
  try {
    const settings = new SettingsService(
      db as any,
      { log: async (action: string) => auditLogs.push(action) } as any,
      { invalidateTenant: () => undefined } as any,
    );
    // A deliberately thin plan: sales + catalog only.
    await (db as any)
      .insertInto('plan_features')
      .values([
        { plan_id: 'plan_test', feature_code: 'sales' },
        { plan_id: 'plan_test', feature_code: 'catalog' },
        { plan_id: 'plan_del', feature_code: 'deliveryReps' },
        { plan_id: 'plan_del', feature_code: 'services' },
        { plan_id: 'plan_del', feature_code: 'sales' },
      ])
      .execute();

    // 1. Established cloud tenant: switch refused, remedy named,
    //    read reports the lock.
    await seedTenant(db, 't-established', 'retail_general', { established: true });
    {
      const error = await expectCode(
        settings.setActivityProfile('pharmacy', actor('t-established')),
        'ACTIVITY_SWITCH_LOCKED',
      );
      assert.equal(error.statusCode ?? error.status, 403);
      assert.match(String(error.message), /إدارة المنصة/);
      assert.equal(await tenantActivity(db, 't-established'), 'retail_general');
      const read: any = await settings.getSettings(actor('t-established'));
      assert.equal(read.activitySwitchAllowed, false);
      assert.match(String(read.activitySwitchReason), /إدارة المنصة/);
    }

    // 2. Initial-setup window: switch allowed, module patch
    //    intersected with the thin plan, vertical keys granted.
    await seedTenant(db, 't-fresh', 'retail_general', {});
    {
      const read: any = await settings.getSettings(actor('t-fresh'));
      assert.equal(read.activitySwitchAllowed, true);
      const res: any = await settings.setActivityProfile('contracting', actor('t-fresh'));
      assert.equal(res.activityType, 'contracting');
      assert.equal(await readSetting(db, 't-fresh', 'contractingModuleEnabled'), true, 'identity module on');
      assert.equal(await readSetting(db, 't-fresh', 'hrModuleEnabled'), false, 'paid HR beyond plan stays off');
      assert.equal(await readSetting(db, 't-fresh', 'crmModuleEnabled'), false, 'paid CRM beyond plan stays off');
      assert.equal(await readSetting(db, 't-fresh', 'purchasesModuleEnabled'), false);
      const ownerPerms = await userPermissions(db, 't-fresh', 'owner');
      for (const key of CONTRACTING_PERMISSIONS) assert.ok(ownerPerms.includes(key), `owner holds ${key}`);
      const cashierPerms = await userPermissions(db, 't-fresh', 'cashier');
      for (const key of CONTRACTING_PERMISSIONS) assert.ok(!cashierPerms.includes(key), `cashier lacks ${key}`);
    }

    // 3. Platform impersonation switches an established tenant.
    await seedTenant(db, 't-impersonated', 'retail_general', { established: true });
    {
      await settings.setActivityProfile(
        'maritime_freight',
        actor('t-impersonated', { impersonatedBy: 99 } as Partial<AuthContext>),
      );
      assert.equal(await tenantActivity(db, 't-impersonated'), 'maritime_freight');
      assert.equal(await readSetting(db, 't-impersonated', 'maritimeFreightModuleEnabled'), true);
      assert.equal(await readSetting(db, 't-impersonated', 'hrModuleEnabled'), false, 'intersect still applies');
      const ownerPerms = await userPermissions(db, 't-impersonated', 'owner');
      for (const key of MARITIME_PERMISSIONS) assert.ok(ownerPerms.includes(key), `owner holds ${key}`);
    }

    // 4. Platform tenant super_admin switches despite real data.
    await seedTenant(db, 'zs', 'retail_general', { established: true });
    {
      await settings.setActivityProfile('pharmacy', actor('zs', { role: 'super_admin' }));
      assert.equal(await tenantActivity(db, 'zs'), 'pharmacy');
    }

    // 5. Desktop copy: own super_admin switches, full patch kept.
    await seedTenant(db, 't-desktop', 'retail_general', { established: true });
    {
      const previousMode = process.env.APP_MODE;
      process.env.APP_MODE = 'SELF_CONTAINED';
      try {
        await settings.setActivityProfile('contracting', actor('t-desktop', { role: 'super_admin' }));
      } finally {
        if (previousMode === undefined) delete process.env.APP_MODE;
        else process.env.APP_MODE = previousMode;
      }
      assert.equal(await tenantActivity(db, 't-desktop'), 'contracting');
      assert.equal(await readSetting(db, 't-desktop', 'hrModuleEnabled'), true, 'desktop keeps the full patch');
    }

    // 6. Secrets refused through the generic save.
    await seedTenant(db, 't-secrets', 'retail_general', {
      established: true,
      settings: { smtpPassword: 'stored-secret' },
    });
    {
      await expectCode(
        settings.saveSettings({ smtpPassword: 'new-secret' }, actor('t-secrets')),
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
      );
      await expectCode(
        settings.saveSettings({ maritime_mail_config: { smtpPassword: 'x' } }, actor('t-secrets')),
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
      );
      await expectCode(
        settings.saveSettings({ cloudBackupConfig: { secretAccessKey: 'x' } }, actor('t-secrets')),
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
      );
      await expectCode(
        settings.saveSettings({ marketplace_amazon_config: {} }, actor('t-secrets')),
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
      );
      await expectCode(
        settings.saveSettings({ electronicInvoiceSecret: 'x' }, actor('t-secrets')),
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
      );
      await expectCode(
        settings.saveSettings({ someApiToken: 'x' }, actor('t-secrets')),
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
      );
      assert.equal(await readSetting(db, 't-secrets', 'smtpPassword'), 'stored-secret');
    }

    // 7. Established identity flip stripped + reported; the rest
    //    of the save lands. HR module stripped; weighted carve-out.
    await seedTenant(db, 't-write', 'retail_general', {
      established: true,
      settings: { businessIndustry: 'retail_general', hrModuleEnabled: false, weightedBarcodeEnabled: false },
    });
    {
      const saved: any = await settings.saveSettings(
        { businessIndustry: 'pharmacy', activityType: 'pharmacy', storeName: 'New Name' },
        actor('t-write'),
      );
      assert.equal(await tenantActivity(db, 't-write'), 'retail_general');
      assert.equal(await readSetting(db, 't-write', 'businessIndustry'), 'retail_general');
      assert.equal(await readSetting(db, 't-write', 'storeName'), 'New Name');
      assert.ok(saved.overriddenKeys.includes('businessIndustry'));
      assert.ok(saved.overriddenKeys.includes('activityType'));

      const hrSave: any = await settings.saveSettings(
        { hrModuleEnabled: true, weightedBarcodeEnabled: true },
        actor('t-write'),
      );
      assert.equal(await readSetting(db, 't-write', 'hrModuleEnabled'), false, 'HR strip non-platform');
      assert.ok(hrSave.overriddenKeys.includes('hrModuleEnabled'));
      assert.equal(await readSetting(db, 't-write', 'weightedBarcodeEnabled'), true, 'owner carve-out survives');
    }

    // 8. Tier B: unchanged foreign keys round-trip; changed ones
    //    strip + report; the owning activity edits freely.
    await seedTenant(db, 't-tierb', 'retail_general', {
      established: true,
      settings: { restaurantTablesCount: 12, vanRepDiscountCapPercent: 5 },
    });
    {
      const clean: any = await settings.saveSettings(
        { restaurantTablesCount: 12, vanRepDiscountCapPercent: 5, storeName: 'Same' },
        actor('t-tierb'),
      );
      assert.deepEqual(clean.overriddenKeys, []);
      const changed: any = await settings.saveSettings(
        { restaurantTablesCount: 20, vanRepDiscountCapPercent: 9 },
        actor('t-tierb'),
      );
      assert.equal(await readSetting(db, 't-tierb', 'restaurantTablesCount'), 12);
      assert.equal(await readSetting(db, 't-tierb', 'vanRepDiscountCapPercent'), 5);
      assert.ok(changed.overriddenKeys.includes('restaurantTablesCount'));
      assert.ok(changed.overriddenKeys.includes('vanRepDiscountCapPercent'));
    }
    await seedTenant(db, 't-restaurant', 'restaurant', {
      established: true,
      settings: { restaurantTablesCount: 12 },
    });
    {
      await settings.saveSettings({ restaurantTablesCount: 20 }, actor('t-restaurant'));
      assert.equal(await readSetting(db, 't-restaurant', 'restaurantTablesCount'), 20);
    }

    // 9. Full-form round-trip saves clean for every activity.
    const activities = [
      'retail_general',
      'pharmacy',
      'restaurant',
      'maintenance',
      'services',
      'wholesale_van',
      'warehousing',
      'contracting',
      'maritime_freight',
      'manufacturing',
      'clothing',
      'supermarket',
    ];
    for (const activity of activities) {
      const id = `t-full-${activity}`;
      await seedTenant(db, id, activity, { established: true, settings: { storeName: 'Before' } });
      const read: any = await settings.getSettings(actor(id));
      const saved: any = await settings.saveSettings({ ...read, storeName: 'After' }, actor(id));
      assert.equal(saved.storeName, 'After', `${activity} full-form save`);
      assert.equal(await readSetting(db, id, 'storeName'), 'After', `${activity} persisted`);
      assert.equal(await tenantActivity(db, id), activity, `${activity} identity untouched`);
    }

    // 10. Partial writers save clean.
    await seedTenant(db, 't-partial', 'retail_general', { established: true });
    {
      // AppsStore toggle by tenant admin: stripped, reported, no throw.
      const apps: any = await settings.saveSettings({ servicesModuleEnabled: true }, actor('t-partial'));
      assert.ok(apps.overriddenKeys.includes('servicesModuleEnabled'));
      // Platform impersonator installs it for real.
      await settings.saveSettings(
        { servicesModuleEnabled: true },
        actor('t-partial', { impersonatedBy: 99 } as Partial<AuthContext>),
      );
      assert.equal(await readSetting(db, 't-partial', 'servicesModuleEnabled'), true);
      // Anti-theft controls.
      await settings.saveSettings(
        { antiTheftRequirePinForNoSale: true, antiTheftCartClearAlertThreshold: 200 },
        actor('t-partial'),
      );
      assert.equal(await readSetting(db, 't-partial', 'antiTheftRequirePinForNoSale'), true);
      // POS UI customization + barcode printer.
      await settings.saveSettings(
        { posShowSearchBar: false, posElectronBarcodePrinter: 'Printer-1' },
        actor('t-partial'),
      );
      assert.equal(await readSetting(db, 't-partial', 'posShowSearchBar'), false);
      assert.equal(await readSetting(db, 't-partial', 'posElectronBarcodePrinter'), 'Printer-1');
      // Unknown key: stripped + audit-logged, save still lands.
      const before = auditLogs.length;
      await settings.saveSettings({ totallyUnknownKey: 1, storeName: 'Still Lands' }, actor('t-partial'));
      assert.equal(await readSetting(db, 't-partial', 'totallyUnknownKey'), null);
      assert.equal(await readSetting(db, 't-partial', 'storeName'), 'Still Lands');
      assert.ok(auditLogs.length > before, 'unknown key audit-logged');
    }
    await seedTenant(db, 't-van-partial', 'wholesale_van', { established: true });
    {
      await settings.saveSettings(
        { vanSettlementBlindMode: true, vanRepDiscountCapPercent: 7, vanBogoEnabled: true },
        actor('t-van-partial'),
      );
      assert.equal(await readSetting(db, 't-van-partial', 'vanSettlementBlindMode'), true);
      assert.equal(await readSetting(db, 't-van-partial', 'vanRepDiscountCapPercent'), 7);
    }
    // Onboarding preset on a fresh tenant: identity + completion land.
    await seedTenant(db, 't-onboarding', 'retail_general', {});
    {
      await settings.saveSettings(
        {
          businessIndustry: 'pharmacy',
          activityType: 'pharmacy',
          onboardingCompleted: true,
          defaultPosMode: 'scanner',
          defaultProductKind: 'standard',
        },
        actor('t-onboarding'),
      );
      assert.equal(await tenantActivity(db, 't-onboarding'), 'pharmacy');
      assert.equal(await readSetting(db, 't-onboarding', 'onboardingCompleted'), true);
      const read: any = await settings.getSettings(actor('t-onboarding'));
      assert.equal(read.enablePharmacyModule, true, 'pharmacy identity module in read');
    }

    // 11. Feature walls: deliveryReps / services / maintenance.
    {
      const planFeatures = new PlanFeatureService(db as any);
      await planFeatures.refreshCache();
      const has = (feature: string, activity: string, planId = 'plan_del', overrides?: Record<string, boolean>) =>
        planFeatures.hasFeature(planId, [], feature, undefined, activity, overrides);

      for (const blocked of ['contracting', 'maritime_freight', 'manufacturing', 'warehousing', 'services']) {
        assert.equal(has('deliveryReps', blocked), false, `deliveryReps blocked for ${blocked}`);
      }
      for (const allowed of [
        'retail_general',
        'pharmacy',
        'restaurant',
        'maintenance',
        'wholesale_van',
        'supermarket',
        'spices',
        'clothing',
      ]) {
        assert.equal(has('deliveryReps', allowed), true, `deliveryReps allowed for ${allowed}`);
      }
      assert.equal(has('deliveryReps', 'contracting', 'plan_del', { deliveryReps: true }), true, 'override grant wins');
      assert.equal(
        has('deliveryReps', 'retail_general', 'plan_del', { deliveryReps: false }),
        false,
        'override hide wins',
      );

      // Services identity for services + maintenance, plan-gated
      // retail add-on, override hide first.
      assert.equal(has('services', 'services', 'plan_test'), true, 'services identity');
      assert.equal(has('services', 'maintenance', 'plan_test'), true, 'maintenance carries services');
      assert.equal(has('services', 'retail_general', 'plan_test'), false, 'retail without plan grant');
      assert.equal(has('services', 'retail_general', 'plan_del'), true, 'retail plan add-on');
      assert.equal(has('services', 'services', 'plan_test', { services: false }), false, 'override hide first');

      // Maintenance identity auto-grant stays.
      assert.equal(has('maintenance', 'maintenance', 'plan_test'), true, 'maintenance identity');
      assert.equal(has('maintenance', 'retail_general', 'plan_test'), false);

      const manufacturingFeatures = resolvePillarScopedFeatures('manufacturing', ['deliveryReps'], [], {});
      assert.ok(!manufacturingFeatures.includes('deliveryReps'), 'scoped features block manufacturing reps');
      const grantedFeatures = resolvePillarScopedFeatures('manufacturing', ['deliveryReps'], [], {
        deliveryReps: true,
      });
      assert.ok(grantedFeatures.includes('deliveryReps'), 'override grant wins in scoped features');
      const maintenanceFeatures = resolvePillarScopedFeatures('maintenance', [], [], {});
      assert.ok(maintenanceFeatures.includes('maintenance'));
      assert.ok(maintenanceFeatures.includes('services'));
    }

    // 12. Provisioning defaults carry only the own vertical's keys.
    {
      const provisioning = new TrialTenantProvisioningService(db as any);
      const contractingDefaults: string[] = (provisioning as any).defaultPermissions('contracting');
      for (const key of CONTRACTING_PERMISSIONS) assert.ok(contractingDefaults.includes(key));
      for (const key of MARITIME_PERMISSIONS) assert.ok(!contractingDefaults.includes(key));
      const retailDefaults: string[] = (provisioning as any).defaultPermissions('retail_general');
      for (const key of [...CONTRACTING_PERMISSIONS, ...MARITIME_PERMISSIONS]) {
        assert.ok(!retailDefaults.includes(key), `retail owner lacks ${key}`);
      }
    }

    // 13. Backfill migration: union-only, idempotent, admin-only.
    await seedTenant(db, 't-mig-maritime', 'maritime_freight', {
      adminPermissions: ['canManageSettings', 'maritimeJobs'],
    });
    await seedTenant(db, 't-mig-contracting', 'contracting', {});
    await seedTenant(db, 't-mig-retail', 'retail_general', {});
    {
      await verticalBackfillUp(db as any);
      await verticalBackfillUp(db as any);
      const maritimePerms = await userPermissions(db, 't-mig-maritime', 'owner');
      for (const key of MARITIME_PERMISSIONS) assert.ok(maritimePerms.includes(key), `backfilled ${key}`);
      assert.equal(maritimePerms.filter((key) => key === 'maritimeJobs').length, 1, 'idempotent union, no duplicates');
      const contractingPerms = await userPermissions(db, 't-mig-contracting', 'owner');
      for (const key of CONTRACTING_PERMISSIONS) assert.ok(contractingPerms.includes(key));
      const retailPerms = await userPermissions(db, 't-mig-retail', 'owner');
      for (const key of [...CONTRACTING_PERMISSIONS, ...MARITIME_PERMISSIONS]) {
        assert.ok(!retailPerms.includes(key));
      }
      const cashierPerms = await userPermissions(db, 't-mig-maritime', 'cashier');
      for (const key of MARITIME_PERMISSIONS) assert.ok(!cashierPerms.includes(key), 'cashier gains nothing');
    }

    // Invariant entry exactly once, as the guard tail.
    const invariants = readFileSync(path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(invariants.split('- INV-VISIBILITY-ACTIVITY-SETTINGS-LOCK ').length - 1, 1);
    assert.equal(GUARD_TAIL_INV, 'INV-VAN-CHANNEL-RECLASSIFY-SUPERVISOR-PASSWORD-AND-DUPLICATE-WAREHOUSE');

    console.log('visibility-activity-settings-lock: all assertions passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
