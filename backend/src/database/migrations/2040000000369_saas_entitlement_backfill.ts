import { Kysely, sql } from 'kysely';

/**
 * 0369 — Core Pack 4 Axis 3 SaaS entitlement coverage
 * (INV-CORE4-SAAS-ENTITLEMENT-COVERAGE).
 *
 * The companion code adds @RequireFeature to every non-core
 * controller (CONTROLLER_FEATURE_MATRIX) and makes PlanFeatureService
 * fail closed when a tenant has no planId. This migration runs first
 * (migrations run before the code swap) and guarantees no live screen
 * closes:
 *
 * 1. New feature codes (partners, pricing, returns, treasury, crm,
 *    approvals, aiCopilot, ownerAlerts, whatsapp, services, pos) are
 *    registered in `features` and assigned to plans by level:
 *    L1 core commerce, L2 operations, L3 finance/compliance/enterprise.
 *    plan_ultimate receives every code except storefront (the existing
 *    hard rule: storefront is omnichannel-only); plan_omnichannel
 *    receives all.
 * 2. Every pre-existing active/trial tenant with plan_id IS NULL is
 *    backfilled to plan_ultimate — the plan those tenants effectively
 *    had under the old "no plan means everything" rule.
 * 3. Every pre-existing active/trial tenant receives a grandfather
 *    grant override for each NEWLY gated feature code (codes whose
 *    controllers were already gated before this pack are excluded —
 *    those screens were already closed to non-entitled tenants), EXCEPT where a
 *    super-admin already recorded an override (a hide stays hidden)
 *    or extra_features carries an explicit '-code' exclusion. Their
 *    screens were open before the gate existed; they stay open until
 *    a super-admin deliberately removes the override. New tenants get
 *    no grandfather rows and are governed by their plan alone.
 *
 * Suspended/expired tenants are deliberately not backfilled: they
 * cannot log in, and reactivation assigns a plan explicitly.
 * Forward-only: down() is a no-op because deleting grandfather grants
 * would close live screens.
 */

const L1_FEATURES = [
  'sales',
  'catalog',
  'sessions',
  'cashDrawer',
  'partners',
  'pricing',
  'returns',
  'treasury',
  'services',
  'pos',
  'posTerminal',
  'storefrontAdmin',
];
const L2_FEATURES = [
  'purchases',
  'inventory',
  'reports',
  'loyalty',
  'deliveryReps',
  'installments',
  'crm',
  'whatsapp',
  'ownerAlerts',
];
const L3_FEATURES = ['accounting', 'fixed_assets', 'hr', 'taxIntegration', 'vat_declaration', 'approvals', 'aiCopilot'];
const VERTICAL_FEATURES = [
  'manufacturing',
  'import',
  'pharmacy',
  'maintenance',
  'restaurant',
  'clothing',
  'contracting',
  'maritime_freight',
];

/**
 * Codes whose controllers gain a gate in this pack (spec-pinned
 * against CONTROLLER_FEATURE_MATRIX minus the already-gated codes
 * accounting/cashDrawer/contracting/maintenance/manufacturing/
 * maritime_freight/pharmacy). Only these are grandfathered.
 */
const GRANDFATHER_FEATURE_CODES = [
  'aiCopilot',
  'approvals',
  'catalog',
  'crm',
  'deliveryReps',
  'hr',
  'import',
  'installments',
  'inventory',
  'ownerAlerts',
  'partners',
  'posTerminal',
  'pricing',
  'purchases',
  'reports',
  'restaurant',
  'returns',
  'sales',
  'services',
  'storefrontAdmin',
  'taxIntegration',
  'treasury',
  'vat_declaration',
  'whatsapp',
];

const FEATURE_ROWS: Array<[string, string, string]> = [
  ['partners', 'العملاء والموردون', 'partners'],
  ['pricing', 'التسعير وقوائم الأسعار', 'pricing'],
  ['returns', 'المرتجعات', 'sales'],
  ['treasury', 'الخزينة والمصروفات', 'treasury'],
  ['crm', 'إدارة علاقات العملاء', 'crm'],
  ['approvals', 'سير الموافقات', 'approvals'],
  ['aiCopilot', 'المساعد الذكي', 'aiCopilot'],
  ['ownerAlerts', 'تنبيهات المالك', 'ownerAlerts'],
  ['whatsapp', 'بوابة الواتساب', 'whatsapp'],
  ['services', 'الخدمات', 'services'],
  ['pos', 'نقطة البيع', 'sales'],
  ['posTerminal', 'شاشة نقطة البيع', 'sales'],
  ['storefrontAdmin', 'إدارة المتجر الإلكتروني', 'storefront'],
];

export const GRANDFATHER_REASON = 'core-pack-4-axis3 grandfather: screen was open before the feature gate';

export const migration = {
  async up(db: Kysely<any>): Promise<void> {
    // Plans referenced below must exist before plan_features FKs.
    await sql`
      INSERT INTO plans (id, code, name, description, price) VALUES
        ('plan_basic', 'basic', 'الأساسية', 'الباقة الأساسية', 0),
        ('plan_pro', 'pro', 'الاحترافية', 'الباقة المتقدمة', 500),
        ('plan_ultimate', 'ultimate', 'المتكاملة', 'الباقة الشاملة', 1000),
        ('plan_omnichannel', 'omnichannel', 'التجارة الشاملة', 'باقة التجارة الشاملة', 2000)
      ON CONFLICT (code) DO NOTHING
    `.execute(db);

    for (const [code, name, module] of FEATURE_ROWS) {
      await sql`
        INSERT INTO features (id, code, name, module)
        VALUES (${'feat_' + code}, ${code}, ${name}, ${module})
        ON CONFLICT (code) DO NOTHING
      `.execute(db);
    }

    const assign = async (planIds: string[], codes: string[]) => {
      for (const planId of planIds) {
        for (const code of codes) {
          await sql`
            INSERT INTO plan_features (plan_id, feature_code)
            SELECT ${planId}, ${code}
            WHERE EXISTS (SELECT 1 FROM plans WHERE id = ${planId})
              AND EXISTS (SELECT 1 FROM features WHERE code = ${code})
            ON CONFLICT DO NOTHING
          `.execute(db);
        }
      }
    };

    const tierPlans = (level: number) => [1, 2, 3, 4, 5].map((band) => `tier_band${band}_L${level}`);
    await assign(['plan_basic', ...tierPlans(1)], L1_FEATURES);
    await assign(['plan_pro', ...tierPlans(2)], [...L1_FEATURES, ...L2_FEATURES]);
    await assign(tierPlans(3), [...L1_FEATURES, ...L2_FEATURES, ...L3_FEATURES]);
    await assign(['plan_ultimate'], [...L1_FEATURES, ...L2_FEATURES, ...L3_FEATURES, ...VERTICAL_FEATURES]);
    await assign(
      ['plan_omnichannel'],
      [...L1_FEATURES, ...L2_FEATURES, ...L3_FEATURES, ...VERTICAL_FEATURES, 'storefront'],
    );

    // Backfill plan for live tenants that relied on "no plan = all".
    await sql`
      UPDATE tenants
      SET plan_id = 'plan_ultimate', updated_at = NOW()
      WHERE plan_id IS NULL AND status IN ('active', 'trial')
    `.execute(db);

    // Grandfather grants: preserve every screen that was open, while
    // respecting an existing override row or an explicit '-code'
    // exclusion in extra_features.
    await sql`CREATE TABLE IF NOT EXISTS tenant_feature_overrides (
      id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      feature_code VARCHAR(100) NOT NULL,
      granted BOOLEAN NOT NULL,
      granted_by BIGINT,
      granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_tenant_feature_overrides_tenant_feature UNIQUE (tenant_id, feature_code)
    )`.execute(db);

    for (const code of GRANDFATHER_FEATURE_CODES) {
      await sql`
        INSERT INTO tenant_feature_overrides (tenant_id, feature_code, granted, reason)
        SELECT t.id, ${code}, TRUE, ${GRANDFATHER_REASON}
        FROM tenants t
        WHERE t.status IN ('active', 'trial')
          AND NOT EXISTS (
            SELECT 1 FROM tenant_feature_overrides o
            WHERE o.tenant_id = t.id AND o.feature_code = ${code}
          )
          AND NOT (COALESCE(t.extra_features, '[]'::jsonb) @> to_jsonb(${'-' + code}::text))
        ON CONFLICT (tenant_id, feature_code) DO NOTHING
      `.execute(db);
    }
  },

  async down(_db: Kysely<any>): Promise<void> {
    // Forward-only: removing grandfather grants or the plan backfill
    // would close live tenant screens. A super-admin removes
    // individual overrides through the plan modal instead.
  },
};
