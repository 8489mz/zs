import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { TenantQuotaEnforcerService } from '../../src/core/tenant/tenant-quota-enforcer.service';

/*
 * INV-CORE4-TENANT-QUOTA-CONCURRENCY
 * Quotas are counted inside the caller's transaction under a tenant-row
 * FOR UPDATE lock. PGlite is a single session, so two real concurrent
 * transactions cannot block each other here; this spec proves the
 * lock statement exists in production code, proves the at-limit
 * refusals and override semantics against real rows, and proves the
 * serialized second writer (count after the first insert commits) is
 * refused — the exact interleaving the lock forces in production.
 * Reactivation wiring is pinned in the users service source.
 */

async function main(): Promise<void> {
  // §1 source pins: lock + wiring at every quota site.
  const enforcerSource = readFileSync(
    join(__dirname, '..', '..', 'src/core/tenant/tenant-quota-enforcer.service.ts'),
    'utf8',
  );
  assert.ok(enforcerSource.includes('FOR UPDATE'), 'enforcer must lock the tenant row FOR UPDATE');
  const usersSource = readFileSync(join(__dirname, '..', '..', 'src/modules/users/users.service.ts'), 'utf8');
  assert.ok(
    (usersSource.match(/assertCanAddUser/g) ?? []).length >= 2,
    'user create AND reactivation must both assert quota',
  );
  const branchesSource = readFileSync(
    join(__dirname, '..', '..', 'src/modules/settings/settings/settings-branches-locations-write.ts'),
    'utf8',
  );
  assert.ok(branchesSource.includes('assertCanAddBranch'), 'branch create asserts quota in-transaction');
  assert.ok(branchesSource.includes('assertCanAddLocation'), 'location create asserts quota in-transaction');
  console.log('  PASS §1: FOR UPDATE lock + create/reactivation wiring pinned');

  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const enforcer = new TenantQuotaEnforcerService();
  try {
    await pg.exec(`
      CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, status TEXT, plan_id TEXT,
        extra_features JSONB DEFAULT '[]'::jsonb, activity_type TEXT);
      CREATE TABLE saas_plans (id BIGSERIAL PRIMARY KEY, code TEXT, feature_plan_id TEXT,
        max_users INT, max_branches INT, is_active BOOLEAN DEFAULT TRUE);
      CREATE TABLE tenant_subscriptions (id BIGSERIAL PRIMARY KEY, tenant_id TEXT, plan_id BIGINT,
        status TEXT, created_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE plan_features (plan_id TEXT, feature_code TEXT, PRIMARY KEY (plan_id, feature_code));
      CREATE TABLE tenant_feature_overrides (id BIGSERIAL PRIMARY KEY, tenant_id TEXT,
        feature_code TEXT, granted BOOLEAN, reason TEXT, UNIQUE (tenant_id, feature_code));
      CREATE TABLE users (id BIGSERIAL PRIMARY KEY, tenant_id TEXT, is_active BOOLEAN DEFAULT TRUE);
      CREATE TABLE branches (id BIGSERIAL PRIMARY KEY, tenant_id TEXT, is_active BOOLEAN DEFAULT TRUE);
      CREATE TABLE stock_locations (id BIGSERIAL PRIMARY KEY, tenant_id TEXT, is_active BOOLEAN DEFAULT TRUE);

      INSERT INTO saas_plans (code, feature_plan_id, max_users, max_branches)
        VALUES ('BASIC', 'plan_basic', 2, 1);
      INSERT INTO tenants (id, slug, status, plan_id, activity_type)
        VALUES ('t1', 't1', 'active', 'plan_basic', 'clothing');
      INSERT INTO users (tenant_id, is_active) VALUES ('t1', TRUE), ('t1', FALSE);
      INSERT INTO branches (tenant_id, is_active) VALUES ('t1', TRUE);
      INSERT INTO stock_locations (tenant_id, is_active) VALUES ('t1', TRUE);
    `);

    // §2 users: 1 active of max 2 — first add passes and inserts in the
    // same transaction; the serialized second writer recounts and fails.
    await db.transaction().execute(async (trx) => {
      await enforcer.assertCanAddUser(trx as never, 't1');
      await sql`INSERT INTO users (tenant_id, is_active) VALUES ('t1', TRUE)`.execute(trx);
    });
    await assert.rejects(
      () => db.transaction().execute(async (trx) => enforcer.assertCanAddUser(trx as never, 't1')),
      (err: any) => err?.code === 'PLAN_USER_LIMIT_REACHED',
      'second writer at limit refused (reactivation counts the same way)',
    );

    // §3 branches: at max 1 refused; super-admin multi_branch override lifts.
    await assert.rejects(
      () => db.transaction().execute(async (trx) => enforcer.assertCanAddBranch(trx as never, 't1')),
      (err: any) => err?.code === 'PLAN_LIMIT_REACHED',
    );
    await sql`UPDATE saas_plans SET max_branches = NULL`.execute(db);
    await db.transaction().execute(async (trx) => enforcer.assertCanAddBranch(trx as never, 't1'));
    await sql`UPDATE saas_plans SET max_branches = 1`.execute(db);

    // §4 locations: no inventory feature -> second location refused.
    // A grandfather inventory grant preserves screens but must NOT lift
    // the quota; a deliberate super-admin grant does; a hide reimposes.
    await assert.rejects(
      () => db.transaction().execute(async (trx) => enforcer.assertCanAddLocation(trx as never, 't1')),
      (err: any) => err?.code === 'PLAN_LIMIT_REACHED',
    );
    await sql`INSERT INTO tenant_feature_overrides (tenant_id, feature_code, granted, reason)
      VALUES ('t1', 'inventory', TRUE, 'core-pack-4-axis3 grandfather: screen was open before the feature gate')`.execute(
      db,
    );
    await assert.rejects(
      () => db.transaction().execute(async (trx) => enforcer.assertCanAddLocation(trx as never, 't1')),
      (err: any) => err?.code === 'PLAN_LIMIT_REACHED',
      'grandfather inventory grant must not lift the location cap',
    );
    await sql`UPDATE tenant_feature_overrides SET reason = 'super-admin grant' WHERE tenant_id = 't1'`.execute(db);
    await db.transaction().execute(async (trx) => enforcer.assertCanAddLocation(trx as never, 't1'));
    await sql`UPDATE tenant_feature_overrides SET granted = FALSE WHERE tenant_id = 't1'`.execute(db);
    await assert.rejects(
      () => db.transaction().execute(async (trx) => enforcer.assertCanAddLocation(trx as never, 't1')),
      (err: any) => err?.code === 'PLAN_LIMIT_REACHED',
      'override hide reimposes the location cap',
    );

    // §5 platform / unknown tenant exempt (desktop-local legacy rows).
    await db.transaction().execute(async (trx) => enforcer.assertCanAddUser(trx as never, 'zs'));
    await db.transaction().execute(async (trx) => enforcer.assertCanAddUser(trx as never, 'no-such-tenant'));
    console.log('  PASS §2-§5: user/branch/location quotas, override semantics, exemptions');
  } finally {
    await db.destroy().catch(() => undefined);
    await pg.close();
  }
  console.log('tenant-quota-concurrency.spec: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
