import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Kysely, Migrator } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { PlanFeatureService } from '../../src/core/auth/services/plan-feature.service';
import { INDUSTRY_PROFILES, resolvePillarScopedFeatures } from '../../src/core/tenant/industry-profiles';
import { CONTROLLER_FEATURE_MATRIX } from '../../src/core/tenant/controller-feature-matrix';
import { getFallbackPlanFeatures } from '../../src/core/tenant/plan-tier.util';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import { freshPGlite } from '../helpers/pglite-clone';

/*
 * The server side of the activity matrix. For every activity in INDUSTRY_PROFILES and every
 * plan seeded by the migrations, pins (a) which vertical controllers the real hasFeature
 * accepts and (b) the tenant.features list the session builds for the UI.
 *
 * The result is committed as the contract the frontend guard
 * (vertical-activity-parity.spec.ts) replays the router's decision against. Regenerate after
 * an intended change with: UPDATE_ACTIVITY_CONTRACT=1 npx ts-node <this file>
 */

const CONTRACT = path.resolve(
  __dirname,
  '../../../frontend/src/app/router/server-parity/server-activity-contract.json',
);

/** Controllers that serve one vertical; their class feature is the vertical's gate. */
const VERTICAL_CONTROLLERS: Record<string, string> = {
  KdsController: 'restaurant',
  KitchenPrintersController: 'restaurant',
  RestaurantAdvancedFnbController: 'restaurant',
  RestaurantFoodWasteController: 'restaurant',
  TableReservationsController: 'restaurant',
  TableServiceCallsController: 'restaurant',
  PharmacyController: 'pharmacy',
  MaintenanceController: 'maintenance',
  TradeInController: 'maintenance',
  DeliveryRepsController: 'deliveryReps',
  VanReportsController: 'deliveryReps',
  VanSalesAdminController: 'deliveryReps',
  VanDiscountOtpController: 'deliveryReps',
  ManufacturingController: 'manufacturing',
  ImportSalesController: 'import',
  SettingsImportController: 'import',
  ContractingAdminController: 'contracting',
  ContractingAssuranceController: 'contracting',
  ContractingCoreController: 'contracting',
  ContractingExecutionController: 'contracting',
  ContractingFieldController: 'contracting',
  ContractingFinanceController: 'contracting',
  ContractingPlanningController: 'contracting',
  MaritimeFreightController: 'maritime_freight',
};

async function migratedDb(): Promise<Kysely<any>> {
  const names = ['pg_trgm', 'btree_gist', 'pgcrypto', 'uuid_ossp'];
  const loaded = await Promise.all(names.map((name) => import(`@electric-sql/pglite/contrib/${name}` as string)));
  const extensions = Object.fromEntries(names.map((name, i) => [name, loaded[i][name]]));
  const pg = await freshPGlite({ extensions } as never);
  // Multi-statement raw SQL migrations go through exec(), as in migrations-from-scratch.
  const query = pg.query.bind(pg);
  (pg as any).query = async (text: string, params?: any[], options?: any) => {
    if (params?.length) return query(text, params, options);
    const results = await pg.exec(text, options);
    return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
  };
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const folder = path.resolve(__dirname, '../../src/database/migrations');
  const { error } = await new Migrator({ db, provider: new FileMigrationProvider(folder) }).migrateToLatest();
  if (error) throw error;
  return db;
}

async function buildContract(db: Kysely<any>): Promise<string> {
  const rows = await db.selectFrom('plan_features').select(['plan_id', 'feature_code']).execute();
  const planRows: Record<string, string[]> = {};
  for (const row of rows) (planRows[row.plan_id] ||= []).push(row.feature_code);
  const plans = Object.keys(planRows).sort();
  assert.ok(plans.length >= 19, `expected every seeded plan, saw ${plans.length}`);

  const checker = new PlanFeatureService(db as never);
  await checker.refreshCache();
  const verticalCodes = [...new Set(Object.values(VERTICAL_CONTROLLERS))].sort();

  const lines: string[] = [];
  for (const key of Object.keys(INDUSTRY_PROFILES).sort()) {
    const profile = INDUSTRY_PROFILES[key as keyof typeof INDUSTRY_PROFILES];
    const groups = new Map<string, string[]>();
    for (const plan of plans) {
      const accepts = verticalCodes.filter((code) => checker.hasFeature(plan, [], code, profile.pillar, profile.key));
      // The same inputs session.service uses to build tenant.features.
      const planFeatures = planRows[plan].length
        ? planRows[plan]
        : getFallbackPlanFeatures(plan, { includeServicesOnPro: true });
      const features = resolvePillarScopedFeatures(profile.key, planFeatures).sort();
      // Listed for the UI although the guard would refuse it on this plan. 'pos' and
      // 'storefront' are service-level codes that no controller class carries.
      const refused = [...new Set(Object.values(CONTROLLER_FEATURE_MATRIX))]
        .filter((code) => features.includes(code))
        .filter((code) => !checker.hasFeature(plan, [], code, profile.pillar, profile.key))
        .sort();
      const signature = JSON.stringify({ accepts, features, refused });
      groups.set(signature, [...(groups.get(signature) ?? []), plan]);
    }
    const entries = [...groups].map(([signature, names]) => {
      const { accepts, features, refused } = JSON.parse(signature);
      return `      ${JSON.stringify({ plans: names, accepts, features, refused })}`;
    });
    lines.push(
      `    ${JSON.stringify(key)}: {\n      "pillar": ${JSON.stringify(profile.pillar)},\n` +
        `      "defaults": ${JSON.stringify([...profile.defaultFeatures].sort())},\n` +
        `      "results": [\n  ${entries.join(',\n  ')}\n      ]\n    }`,
    );
  }
  return `{\n  "verticalFeatures": ${JSON.stringify(verticalCodes)},\n  "activities": {\n${lines.join(',\n')}\n  }\n}\n`;
}

async function main(): Promise<void> {
  for (const [controller, feature] of Object.entries(VERTICAL_CONTROLLERS)) {
    assert.equal(CONTROLLER_FEATURE_MATRIX[controller], feature, `${controller} must gate on '${feature}'`);
  }
  // A new controller gated on a vertical feature must join the matrix above.
  const verticalCodes = new Set(Object.values(VERTICAL_CONTROLLERS).filter((code) => code !== 'deliveryReps'));
  const missing = Object.entries(CONTROLLER_FEATURE_MATRIX)
    .filter(([controller, feature]) => verticalCodes.has(feature) && !VERTICAL_CONTROLLERS[controller])
    .map(([controller]) => controller);
  assert.deepEqual(missing, [], 'vertical controllers missing from the activity matrix');

  const db = await migratedDb();
  const contract = await buildContract(db);
  await db.destroy();
  if (process.env.UPDATE_ACTIVITY_CONTRACT === '1') fs.writeFileSync(CONTRACT, contract);
  assert.equal(
    contract,
    fs.readFileSync(CONTRACT, 'utf8').replace(/\r\n/g, '\n'),
    'server activity decisions changed: review them, then regenerate with UPDATE_ACTIVITY_CONTRACT=1',
  );
  console.log('vertical-activity-matrix: PASS');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
