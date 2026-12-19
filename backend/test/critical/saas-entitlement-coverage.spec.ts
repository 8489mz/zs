import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import {
  CONTROLLER_FEATURE_CODES,
  CONTROLLER_FEATURE_MATRIX,
  CORE_BASE_CONTROLLERS,
} from '../../src/core/tenant/controller-feature-matrix';
import { PlanFeatureService } from '../../src/core/auth/services/plan-feature.service';
import { assertTenantOperational, checkTenantOperational } from '../../src/core/auth/utils/portal-tenant-status';
import {
  migration as migration0369,
  GRANDFATHER_REASON,
} from '../../src/database/migrations/2040000000369_saas_entitlement_backfill';

/*
 * INV-CORE4-SAAS-ENTITLEMENT-COVERAGE + INV-CORE4-TENANT-OPERATIONAL
 * 1. Every controller class is classified exactly once (matrix gate or
 *    core-base), gated classes carry the literal decorator + an
 *    enforcing guard, core-base classes carry no gate.
 * 2. PlanFeatureService fails closed on a missing planId; explicit
 *    override/extra grants still win; ultimate never gains storefront.
 * 3. Migration 0369 backfills plan + grandfather grants for live
 *    tenants only, preserving hides and '-code' exclusions, and does
 *    not grandfather already-gated codes or service entitlements.
 * 4. assertTenantOperational blocks suspended/expired/no-subscription
 *    tenants and exempts platform/desktop.
 */

const SRC = join(__dirname, '..', '..', 'src');

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...controllerFiles(full));
    else if (entry.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

function testControllerClassification(): void {
  const seen = new Map<string, string>();
  for (const file of controllerFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    const classPattern = /export class (\w+Controller)\b/g;
    let match: RegExpExecArray | null;
    while ((match = classPattern.exec(text))) {
      const className = match[1];
      assert.ok(!seen.has(className), `duplicate controller class ${className}`);
      seen.set(className, text);
      const gated = className in CONTROLLER_FEATURE_MATRIX;
      const coreBase = CORE_BASE_CONTROLLERS.has(className);
      assert.ok(
        gated !== coreBase,
        `${className} must be exactly one of matrix/core-base (gated=${gated} core=${coreBase})`,
      );
      // Decorator block immediately preceding this class (files may
      // hold several controller classes with different classifications).
      const decoratorBlock = text.slice(Math.max(0, match.index - 800), match.index);
      if (gated) {
        const code = CONTROLLER_FEATURE_MATRIX[className];
        assert.ok(
          decoratorBlock.includes(`@RequireFeature('${code}')`),
          `${className} must carry literal @RequireFeature('${code}')`,
        );
        assert.ok(
          text.includes('PermissionsGuard') || text.includes('FeatureGuard'),
          `${className} must enforce its feature via PermissionsGuard or FeatureGuard`,
        );
      } else {
        assert.ok(!decoratorBlock.includes('@RequireFeature('), `${className} is core-base and must not be plan-gated`);
      }
    }
  }
  for (const className of Object.keys(CONTROLLER_FEATURE_MATRIX)) {
    assert.ok(seen.has(className), `matrix entry ${className} has no controller class`);
  }
  for (const className of CORE_BASE_CONTROLLERS) {
    assert.ok(seen.has(className), `core-base entry ${className} has no controller class`);
  }
  // Service-level entitlements are never controller codes: grandfathering
  // a screen must not grant POS sales or storefront orders.
  assert.ok(!CONTROLLER_FEATURE_CODES.includes('pos'), 'pos must not be a controller code');
  assert.ok(!CONTROLLER_FEATURE_CODES.includes('storefront'), 'storefront must not be a controller code');
  assert.equal(CONTROLLER_FEATURE_MATRIX['PosTerminalController'], 'posTerminal');
  assert.equal(CONTROLLER_FEATURE_MATRIX['StorefrontMerchantController'], 'storefrontAdmin');
  console.log(`  PASS §1: ${seen.size} controller classes classified exactly once`);
}

function testFailClosed(): void {
  const svc = new PlanFeatureService({} as never);
  // Missing plan fails closed even where the activity profile defaults grant.
  assert.equal(svc.hasFeature(undefined, [], 'sales', undefined, 'supermarket'), false);
  assert.equal(svc.hasFeature(undefined, [], 'inventory', undefined, 'warehousing'), false);
  // Explicit grants still win without a plan.
  assert.equal(svc.hasFeature(undefined, ['sales'], 'sales'), true);
  assert.equal(svc.hasFeature(undefined, [], 'sales', undefined, undefined, { sales: true }), true);
  assert.equal(svc.hasFeature('plan_ultimate', [], 'sales', undefined, undefined, { sales: false }), false);
  assert.equal(svc.hasFeature('plan_ultimate', ['-sales'], 'sales'), false);
  // Ultimate never gains storefront; omnichannel does.
  assert.equal(svc.hasFeature('plan_ultimate', [], 'storefront'), false);
  assert.equal(svc.hasFeature('plan_omnichannel', [], 'storefront'), true);
  // New codes resolve through the fallback plan lists.
  assert.equal(svc.hasFeature('plan_basic', [], 'partners'), true);
  assert.equal(svc.hasFeature('plan_basic', [], 'crm'), false);
  assert.equal(svc.hasFeature('plan_pro', [], 'whatsapp'), true);
  assert.equal(svc.hasFeature('plan_pro', [], 'approvals'), false);
  console.log('  PASS §2: fail-closed missing plan, override/extra precedence, storefront rule');
}

async function testMigrationAndOperational(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE plans (id TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT, description TEXT, price NUMERIC);
      CREATE TABLE features (id TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT, module TEXT);
      CREATE TABLE plan_features (plan_id TEXT, feature_code TEXT, PRIMARY KEY (plan_id, feature_code));
      CREATE TABLE tenants (
        id TEXT PRIMARY KEY, slug TEXT, status TEXT, plan_id TEXT,
        extra_features JSONB DEFAULT '[]'::jsonb, activity_type TEXT,
        trial_ends_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE tenant_subscriptions (
        id BIGSERIAL PRIMARY KEY, tenant_id TEXT, status TEXT,
        starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ, grace_ends_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE tenant_feature_overrides (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        tenant_id TEXT NOT NULL, feature_code VARCHAR(100) NOT NULL,
        granted BOOLEAN NOT NULL, granted_by BIGINT,
        granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_tenant_feature_overrides_tenant_feature UNIQUE (tenant_id, feature_code)
      );
      INSERT INTO tenants (id, slug, status, plan_id, extra_features, activity_type, trial_ends_at) VALUES
        ('live-null-plan', 'live', 'active', NULL, '[]', 'supermarket', NULL),
        ('live-basic', 'basic', 'trial', 'plan_basic', '["-crm"]', 'supermarket', now() + interval '7 days'),
        ('suspended-one', 'susp', 'suspended', NULL, '[]', 'supermarket', NULL);
      INSERT INTO tenant_feature_overrides (tenant_id, feature_code, granted, reason)
        VALUES ('live-basic', 'whatsapp', FALSE, 'super-admin hide');
      INSERT INTO tenant_subscriptions (tenant_id, status, ends_at)
        VALUES ('live-null-plan', 'active', now() + interval '30 days');
    `);

    await migration0369.up(db);

    const tenants = await sql<{
      id: string;
      plan_id: string | null;
    }>`SELECT id, plan_id FROM tenants ORDER BY id`.execute(db);
    const planById = new Map(tenants.rows.map((r) => [r.id, r.plan_id]));
    assert.equal(planById.get('live-null-plan'), 'plan_ultimate', 'live null-plan tenant backfilled');
    assert.equal(planById.get('live-basic'), 'plan_basic', 'existing plan untouched');
    assert.equal(planById.get('suspended-one'), null, 'suspended tenant not backfilled');

    const grants = await sql<{ tenant_id: string; feature_code: string; granted: boolean; reason: string }>`
      SELECT tenant_id, feature_code, granted, reason FROM tenant_feature_overrides ORDER BY tenant_id, feature_code
    `.execute(db);
    const forTenant = (id: string) => grants.rows.filter((r) => r.tenant_id === id);
    assert.ok(forTenant('live-null-plan').length >= 20, 'live tenant grandfathered');
    assert.ok(forTenant('live-null-plan').every((r) => r.granted && r.reason === GRANDFATHER_REASON));
    assert.equal(forTenant('suspended-one').length, 0, 'suspended tenant gets no grandfather grants');
    const basic = new Map(forTenant('live-basic').map((r) => [r.feature_code, r]));
    assert.equal(basic.get('whatsapp')?.granted, false, 'super-admin hide preserved');
    assert.ok(!basic.has('crm'), "'-crm' exclusion preserved, no grant inserted");
    // Already-gated codes and service entitlements are not grandfathered.
    for (const code of [
      'accounting',
      'contracting',
      'manufacturing',
      'maritime_freight',
      'pharmacy',
      'pos',
      'storefront',
    ]) {
      assert.ok(!basic.has(code), `${code} must not be grandfathered`);
    }
    assert.ok(basic.has('posTerminal') && basic.has('storefrontAdmin'), 'screen codes grandfathered');

    // New feature rows + plan assignment landed.
    const featureRows = await sql<{ code: string }>`SELECT code FROM features`.execute(db);
    for (const code of ['partners', 'crm', 'whatsapp', 'posTerminal', 'storefrontAdmin']) {
      assert.ok(
        featureRows.rows.some((r) => r.code === code),
        `feature ${code} seeded`,
      );
    }
    const ultimateStorefront = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM plan_features WHERE plan_id = 'plan_ultimate' AND feature_code = 'storefront'
    `.execute(db);
    assert.equal(Number(ultimateStorefront.rows[0].n), 0, 'ultimate gets no storefront plan feature');

    // Operational gate on real rows.
    assert.equal((await checkTenantOperational(db, undefined, 'live-null-plan')).blocked, false);
    assert.equal((await checkTenantOperational(db, undefined, 'suspended-one')).blocked, true);
    assert.equal((await checkTenantOperational(db, undefined, 'live-basic')).blocked, false, 'trial in date allowed');
    await assert.rejects(() => assertTenantOperational(db, undefined, 'suspended-one'), /إيقاف/);
    assert.equal((await checkTenantOperational(db, undefined, '')).blocked, true, 'empty tenant blocked');
    assert.equal((await checkTenantOperational(db, undefined, 'zs')).blocked, false, 'platform exempt');
    const previousMode = process.env.APP_MODE;
    process.env.APP_MODE = 'SELF_CONTAINED';
    try {
      assert.equal((await checkTenantOperational(db, undefined, 'suspended-one')).blocked, false, 'desktop exempt');
    } finally {
      if (previousMode === undefined) delete process.env.APP_MODE;
      else process.env.APP_MODE = previousMode;
    }
    console.log('  PASS §3: migration 0369 backfill/grandfather + operational gate');
  } finally {
    await db.destroy().catch(() => undefined);
    await pg.close();
  }
}

async function main(): Promise<void> {
  testControllerClassification();
  testFailClosed();
  await testMigrationAndOperational();
  console.log('saas-entitlement-coverage.spec: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
