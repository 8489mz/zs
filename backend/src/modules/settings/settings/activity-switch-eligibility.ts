import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { isPlatformTenantId } from '../../../core/auth/utils/tenant-boundary';
import { isDesktopRuntimeMode } from '../../../config/app-mode';
import type { IndustryProfile } from '../../../core/tenant/industry-profiles';
import { FEATURE_TO_MODULE_MAP, IDENTITY_PROFILE_FEATURES } from '../../../core/tenant/feature-module-map';
import { getFallbackPlanFeatures } from '../../../core/tenant/plan-tier.util';
import { parseTenantExtraFeaturesList } from '../settings-module-entitlement.engine';

/**
 * Who may switch a tenant's recorded activity, and when.
 *
 * The activity is the tenant's business identity: every screen,
 * module default and feature wall reads it. Letting an established
 * shop flip it from its own settings would silently re-skin a live
 * business (and hand it another vertical's modules), so the switch
 * is open only in the initial-setup window — settings permission
 * AND zero products AND zero sales AND zero posted journal entries,
 * all read server-side; the onboarding flag alone is never the
 * lock. After real data exists on the cloud, only the platform
 * (super_admin in the platform tenant, or an impersonation session)
 * may switch. On a desktop copy the tenant's own super_admin keeps
 * the switch: it is his machine and his books.
 */

export const ACTIVITY_SWITCH_LOCKED_MESSAGE =
  'يتعذر تغيير نشاط المنشأة بعد تسجيل بيانات فعلية (أصناف أو مبيعات أو قيود محاسبية مرحّلة). ' +
  'في حال تسجيل النشاط بشكل غير صحيح، يرجى التواصل مع إدارة المنصة لتعديله دون التأثير على بياناتك الحالية.';

export interface ActivitySwitchEligibility {
  allowed: boolean;
  reason: string | null;
  isPlatformActor: boolean;
  isDesktopSuperAdmin: boolean;
  hasEstablishedData: boolean;
}

export function hasSettingsPermission(actor: AuthContext): boolean {
  return (
    actor.role === 'super_admin' ||
    Boolean(actor.permissions?.includes('canManageSettings')) ||
    Boolean(actor.permissions?.includes('settings'))
  );
}

/** Platform actor: impersonation session, or super_admin of the platform tenant itself. */
export function isPlatformActor(actor: AuthContext, scopeTenantId: string): boolean {
  if (actor.impersonatedBy) return true;
  return actor.role === 'super_admin' && isPlatformTenantId(scopeTenantId);
}

/** Desktop copy: the tenant's own super_admin on a local runtime. */
export function isDesktopTenantSuperAdmin(actor: AuthContext): boolean {
  return actor.role === 'super_admin' && isDesktopRuntimeMode(process.env.APP_MODE);
}

async function existsRow(db: any, table: string, tenantId: string, postedOnly = false): Promise<boolean> {
  try {
    let query = db.selectFrom(table).select('id').where('tenant_id', '=', tenantId);
    if (postedOnly) query = query.where('status', '=', 'posted');
    const row = await query.limit(1).executeTakeFirst();
    return Boolean(row);
  } catch {
    // A missing table can only mean a partially-migrated or minimal
    // fixture database; production always carries all three. Treat
    // absent as empty rather than locking every switch forever.
    return false;
  }
}

export async function tenantHasEstablishedData(db: any, tenantId: string): Promise<boolean> {
  if (await existsRow(db, 'products', tenantId)) return true;
  if (await existsRow(db, 'sales', tenantId)) return true;
  if (await existsRow(db, 'journal_entries', tenantId, true)) return true;
  return false;
}

export async function evaluateActivitySwitch(
  db: any,
  actor: AuthContext,
  scopeTenantId: string,
): Promise<ActivitySwitchEligibility> {
  const platform = isPlatformActor(actor, scopeTenantId);
  const desktop = isDesktopTenantSuperAdmin(actor);
  if (!hasSettingsPermission(actor)) {
    return {
      allowed: false,
      reason: 'تغيير نشاط المنشأة يحتاج صلاحية إدارة الإعدادات.',
      isPlatformActor: platform,
      isDesktopSuperAdmin: desktop,
      hasEstablishedData: false,
    };
  }
  if (platform || desktop) {
    return {
      allowed: true,
      reason: null,
      isPlatformActor: platform,
      isDesktopSuperAdmin: desktop,
      hasEstablishedData: false,
    };
  }
  const established = await tenantHasEstablishedData(db, scopeTenantId);
  return {
    allowed: !established,
    reason: established ? ACTIVITY_SWITCH_LOCKED_MESSAGE : null,
    isPlatformActor: platform,
    isDesktopSuperAdmin: desktop,
    hasEstablishedData: established,
  };
}

/**
 * After any switch, the module patch is intersected with what the
 * tenant actually owns: plan features (rows, else the tier
 * fallback the plan sync uses), extra features, super-admin
 * overrides, and the new profile's sector-identity defaults. A
 * switch therefore never grants a paid module beyond the plan.
 * Desktop copies carry no plan and keep the full patch.
 */
export async function intersectModulePatchWithPlan(
  db: any,
  tenant: { id: string; plan_id?: string | null; extra_features?: unknown },
  profile: IndustryProfile,
  patch: Record<string, boolean>,
  options: { desktop: boolean },
): Promise<Record<string, boolean>> {
  if (options.desktop) return patch;

  const extra = parseTenantExtraFeaturesList(tenant.extra_features);
  const excluded = new Set(extra.filter((f) => f.startsWith('-')).map((f) => f.slice(1)));
  const added = extra.filter((f) => !f.startsWith('-') && !f.startsWith('+'));
  const explicitPlus = extra.filter((f) => f.startsWith('+')).map((f) => f.slice(1));

  let planFeatures: string[] = [];
  if (tenant.plan_id) {
    try {
      const rows = await db
        .selectFrom('plan_features')
        .select('feature_code')
        .where('plan_id', '=', tenant.plan_id)
        .execute();
      planFeatures = rows.map((row: any) => String(row.feature_code));
    } catch {
      planFeatures = [];
    }
    if (planFeatures.length === 0) {
      planFeatures = getFallbackPlanFeatures(tenant.plan_id, { includeBand5MarkersOnUltimate: true });
    }
  }

  const identity = (IDENTITY_PROFILE_FEATURES as readonly string[]).filter((feature) =>
    profile.defaultFeatures.includes(feature),
  );
  const effective = new Set<string>([
    ...identity.filter((f) => !excluded.has(f)),
    ...planFeatures.filter((f) => !excluded.has(f)),
    ...added,
    ...explicitPlus,
  ]);

  try {
    const overrides = await db
      .selectFrom('tenant_feature_overrides')
      .select(['feature_code', 'granted'])
      .where('tenant_id', '=', tenant.id)
      .execute();
    for (const row of overrides) {
      if (row.granted) effective.add(String(row.feature_code));
      else effective.delete(String(row.feature_code));
    }
  } catch {
    // No overrides table yet: plan + identity decide.
  }

  const grantedModuleKeys = new Set<string>();
  for (const feature of effective) {
    for (const moduleKey of FEATURE_TO_MODULE_MAP[feature] || []) grantedModuleKeys.add(moduleKey);
  }
  const mappedModuleKeys = new Set(Object.values(FEATURE_TO_MODULE_MAP).flat());

  const intersected: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== true) {
      intersected[key] = value;
    } else if (!mappedModuleKeys.has(key) || grantedModuleKeys.has(key)) {
      intersected[key] = true;
    } else {
      intersected[key] = false;
    }
  }
  return intersected;
}
