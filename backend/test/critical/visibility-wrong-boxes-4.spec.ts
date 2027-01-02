/*
 * Wrong-boxes batch, backend half: weighted barcode is an
 * operational shop setting the owner flips himself, not a plan
 * entitlement — a tenant admin save persists it both ways while
 * every other protected module key in the same payload is stripped.
 * The prospective default when nothing is stored follows the
 * activity (market/attar/restaurant on; clothes, maintenance,
 * pharmacy, van, generic and non-commerce off) and a stored value
 * is never overridden by the read.
 *
 * Driven on the real code over PGlite: SettingsService
 * getSettings/saveSettings with a tenant-admin actor, plus the pure
 * default helper matrix.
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
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { weightedBarcodeDefaultForActivity } from '../../src/core/tenant/industry-profiles';
import { GUARD_TAIL_INV } from '../pins';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const ACCOUNT = 'a1';

function ownerActor(tenantId: string): AuthContext {
  return {
    userId: 1,
    sessionId: 's1',
    username: 'owner',
    role: 'admin',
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
  activityType: string,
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
    .values({ tenant_id: id, account_id: ACCOUNT, username: 'owner', role: 'admin' })
    .execute();
  for (const [key, value] of Object.entries(settings)) {
    await anyDb
      .insertInto('settings')
      .values({ key, value: JSON.stringify(value), tenant_id: id, account_id: ACCOUNT })
      .execute();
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

async function main(): Promise<void> {
  const db = await makeDb();
  try {
    const settings = new SettingsService(
      db as any,
      { log: async () => undefined } as any,
      { invalidateTenant: () => undefined } as any,
    );

    // Owner save: weighted persists, other protected keys stripped.
    await seedTenant(db, 't-owner', 'supermarket', {
      weightedBarcodeEnabled: false,
      restaurantModuleEnabled: false,
      clothingModuleEnabled: false,
      enablePharmacyModule: false,
    });
    {
      const actor = ownerActor('t-owner');
      await settings.saveSettings(
        {
          weightedBarcodeEnabled: true,
          restaurantModuleEnabled: true,
          clothingModuleEnabled: true,
          enablePharmacyModule: true,
        },
        actor,
      );
      assert.equal(await readSetting(db, 't-owner', 'weightedBarcodeEnabled'), true);
      assert.equal(await readSetting(db, 't-owner', 'restaurantModuleEnabled'), false);
      assert.equal(await readSetting(db, 't-owner', 'clothingModuleEnabled'), false);
      assert.equal(await readSetting(db, 't-owner', 'enablePharmacyModule'), false);

      // And back off again — the carve-out is not one-way.
      await settings.saveSettings({ weightedBarcodeEnabled: false }, actor);
      assert.equal(await readSetting(db, 't-owner', 'weightedBarcodeEnabled'), false);
    }

    // Prospective defaults in the read when nothing is stored.
    const defaultCases: Array<[string, boolean]> = [
      ['supermarket', true],
      ['spices', true],
      ['restaurant', true],
      ['clothing', false],
      ['maintenance', false],
      ['pharmacy', false],
      ['wholesale_van', false],
      ['retail_general', false],
      ['contracting', false],
      ['maritime_freight', false],
      ['manufacturing', false],
      ['warehousing', false],
    ];
    for (const [activity, expected] of defaultCases) {
      const id = `t-default-${activity}`;
      await seedTenant(db, id, activity, {});
      const read = await settings.getSettings(ownerActor(id));
      assert.equal(read.weightedBarcodeEnabled, expected, `${activity} default`);
      assert.equal(weightedBarcodeDefaultForActivity(activity), expected, `${activity} helper`);
    }

    // A stored value always wins over the prospective default.
    await seedTenant(db, 't-stored-off', 'supermarket', { weightedBarcodeEnabled: false });
    assert.equal((await settings.getSettings(ownerActor('t-stored-off'))).weightedBarcodeEnabled, false);
    await seedTenant(db, 't-stored-on', 'clothing', { weightedBarcodeEnabled: true });
    assert.equal((await settings.getSettings(ownerActor('t-stored-on'))).weightedBarcodeEnabled, true);

    // Invariant entry exactly once, as the guard tail.
    const invariants = readFileSync(path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(invariants.split('- INV-VISIBILITY-WRONG-BOXES-4 ').length - 1, 1);
    assert.equal(GUARD_TAIL_INV, 'INV-VAN-CHANNEL-RECLASSIFY-SUPERVISOR-PASSWORD-AND-DUPLICATE-WAREHOUSE');

    console.log('visibility-wrong-boxes-4: all assertions passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
