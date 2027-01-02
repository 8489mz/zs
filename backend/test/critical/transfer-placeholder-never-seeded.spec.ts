/*
 * The wallet/InstaPay settings fields used to seed a placeholder
 * number (and a named wallet provider) when the tenant never set
 * them, so an untouched save stored a payable number nobody typed.
 * The form no longer seeds it; this spec pins the defensive server
 * half: a placeholder arriving from an old client is stored as
 * empty, a genuine typed number/provider passes untouched, and
 * empty stays empty. It also pins both new invariant entries
 * exactly once, with the van-cards entry as the file tail.
 *
 * HOW THIS IS DRIVEN: the real SettingsService.saveSettings over
 * PGlite, one fresh database per case — the same harness as the
 * rep-discount-cap range spec.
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
import { GUARD_TAIL_INV } from '../pins';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');
const PLACEHOLDER = '01018017523';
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
  return { pg, db };
}

function buildService(db: Kysely<Database>): SettingsService {
  const auditStub = { log: async () => undefined };
  const authCacheStub = { invalidateTenant: () => undefined };
  return new SettingsService(db as any, auditStub as any, authCacheStub as any);
}

async function readSetting(db: Kysely<Database>, key: string): Promise<unknown> {
  const row = await (db as any)
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', TENANT)
    .where('key', '=', key)
    .executeTakeFirst();
  return row ? JSON.parse(String(row.value)) : null;
}

async function saveAndRead(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { db } = await makeDb();
  try {
    await buildService(db).saveSettings(payload, actor);
    return {
      instapayAddress: await readSetting(db, 'instapayAddress'),
      walletNumber: await readSetting(db, 'walletNumber'),
      walletProviderName: await readSetting(db, 'walletProviderName'),
    };
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  // (a) Placeholder in both fields + seeded provider stores empty.
  {
    const stored = await saveAndRead({
      instapayAddress: PLACEHOLDER,
      walletNumber: PLACEHOLDER,
      walletProviderName: 'فودافون كاش',
    });
    assert.deepEqual(stored, { instapayAddress: '', walletNumber: '', walletProviderName: '' });
  }
  console.log('  (a) placeholder stores empty passed');

  // (b) International forms of the placeholder store empty too.
  {
    const stored = await saveAndRead({
      instapayAddress: `+20${PLACEHOLDER.slice(1)}`,
      walletNumber: `0020${PLACEHOLDER.slice(1)}`,
      walletProviderName: 'فودافون كاش',
    });
    assert.deepEqual(stored, { instapayAddress: '', walletNumber: '', walletProviderName: '' });
  }
  console.log('  (b) international placeholder forms passed');

  // (c) A genuine typed number and provider pass untouched.
  {
    const stored = await saveAndRead({
      instapayAddress: 'ahmed@instapay',
      walletNumber: '01012345678',
      walletProviderName: 'فودافون كاش',
    });
    assert.deepEqual(stored, {
      instapayAddress: 'ahmed@instapay',
      walletNumber: '01012345678',
      walletProviderName: 'فودافون كاش',
    });
  }
  console.log('  (c) genuine values pass passed');

  // (d) Empty stays empty; a provider typed without a number stays.
  {
    const stored = await saveAndRead({ instapayAddress: '', walletNumber: '', walletProviderName: 'Orange Cash' });
    assert.deepEqual(stored, { instapayAddress: '', walletNumber: '', walletProviderName: 'Orange Cash' });
  }
  console.log('  (d) empty stays empty passed');

  // (e) Both invariant entries exactly once; the van-cards entry is
  // the guard tail.
  {
    const invariants = readFileSync(INVARIANTS, 'utf8');
    for (const id of ['INV-TRANSFER-PLACEHOLDER-NEVER-SEEDED', 'INV-VAN-SETTINGS-CARDS-VAN-GATED']) {
      const count = (invariants.match(new RegExp(id, 'g')) || []).length;
      assert.equal(count, 1, `${id} must appear exactly once in ARCHITECTURE_INVARIANTS.md`);
    }
    const ids = invariants
      .split('\n')
      .filter((line) => line.startsWith('- INV-'))
      .map((line) => line.split(' ')[1]);
    assert.equal(ids[ids.length - 1], GUARD_TAIL_INV, 'the guard tail pin must name the newest entry');
    assert.equal(GUARD_TAIL_INV, 'INV-VAN-CHANNEL-RECLASSIFY-SUPERVISOR-PASSWORD-AND-DUPLICATE-WAREHOUSE');
  }
  console.log('  (e) invariant pins passed');

  console.log('transfer-placeholder-never-seeded checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
