import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { Kysely } from 'kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';

import { getIndustryProfile } from '../../tenant/industry-profiles';
import { getFallbackPlanFeatures } from '../../tenant/plan-tier.util';

@Injectable()
export class PlanFeatureService implements OnModuleInit {
  private planFeatures = new Map<string, Set<string>>();
  private cacheLoadedAt = 0;
  private refreshInFlight: Promise<void> | null = null;

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async onModuleInit() {
    await this.refreshCache();
  }

  async refreshCache() {
    try {
      const rows = await this.db.selectFrom('plan_features').select(['plan_id', 'feature_code']).execute();
      const newCache = new Map<string, Set<string>>();

      for (const row of rows) {
        if (!newCache.has(row.plan_id)) {
          newCache.set(row.plan_id, new Set());
        }
        newCache.get(row.plan_id)!.add(row.feature_code);
      }

      this.planFeatures = newCache;
      this.cacheLoadedAt = Date.now();
    } catch (error: any) {
      // Table might not exist yet if migrations haven't run
      this.planFeatures = new Map<string, Set<string>>();
      console.warn(`[PlanFeatureService] Could not refresh cache (possibly missing table): ${error.message}`);
    }
  }

  /**
   * Prompt 3 [C23]: package/plan changes invalidate immediately.
   * Callers that mutate a tenant's plan (or plan_features rows)
   * invoke this so the next hasFeature decision reads fresh rows
   * instead of the boot-time cache. A stale-cache background refresh
   * (60s) is the backstop for paths that cannot reach this service.
   */
  async invalidatePlanCache(): Promise<void> {
    this.cacheLoadedAt = 0;
    await this.refreshCache();
  }

  /** Convenience for session-auth call sites carrying the full auth context. */
  hasFeatureForAuth(
    auth: {
      planId?: string;
      extraFeatures?: string[];
      pillar?: string;
      activityType?: string;
      featureOverrides?: Record<string, boolean>;
    },
    requiredFeature: string,
  ): boolean {
    return this.hasFeature(
      auth.planId,
      auth.extraFeatures,
      requiredFeature,
      auth.pillar,
      auth.activityType,
      auth.featureOverrides,
    );
  }

  private refreshIfStale(): void {
    // Never background-refresh before the first explicit load
    // (onModuleInit / refreshCache): hasFeature runs inside sale
    // transactions, and an unawaited query on the same connection
    // can queue behind the open transaction and stall it.
    if (this.cacheLoadedAt === 0) return;
    if (Date.now() - this.cacheLoadedAt < 60_000 || this.refreshInFlight) return;
    // Stamp the attempt: a failing refresh (missing table in a
    // partially-migrated DB) must not re-query on every hasFeature.
    this.cacheLoadedAt = Date.now();
    this.refreshInFlight = this.refreshCache().finally(() => {
      this.refreshInFlight = null;
    });
  }

  hasFeature(
    planId: string | undefined,
    extraFeatures: string[] | undefined,
    requiredFeature: string,
    pillar?: string,
    activityType?: string,
    featureOverrides?: Record<string, boolean>,
  ): boolean {
    // P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): a super-admin per-tenant
    // override beats every other source — plan exclusion, extra_features
    // grant/exclusion, and the profile/subVertical blocks below. A grant
    // turns the feature on even where the mode default is off (POS on
    // wholesale_van); a hide turns it off even where the plan grants it.
    if (featureOverrides && requiredFeature in featureOverrides) {
      return featureOverrides[requiredFeature];
    }
    if (extraFeatures && extraFeatures.includes(`-${requiredFeature}`)) {
      return false;
    }
    if (extraFeatures && extraFeatures.includes(requiredFeature)) {
      return true;
    }

    // INV-CORE4-SAAS-ENTITLEMENT-COVERAGE: no plan, no feature.
    // Migration 0369 backfills plan_id (and grandfather grant
    // overrides) for every pre-existing active/trial tenant before
    // this fail-closed rule lands, so a missing planId now means a
    // tenant that was never provisioned with a plan — profile
    // defaults must not silently grant it a paid module. Explicit
    // super-admin grants above (override / extraFeatures) still win.
    if (!planId) {
      return false;
    }

    this.refreshIfStale();

    // Prompt 3 [C23]: the tenant's PLAN is checked before profile
    // defaultFeatures. Profile defaults used to grant paid modules
    // (deliveryReps, pharmacy, restaurant, storefront, accounting…)
    // to any tenant whose activity listed them, whatever plan they
    // bought. Now: hard pillar/subVertical blocks first, then the
    // plan grant (plan_features rows, else the tier fallback list —
    // omnichannel included: it is a feature list, never "all
    // features"), then only the core operational defaults that no
    // plan row names (catalog/products/customers/suppliers and the
    // cashier surface) so daily work is never blocked. Existing
    // tenants keep every screen they had via the grandfather
    // overrides seeded by migration 0374; new tenants are governed
    // by their plan alone.
    const profile = getIndustryProfile(activityType);
    const isContracting = pillar === 'contracting' || activityType === 'contracting';
    const isMaritime = pillar === 'maritime_freight' || activityType === 'maritime_freight';
    const isDedicatedPillar = isContracting || isMaritime;

    // Free delivery reps are a commerce-activity feature (retail,
    // market, attar, clothes, restaurant, pharmacy, maintenance,
    // van): contracting, maritime and manufacturing tenants never
    // gain it from a plan row. A super-admin override grant above
    // still wins; warehousing/services blocks sit below.
    if (
      isContracting &&
      ['pharmacy', 'restaurant', 'maritime_freight', 'storefront', 'kds', 'deliveryReps'].includes(requiredFeature)
    ) {
      return false;
    }
    if (
      isMaritime &&
      ['pharmacy', 'restaurant', 'contracting', 'manufacturing', 'storefront', 'pos', 'kds', 'deliveryReps'].includes(
        requiredFeature,
      )
    ) {
      return false;
    }
    if (!isDedicatedPillar && profile.subVertical === 'manufacturing' && requiredFeature === 'deliveryReps') {
      return false;
    }
    if (!isDedicatedPillar) {
      if (
        profile.subVertical === 'warehousing' &&
        ['pos', 'cashDrawer', 'storefront', 'kds', 'displays', 'signage', 'deliveryReps'].includes(requiredFeature)
      ) {
        return false;
      }
      if (
        profile.subVertical === 'services' &&
        ['pos', 'cashDrawer', 'inventory', 'storefront', 'kds', 'displays', 'signage', 'deliveryReps'].includes(
          requiredFeature,
        )
      ) {
        return false;
      }
      if (profile.subVertical === 'wholesale_van' && ['pos', 'kds', 'displays', 'signage'].includes(requiredFeature)) {
        return false;
      }
      // wholesale_van cashDrawer = office day shift (opening cash +
      // rep settlement remittances); granted via profile defaults
      // below, POS itself stays blocked above.
      if (['contracting', 'maritime_freight'].includes(requiredFeature)) {
        return false;
      }
    }

    // Storefront stays omnichannel-only (existing hard rule).
    if (planId === 'plan_ultimate' && requiredFeature === 'storefront') return false;

    const planFeatures = this.planFeatures.get(planId);
    const planGrants = planFeatures
      ? planFeatures.has(requiredFeature)
      : getFallbackPlanFeatures(planId).includes(requiredFeature);
    if (planGrants) return true;

    // Core operational defaults plus the profile's own vertical
    // identity (a maritime tenant is a maritime tenant whatever
    // level it bought; paid add-ons around it stay plan-gated).
    const CORE_PROFILE_FEATURES = [
      'catalog',
      'products',
      'customers',
      'suppliers',
      'sales',
      'sessions',
      'cashDrawer',
      'pos',
      'contracting',
      'maritime_freight',
      'pharmacy',
      'restaurant',
      'manufacturing',
      'maintenance',
      'services',
      'clothing',
      'import',
      'vanSales',
      'storefront',
      'deliveryReps',
    ];
    if (CORE_PROFILE_FEATURES.includes(requiredFeature) && profile.defaultFeatures.includes(requiredFeature)) {
      return true;
    }

    return false;
  }
}

/**
 * DB-direct feature decision for surfaces with no session auth context
 * (driver/employee/freight portals, public storefront). Reads the
 * tenant row, its super-admin overrides, and the plan_features rows
 * for its plan, then applies the exact same hasFeature rule the
 * session guard applies. Unknown tenant fails closed; platform and
 * desktop-local tenants are the caller's decision (they have no plan
 * row by design), so this helper is only called for real tenants.
 */
export async function tenantHasFeature(db: Kysely<any>, tenantId: string, requiredFeature: string): Promise<boolean> {
  const tenant = await db
    .selectFrom('tenants')
    .select(['id', 'plan_id', 'extra_features', 'activity_type'])
    .where('id', '=', tenantId)
    .executeTakeFirst()
    .catch(() => undefined);
  if (!tenant) return false;

  const featureOverrides = await loadTenantFeatureOverrides(db, tenantId);

  const checker = new PlanFeatureService(db as Kysely<Database>);
  await checker.refreshCache();
  const profile = getIndustryProfile(tenant.activity_type);
  const extraFeatures = Array.isArray(tenant.extra_features)
    ? tenant.extra_features.map(String)
    : typeof tenant.extra_features === 'string'
      ? (() => {
          try {
            const parsed = JSON.parse(tenant.extra_features);
            return Array.isArray(parsed) ? parsed.map(String) : [];
          } catch {
            return [];
          }
        })()
      : [];
  return checker.hasFeature(
    tenant.plan_id ?? undefined,
    extraFeatures,
    requiredFeature,
    profile.pillar,
    profile.key,
    featureOverrides,
  );
}

/** Super-admin per-tenant overrides for one tenant; undefined when the table is absent. */
export async function loadTenantFeatureOverrides(
  db: Kysely<any>,
  tenantId: string,
): Promise<Record<string, boolean> | undefined> {
  try {
    const rows = await db
      .selectFrom('tenant_feature_overrides')
      .select(['feature_code', 'granted'])
      .where('tenant_id', '=', tenantId)
      .execute();
    const overrides: Record<string, boolean> = {};
    for (const row of rows) overrides[String(row.feature_code)] = Boolean(row.granted);
    return overrides;
  } catch {
    return undefined;
  }
}
