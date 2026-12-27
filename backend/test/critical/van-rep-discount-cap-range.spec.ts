/*
 * WCC1 cap-150% (INV-VAN-REP-DISCOUNT-CAP-RANGE): the tenant rep discount
 * cap is a percent, 0-100. A stored 100 lets a rep discount 100% (free
 * goods, no supervisor PIN), so the save must refuse anything outside
 * the range instead of clipping it silently — and a non-numeric value
 * must fail loudly rather than landing as a stored string.
 *
 * THE GAP: the settings window clipped a typed 150 to 100 on load and
 * the van-admin dialog clamped it live while typing, and the server
 * had zero validation — so 150 arrived as 100 with no error anywhere,
 * and the settings save path never even carried the edited value
 * (the payload builder dropped it, keeping the stored one).
 *
 * THE RULE: SettingsSave.saveSettings refuses the save with 400
 * VAN_REP_DISCOUNT_CAP_OUT_OF_RANGE whenever either spelling of the
 * cap key carries a non-numeric value or a number outside 0-100
 * (either spelling: vanRepDiscountCapPercent /
 * van_rep_discount_cap_percent). 0 and 100 stay storable — no new
 * ceiling is invented. Absent, null or empty stays untouched (the
 * read path keeps its default). The frontend stops clipping on both
 * surfaces, shows the range error inline, and disables its save while
 * the value is out of range; the payload builder carries the edited
 * value through.
 *
 * HOW THIS IS DRIVEN: the real SettingsService.saveSettings over
 * PGlite, one fresh database per case — the same harness as the
 * manager-PIN spec. The spec imports only symbols that already
 * existed at base, so the run below is a genuine behavioural red,
 * not a vacuous import failure.
 *
 * RED PROOF: on the unfixed tree cases (a)-(e) fail — the save
 * succeeds and the out-of-range value is stored — and the source
 * pins fail (no error code in the save path, no cap key in the
 * payload builder, clamps still present in the dialogs).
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

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const BACKEND = path.join(REPO_ROOT, 'backend');
const FRONTEND = path.join(REPO_ROOT, 'frontend');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');
const SAVE_SERVICE = path.join(BACKEND, 'src', 'modules', 'settings', 'settings', 'settings-save.ts');
const CONTRACTS = path.join(FRONTEND, 'src', 'features', 'settings', 'contracts.ts');
const MAIN_FORM = path.join(FRONTEND, 'src', 'features', 'settings', 'components', 'forms', 'SettingsMainForm.tsx');
const RULES_TAB = path.join(
  FRONTEND,
  'src',
  'features',
  'settings',
  'components',
  'forms',
  'tabs',
  'sales-inventory',
  'sales-inventory-van.tsx',
);
const ACTIONS = path.join(
  FRONTEND,
  'src',
  'features',
  'settings',
  'components',
  'forms',
  'settings-main-form',
  'settings-main-form-actions.tsx',
);
const VAN_ADMIN_PAGE = path.join(
  FRONTEND,
  'src',
  'features',
  'delivery-reps',
  'pages',
  'VanSalesAdminManagementPage.tsx',
);
const VAN_ADMIN_DIALOG = path.join(
  FRONTEND,
  'src',
  'features',
  'delivery-reps',
  'pages',
  'van-admin',
  'admin-settings-dialog.tsx',
);

const NEW_INV = 'INV-VAN-REP-DISCOUNT-CAP-RANGE';
const RANGE_MESSAGE = 'سقف خصم المناديب يجب أن يكون بين 0 و 100%';

const TENANT = 't1';
const ACCOUNT = 't1:main';

const actor = {
  userId: 1,
  sessionId: 's1',
  username: 'admin',
  role: 'super_admin',
  permissions: ['canManageSettings'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, slug text, activity_type text, plan_id text, extra_features jsonb, business_name text, owner_phone text, owner_name text, owner_email text, country_code text, status text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE settings (key text, value text, tenant_id text, account_id text, PRIMARY KEY (tenant_id, key));
    CREATE TABLE users (id bigserial PRIMARY KEY, username text, role text, password_hash text, password_salt text, is_active boolean DEFAULT true, tenant_id text);
  `);
  return { pg, db };
}

async function seedTenant(db: Kysely<Database>): Promise<void> {
  await (db as any)
    .insertInto('tenants')
    .values({
      id: TENANT,
      slug: 'test-shop',
      activity_type: 'wholesale_van',
      plan_id: null,
      extra_features: '[]',
      business_name: 'متجر الاختبار',
      owner_phone: null,
      owner_name: null,
      owner_email: null,
      country_code: 'EG',
      status: 'active',
    })
    .execute();
}

function buildService(db: Kysely<Database>): SettingsService {
  const auditStub = { log: async () => undefined };
  const authCacheStub = { invalidateTenant: () => undefined };
  return new SettingsService(db as any, auditStub as any, authCacheStub as any);
}

async function readCapRow(db: Kysely<Database>, key: string): Promise<string | null> {
  const row = await (db as any)
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', TENANT)
    .where('key', '=', key)
    .executeTakeFirst();
  return row ? String(row.value) : null;
}

async function expectRangeError(promise: Promise<unknown>): Promise<void> {
  let caught: any = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'an out-of-range cap save must throw');
  assert.equal(
    caught.code,
    'VAN_REP_DISCOUNT_CAP_OUT_OF_RANGE',
    `expected code VAN_REP_DISCOUNT_CAP_OUT_OF_RANGE, got ${caught?.code}`,
  );
  assert.equal(caught.statusCode, 400, `expected status 400, got ${caught?.statusCode}`);
}

async function main(): Promise<void> {
  // (a) 150 is refused with 400 and nothing is stored.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await expectRangeError(service.saveSettings({ vanRepDiscountCapPercent: 150 }, actor));
      assert.equal(await readCapRow(db, 'vanRepDiscountCapPercent'), null, 'a refused save must store nothing');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (a) 150 refused passed');

  // (b) 101 is refused with 400 and nothing is stored.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await expectRangeError(service.saveSettings({ vanRepDiscountCapPercent: 101 }, actor));
      assert.equal(await readCapRow(db, 'vanRepDiscountCapPercent'), null, 'a refused save must store nothing');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (b) 101 refused passed');

  // (c) -1 is refused with 400 and nothing is stored.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await expectRangeError(service.saveSettings({ vanRepDiscountCapPercent: -1 }, actor));
      assert.equal(await readCapRow(db, 'vanRepDiscountCapPercent'), null, 'a refused save must store nothing');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (c) -1 refused passed');

  // (d) A non-numeric value is refused with 400 and nothing is stored.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await expectRangeError(service.saveSettings({ vanRepDiscountCapPercent: 'abc' }, actor));
      assert.equal(await readCapRow(db, 'vanRepDiscountCapPercent'), null, 'a refused save must store nothing');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (d) non-numeric refused passed');

  // (e) The snake spelling is refused the same way.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await expectRangeError(service.saveSettings({ van_rep_discount_cap_percent: 150 }, actor));
      assert.equal(await readCapRow(db, 'van_rep_discount_cap_percent'), null, 'a refused save must store nothing');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (e) snake spelling refused passed');

  // (f) 100 is the top of the range: it saves.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await service.saveSettings({ vanRepDiscountCapPercent: 100 }, actor);
      const raw = await readCapRow(db, 'vanRepDiscountCapPercent');
      assert.ok(raw !== null, '100 must be stored');
      assert.equal(JSON.parse(raw as string), 100, 'the stored value must be 100');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (f) 100 saves passed');

  // (g) 0 saves (discount fully off, not an error).
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await service.saveSettings({ vanRepDiscountCapPercent: 0 }, actor);
      const raw = await readCapRow(db, 'vanRepDiscountCapPercent');
      assert.ok(raw !== null, '0 must be stored');
      assert.equal(JSON.parse(raw as string), 0, 'the stored value must be 0');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (g) 0 saves passed');

  // (h) A normal in-range value saves.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      const service = buildService(db);
      await service.saveSettings({ vanRepDiscountCapPercent: 5 }, actor);
      const raw = await readCapRow(db, 'vanRepDiscountCapPercent');
      assert.ok(raw !== null, '5 must be stored');
      assert.equal(JSON.parse(raw as string), 5, 'the stored value must be 5');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (h) 5 saves passed');

  // (i) A save that does not carry the cap leaves a stored cap alone.
  {
    const { pg, db } = await makeDb();
    try {
      await seedTenant(db);
      await (db as any)
        .insertInto('settings')
        .values({ tenant_id: TENANT, key: 'vanRepDiscountCapPercent', value: '5', account_id: ACCOUNT })
        .execute();
      const service = buildService(db);
      await service.saveSettings({ storeName: 'متجر آخر' }, actor);
      const raw = await readCapRow(db, 'vanRepDiscountCapPercent');
      assert.ok(raw !== null, 'the stored cap must survive an unrelated save');
      assert.equal(JSON.parse(raw as string), 5, 'the stored cap must be unchanged');
    } finally {
      await db.destroy();
    }
  }
  console.log('  (i) unrelated save keeps the cap passed');

  // (j) Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  {
    const invariants = readFileSync(INVARIANTS, 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }
  console.log('  invariant pin passed');

  // (k) Source pins: the save path carries the error code, the payload
  // builder carries the edited cap, and no frontend surface clips it
  // silently any more — the range error renders inline and the save
  // is disabled while the value is out of range.
  {
    const saveSrc = readFileSync(SAVE_SERVICE, 'utf8');
    assert.ok(
      saveSrc.includes('VAN_REP_DISCOUNT_CAP_OUT_OF_RANGE'),
      'settings-save.ts must carry the range error code',
    );
    const contractsSrc = readFileSync(CONTRACTS, 'utf8');
    assert.ok(
      contractsSrc.includes('vanRepDiscountCapPercent:'),
      'buildSettingsUpdatePayload must carry the edited cap value',
    );
    const mainFormSrc = readFileSync(MAIN_FORM, 'utf8');
    // The load mapping lives beside the form; neither file may clamp it.
    const formValuesSrc = readFileSync(
      path.join(FRONTEND, 'src', 'features', 'settings', 'lib', 'settings-form-values.ts'),
      'utf8',
    );
    assert.ok(formValuesSrc.includes('vanRepDiscountCapPercent'), 'the form values mapping carries the cap');
    for (const src of [mainFormSrc, formValuesSrc]) {
      assert.ok(
        !src.includes('vanRepDiscountCapPercent: parseBoundedNumber('),
        'the settings form must not clamp the cap on load',
      );
    }
    const rulesSrc = readFileSync(RULES_TAB, 'utf8');
    assert.ok(
      rulesSrc.includes('errors.vanRepDiscountCapPercent'),
      'the sales-inventory tab must render the cap error inline',
    );
    const actionsSrc = readFileSync(ACTIONS, 'utf8');
    assert.ok(
      actionsSrc.includes('form.formState.errors.vanRepDiscountCapPercent'),
      'the settings save button must disable while the cap is invalid',
    );
    const pageSrc = readFileSync(VAN_ADMIN_PAGE, 'utf8');
    assert.ok(
      !pageSrc.includes('Math.min(100, Math.max(0, storedCap))'),
      'the van-admin page must not clamp the stored cap into its draft',
    );
    const dialogSrc = readFileSync(VAN_ADMIN_DIALOG, 'utf8');
    assert.ok(
      !dialogSrc.includes('Math.min(100, Math.max(0, Number(e.target.value)'),
      'the van-admin dialog must not clamp the cap while typing',
    );
    assert.ok(dialogSrc.includes(RANGE_MESSAGE), 'the van-admin dialog must show the range error inline');
  }
  console.log('  source pins passed');

  console.log('van-rep-discount-cap-range checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
