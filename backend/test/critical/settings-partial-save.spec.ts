/*
 * A settings screen sends only what the user edited, so a partial save must
 * leave every other stored value alone.
 *
 *  - generic settings save: every other row of the tenant (and every row of a
 *    second tenant) is byte-identical afterwards, under every activity. The one
 *    exception is pinned: profiles without POS own requireCashierShiftForSales
 *    and write it false on every save.
 *  - platform saves also apply the activity-owned module switches (pinned).
 *  - payroll policies share one stored blob: a partial save merges into it.
 *  - the default production location must belong to the tenant.
 *
 * Run: npx ts-node test/critical/settings-partial-save.spec.ts
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { HrService } from '../../src/modules/hr/hr.service';
import { SettingsService } from '../../src/modules/settings/settings.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const AUDIT = { log: async () => undefined } as never;

function admin(tenantId: string, impersonatedBy: number | null = null): AuthContext {
  return {
    userId: 2,
    sessionId: 'sess-spec',
    username: 'admin',
    role: 'admin',
    permissions: ['canManageSettings'],
    tenantId,
    accountId: 'a1',
    impersonatedBy,
  } as unknown as AuthContext;
}

const STORED: Record<string, unknown> = {
  storeName: 'Before',
  phone: '01000000001',
  taxRate: 14,
  currency: 'EGP',
  week_start_day: 'monday',
  posModuleEnabled: true,
  requireCashierShiftForSales: true,
  inventoryModuleEnabled: false,
  crmModuleEnabled: false,
  enableEnterpriseFeatures: false,
  walletNumber: '01111111111',
  walletProviderName: 'wallet',
  printShowLocation: false,
  posShowSearchBar: false,
  antiTheftRequirePinForNoSale: true,
  restaurantTablesCount: 12,
  vanRepDiscountCapPercent: 7,
  managerPin: '$2b$10$plantedhashvalueplantedhashvalueplantedha',
};

/** Profiles without POS: the profile owns the shift requirement. */
const SHIFT_OWNED = new Set(['contracting', 'maritime_freight', 'import_export', 'warehousing', 'wholesale_van']);

const ACTIVITIES = [
  'retail_general',
  'pharmacy',
  'restaurant',
  'services',
  'manufacturing',
  'contracting',
  'maritime_freight',
  'import_export',
  'warehousing',
  'wholesale_van',
];

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, slug text, business_name text, owner_name text, owner_phone text, owner_email text, status text, plan_id text, extra_features text, activity_type text, country_code text, trial_starts_at timestamptz, trial_ends_at timestamptz, activated_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE settings (key text NOT NULL, value text, tenant_id text NOT NULL, account_id text NOT NULL, PRIMARY KEY (tenant_id, key));
      CREATE TABLE users (id bigserial PRIMARY KEY, tenant_id text, account_id text, username text, role text, is_active boolean DEFAULT true, password_hash text, password_salt text);
      CREATE TABLE plan_features (plan_id text NOT NULL, feature_code text NOT NULL, PRIMARY KEY (plan_id, feature_code));
      CREATE TABLE stock_locations (id integer PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL DEFAULT 'a1', name text);
      CREATE TABLE hr_hr_settings (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, key text NOT NULL, value text NOT NULL, updated_by integer, updated_at timestamptz DEFAULT now(), UNIQUE (tenant_id, key));
      INSERT INTO stock_locations (id, tenant_id, name) VALUES (1, 'retail_general', 'own'), (2, 'other', 'foreign');
    `);
    for (const tenantId of [...ACTIVITIES, 'other']) {
      await anyDb
        .insertInto('tenants')
        .values({
          id: tenantId,
          slug: tenantId,
          business_name: 'Test Shop',
          status: 'active',
          activity_type: tenantId === 'other' ? 'retail_general' : tenantId,
          plan_id: 'plan_basic',
          created_at: new Date('2026-01-01T00:00:00Z'),
        })
        .execute();
      for (const [key, value] of Object.entries(STORED)) {
        await anyDb
          .insertInto('settings')
          .values({ tenant_id: tenantId, account_id: 'a1', key, value: JSON.stringify(value) })
          .execute();
      }
    }

    const rows = async (tenantId: string): Promise<Record<string, string>> => {
      const found = await anyDb
        .selectFrom('settings')
        .select(['key', 'value'])
        .where('tenant_id', '=', tenantId)
        .execute();
      return Object.fromEntries(found.map((row: { key: string; value: string }) => [row.key, row.value]));
    };

    const service = new SettingsService(db, AUDIT, {} as never);
    const untouched = await rows('other');

    for (const activity of ACTIVITIES) {
      const before = await rows(activity);
      await service.saveSettings({ storeName: 'After' }, admin(activity));
      const expected: Record<string, string> = { ...before, storeName: '"After"' };
      if (SHIFT_OWNED.has(activity)) expected.requireCashierShiftForSales = 'false';
      assert.deepEqual(await rows(activity), expected, `${activity}: partial save touched another key`);
    }
    assert.deepEqual(await rows('other'), untouched, 'another tenant is untouched');
    console.log('  partial save keeps every other key under every activity: passed');

    // Platform saves carry the activity-owned switches too. Current behaviour:
    // a commerce profile turns POS back on whatever was stored.
    await anyDb
      .updateTable('settings')
      .set({ value: 'false' })
      .where('tenant_id', '=', 'retail_general')
      .where('key', '=', 'posModuleEnabled')
      .execute();
    await service.saveSettings({ storeName: 'Platform' }, admin('retail_general', 1));
    assert.equal((await rows('retail_general')).posModuleEnabled, 'true');
    console.log('  platform save applies the activity-owned switch: passed');

    const key = 'manufacturing.default_production_location';
    await service.saveSettings({ [key]: '1' }, admin('retail_general'));
    assert.equal((await rows('retail_general'))[key], '"1"');
    await assert.rejects(
      () => service.saveSettings({ [key]: '2' }, admin('retail_general')),
      (error: { code?: string }) => error.code === 'INVALID_PRODUCTION_LOCATION',
    );
    assert.equal((await rows('retail_general'))[key], '"1"');
    await service.saveSettings({ [key]: '' }, admin('retail_general'));
    assert.equal((await rows('retail_general'))[key], '""');
    console.log('  default production location is tenant-checked: passed');

    const hr = new HrService(db as never, new TransactionHelper(), AUDIT, {} as never, {} as never, undefined);
    const auth = admin('retail_general');
    const policies = async (): Promise<Record<string, unknown>> => {
      const row = await anyDb.selectFrom('hr_hr_settings').select('value').executeTakeFirstOrThrow();
      return JSON.parse(row.value);
    };
    await hr.updatePayrollPolicies(auth, {
      workHoursPerDay: 9,
      hrWeekendDays: 'friday',
      directAdvanceCashCap: 500,
      directAdvanceCashCapByCurrency: { KWD: 300 },
    });
    await hr.updatePayrollPolicies(auth, { overtimeMultiplier: 2, hrWeekendDays: undefined });
    const merged = await policies();
    assert.equal(merged.workHoursPerDay, 9);
    assert.equal(merged.overtimeMultiplier, 2);
    assert.equal(merged.hrWeekendDays, 'friday');
    assert.equal(merged.directAdvanceCashCap, 500);
    assert.deepEqual(merged.directAdvanceCashCapByCurrency, { KWD: 300 });
    await hr.updatePayrollPolicies(auth, { directAdvanceCashCap: null });
    const cleared = await policies();
    assert.equal('directAdvanceCashCap' in cleared, false, 'null clears the cap');
    assert.deepEqual(cleared.directAdvanceCashCapByCurrency, { KWD: 300 });
    console.log('  partial payroll-policies save merges into the stored blob: passed');
  } finally {
    await db.destroy();
  }
  console.log('settings-partial-save: passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
