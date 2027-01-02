/*
 * A maritime/contracting module key is an add-on gate, never the
 * tenant's identity: a retail shop granted the key used to flip to
 * the dedicated vertical on read (activity/pillar/profile rewritten,
 * POS and inventory forced off), the commerce save zeroed the key,
 * and the plan sync revoked it even when the feature was granted.
 *
 * Driven here on the real code over PGlite: SettingsService
 * getSettings/saveSettings, SaasAdminService plan sync, and the
 * industry-profile normalizer's Arabic token traps.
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
import { SaasAdminService } from '../../src/modules/saas-admin/saas-admin.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { isUnknownIndustryProfileKey, normalizeIndustryProfileKey } from '../../src/core/tenant/industry-profiles';
import { GUARD_TAIL_INV } from '../pins';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const ACCOUNT = 'a1';

function actorFor(tenantId: string): AuthContext {
  return {
    userId: 1,
    sessionId: 's1',
    username: 'admin',
    role: 'super_admin',
    permissions: ['canManageSettings'],
    tenantId,
    accountId: ACCOUNT,
  } as unknown as AuthContext;
}

async function makeDb(): Promise<Kysely<Database>> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, slug text, business_name text, owner_name text, owner_phone text, owner_email text, status text, plan_id text, extra_features text, activity_type text, country_code text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE settings (key text NOT NULL, value text, tenant_id text NOT NULL, account_id text NOT NULL, PRIMARY KEY (tenant_id, key));
    CREATE TABLE users (id bigserial PRIMARY KEY, tenant_id text, account_id text, username text, role text, is_active boolean DEFAULT true);
    CREATE TABLE plan_features (plan_id text NOT NULL, feature_code text NOT NULL, PRIMARY KEY (plan_id, feature_code));
    CREATE TABLE tenant_feature_overrides (id bigserial PRIMARY KEY, tenant_id text NOT NULL, feature_code text NOT NULL, granted boolean NOT NULL);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, status text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
  `);
  return db;
}

async function seedTenant(
  db: Kysely<Database>,
  id: string,
  activityType: string | null,
  settings: Record<string, unknown> = {},
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('tenants')
    .values({
      id,
      slug: id,
      business_name: 'Test Shop',
      status: 'active',
      plan_id: 'plan_basic',
      activity_type: activityType,
      country_code: 'EG',
    })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ tenant_id: id, account_id: ACCOUNT, username: 'admin', role: 'admin' })
    .execute();
  for (const [key, value] of Object.entries(settings)) {
    await anyDb
      .insertInto('settings')
      .values({ key, value: JSON.stringify(value), tenant_id: id, account_id: ACCOUNT })
      .execute();
  }
}

function buildSettings(db: Kysely<Database>): SettingsService {
  return new SettingsService(
    db as any,
    { log: async () => undefined } as any,
    { invalidateTenant: () => undefined } as any,
  );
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

async function main(): Promise<void> {
  const db = await makeDb();
  try {
    const settings = buildSettings(db);

    // Retail + maritime key: identity, POS and inventory unchanged,
    // key preserved in the read.
    await seedTenant(db, 't-retail-maritime', 'retail_general', {
      maritimeFreightModuleEnabled: true,
      posModuleEnabled: true,
      inventoryModuleEnabled: true,
    });
    {
      const read = await settings.getSettings(actorFor('t-retail-maritime'));
      assert.equal(read.activityType, 'retail_general');
      assert.equal(read.pillar, 'commerce');
      assert.equal(read.maritimeFreightModuleEnabled, true);
      assert.equal(read.posModuleEnabled, true);
      assert.equal(read.inventoryModuleEnabled, true);
      assert.equal(read.activityProfileUnknown, false);
    }

    // Retail + contracting key: same.
    await seedTenant(db, 't-retail-contracting', 'retail_general', {
      contractingModuleEnabled: true,
      posModuleEnabled: true,
      inventoryModuleEnabled: true,
    });
    {
      const read = await settings.getSettings(actorFor('t-retail-contracting'));
      assert.equal(read.activityType, 'retail_general');
      assert.equal(read.pillar, 'commerce');
      assert.equal(read.contractingModuleEnabled, true);
      assert.equal(read.posModuleEnabled, true);
      assert.equal(read.inventoryModuleEnabled, true);
    }

    // Dedicated maritime activity still closes POS and opens its suite.
    await seedTenant(db, 't-maritime', 'maritime_freight', {
      maritimeFreightModuleEnabled: false,
      posModuleEnabled: true,
    });
    {
      const read = await settings.getSettings(actorFor('t-maritime'));
      assert.equal(read.activityType, 'maritime_freight');
      assert.equal(read.pillar, 'maritime_freight');
      assert.equal(read.maritimeFreightModuleEnabled, true);
      assert.equal(read.posModuleEnabled, false);
      assert.equal(read.inventoryModuleEnabled, false);
    }

    // Unknown recorded activity: retail behaviour, flagged, key kept.
    await seedTenant(db, 't-unknown', 'unknown_activity_xyz', {
      maritimeFreightModuleEnabled: true,
    });
    {
      const read = await settings.getSettings(actorFor('t-unknown'));
      assert.equal(read.activityType, 'retail_general');
      assert.equal(read.pillar, 'commerce');
      assert.equal(read.activityProfileUnknown, true);
      assert.equal(read.maritimeFreightModuleEnabled, true);
      assert.equal(read.posModuleEnabled, true);
    }

    // Unrecorded activity stays empty in the read (name fallback may
    // run on the frontend), profile defaults to retail, not unknown.
    await seedTenant(db, 't-empty', null, {});
    {
      const read = await settings.getSettings(actorFor('t-empty'));
      assert.equal(read.activityType, '');
      assert.equal(read.pillar, 'commerce');
      assert.equal(read.activityProfileUnknown, false);
    }

    // Commerce save by a platform actor who is NOT switching the
    // activity preserves a granted key, including a full round-trip
    // of the read payload; the computed unknown flag never persists.
    await seedTenant(db, 't-save', 'retail_general', {
      maritimeFreightModuleEnabled: true,
      contractingModuleEnabled: true,
    });
    {
      const actor = actorFor('t-save');
      await settings.saveSettings({ storeName: 'Test Shop' }, actor);
      assert.equal(await readSetting(db, 't-save', 'maritimeFreightModuleEnabled'), true);
      assert.equal(await readSetting(db, 't-save', 'contractingModuleEnabled'), true);

      const read = await settings.getSettings(actor);
      await settings.saveSettings({ ...read }, actor);
      assert.equal(await readSetting(db, 't-save', 'maritimeFreightModuleEnabled'), true);
      assert.equal(await readSetting(db, 't-save', 'contractingModuleEnabled'), true);
      assert.equal(await readSetting(db, 't-save', 'activityProfileUnknown'), null);
    }

    // A normalized round-trip activity is not an explicit switch:
    // recorded alias 'retail' + payload 'retail_general' keeps keys.
    await seedTenant(db, 't-save-alias', 'retail', {
      maritimeFreightModuleEnabled: true,
    });
    {
      const actor = actorFor('t-save-alias');
      await settings.saveSettings({ activityType: 'retail_general', storeName: 'Test Shop' }, actor);
      assert.equal(await readSetting(db, 't-save-alias', 'maritimeFreightModuleEnabled'), true);
    }

    // Plan sync preserves granted add-on keys on a retail tenant and
    // still switches them off when the feature is not granted.
    await seedTenant(db, 't-sync-granted', 'retail_general', {});
    await seedTenant(db, 't-sync-plain', 'retail_general', {
      maritimeFreightModuleEnabled: true,
      contractingModuleEnabled: true,
    });
    {
      const saas = new SaasAdminService(
        db as any,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        settings as never,
        {} as never,
      );
      await saas.syncTenantModuleSettingsForPlan('t-sync-granted', 'plan_basic', ['maritime_freight', 'contracting']);
      assert.equal(await readSetting(db, 't-sync-granted', 'maritimeFreightModuleEnabled'), true);
      assert.equal(await readSetting(db, 't-sync-granted', 'contractingModuleEnabled'), true);

      await saas.syncTenantModuleSettingsForPlan('t-sync-plain', 'plan_basic', []);
      assert.equal(await readSetting(db, 't-sync-plain', 'maritimeFreightModuleEnabled'), false);
      assert.equal(await readSetting(db, 't-sync-plain', 'contractingModuleEnabled'), false);
    }

    // Arabic token traps in the activity normalizer.
    assert.equal(normalizeIndustryProfileKey('فانوس'), 'retail_general');
    assert.equal(normalizeIndustryProfileKey('فانيليا'), 'retail_general');
    assert.equal(normalizeIndustryProfileKey('إيفان'), 'retail_general');
    assert.equal(normalizeIndustryProfileKey('فان'), 'wholesale_van');
    assert.equal(normalizeIndustryProfileKey('توزيع فان'), 'wholesale_van');
    assert.equal(normalizeIndustryProfileKey('جمل'), 'retail_general');
    assert.equal(normalizeIndustryProfileKey('جملة'), 'wholesale_van');
    assert.equal(normalizeIndustryProfileKey('تجارة جملة'), 'wholesale_van');
    assert.equal(normalizeIndustryProfileKey('مطعم'), 'restaurant');
    assert.equal(normalizeIndustryProfileKey('مطاعم الشام'), 'restaurant');
    assert.equal(isUnknownIndustryProfileKey('unknown_activity_xyz'), true);
    assert.equal(isUnknownIndustryProfileKey('retail_general'), false);
    assert.equal(isUnknownIndustryProfileKey(''), false);
    assert.equal(isUnknownIndustryProfileKey(null), false);

    // Invariant entry exactly once, as the guard tail.
    const invariants = readFileSync(path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(invariants.split('- INV-VERTICAL-ACTIVITY-NOT-MODULE ').length - 1, 1);
    assert.equal(GUARD_TAIL_INV, 'INV-VAN-CHANNEL-RECLASSIFY-SUPERVISOR-PASSWORD-AND-DUPLICATE-WAREHOUSE');

    console.log('vertical-activity-not-module: all assertions passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
