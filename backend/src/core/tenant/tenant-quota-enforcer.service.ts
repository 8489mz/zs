import { Injectable } from '@nestjs/common';
import { sql, type Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { AppError } from '../../common/errors/app-error';
import { isPlatformTenantId } from '../auth/utils/tenant-boundary';
import { loadTenantFeatureOverrides } from '../auth/services/plan-feature.service';
import { getIndustryProfile } from './industry-profiles';
import { resolvePlanRank } from './plan-tier.util';

type Trx = Kysely<Database>;

interface LockedTenant {
  id: string;
  plan_id: string | null;
  extra_features: unknown;
  status: string | null;
  activity_type: string | null;
}

/**
 * INV-CORE4-TENANT-QUOTA-CONCURRENCY: plan quotas (users, branches,
 * stock locations) are enforced inside the caller's transaction under
 * a `SELECT ... FOR UPDATE` lock on the tenant row. Two concurrent
 * creates therefore serialize on the tenant row: the second recounts
 * after the first commits and is refused at the limit, instead of
 * both reading "one slot left" outside a transaction and both
 * inserting. Reactivation counts too — an inactive user/branch/
 * location coming back consumes a slot exactly like a new one, and
 * the callers route reactivation through the same assertions.
 *
 * Feature resolution for the branch/location rules honors
 * tenant_feature_overrides first (a super-admin grant of
 * 'multi_branch'/'inventory' lifts the cap, a hide imposes it), then
 * extra_features +/- , plan_features, and the activity profile
 * defaults — the same precedence PlanFeatureService applies.
 *
 * A missing tenant row (legacy desktop-local data) and the platform
 * tenant are exempt, mirroring login: there is no SaaS plan to quota.
 */
@Injectable()
export class TenantQuotaEnforcerService {
  private async lockTenant(trx: Trx, tenantId: string): Promise<LockedTenant | null> {
    if (!tenantId || isPlatformTenantId(tenantId)) return null;
    const result = await sql<LockedTenant>`
      SELECT id, plan_id, extra_features, status, activity_type
      FROM tenants WHERE id = ${tenantId} FOR UPDATE
    `.execute(trx);
    return result.rows[0] ?? null;
  }

  private async resolveSaasPlanLimits(
    trx: Trx,
    tenant: LockedTenant,
  ): Promise<{
    maxUsers: number | null | undefined;
    maxBranches: number | null | undefined;
    hasSubscription: boolean;
  }> {
    let subscription: { max_users: number | null; max_branches: number | null } | undefined;
    try {
      subscription = await trx
        .selectFrom('tenant_subscriptions as s')
        .leftJoin('saas_plans as p', 'p.id', 's.plan_id')
        .select(['p.max_users', 'p.max_branches'])
        .where('s.tenant_id', '=', tenant.id)
        .where('s.status', 'in', ['active', 'past_due'])
        .orderBy('s.created_at', 'desc')
        .executeTakeFirst();
    } catch {
      subscription = undefined;
    }

    let planRow: { max_users: number | null; max_branches: number | null } | undefined;
    if (tenant.plan_id) {
      const cleanPlan = tenant.plan_id.trim();
      const codeUpper = cleanPlan.replace(/^plan_/, '').toUpperCase();
      try {
        planRow = await trx
          .selectFrom('saas_plans')
          .select(['max_users', 'max_branches'])
          .where((eb) =>
            eb.or([
              eb('feature_plan_id', '=', cleanPlan),
              eb('code', '=', codeUpper),
              eb(sql<string>`LOWER(code)`, '=', cleanPlan.toLowerCase()),
            ]),
          )
          .where('is_active', '=', true)
          .executeTakeFirst();
      } catch {
        planRow = undefined;
      }
    }

    return {
      // The tenant's current plan wins over a stale subscription row,
      // matching UsersPlanLimitService's auto-heal direction.
      maxUsers: planRow ? planRow.max_users : subscription?.max_users,
      maxBranches: planRow ? planRow.max_branches : subscription?.max_branches,
      hasSubscription: Boolean(subscription),
    };
  }

  private async tenantFeatureSet(trx: Trx, tenant: LockedTenant): Promise<Set<string>> {
    const features = new Set<string>(getIndustryProfile(tenant.activity_type).defaultFeatures);
    if (tenant.plan_id) {
      try {
        const rows = await trx
          .selectFrom('plan_features')
          .select(['feature_code'])
          .where('plan_id', '=', tenant.plan_id)
          .execute();
        for (const row of rows) features.add(String(row.feature_code));
      } catch {
        // plan_features absent on a pre-migration database: profile
        // defaults + overrides still decide, never a crash.
      }
    }
    const extras = Array.isArray(tenant.extra_features)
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
    for (const extra of extras) {
      if (extra.startsWith('-')) features.delete(extra.slice(1));
      else features.add(extra);
    }
    // Overrides with their reason: a Core Pack 4 grandfather grant of
    // 'inventory' preserves the inventory screens, it must not lift
    // the location/branch quota caps the tenant already had. A
    // deliberate super-admin grant (any other reason) does lift them.
    try {
      const rows = await trx
        .selectFrom('tenant_feature_overrides' as never)
        .select(['feature_code', 'granted', 'reason'] as never)
        .where('tenant_id' as never, '=', tenant.id as never)
        .execute();
      for (const row of rows as Array<{ feature_code: string; granted: boolean; reason: string | null }>) {
        const code = String(row.feature_code);
        const isGrandfather = String(row.reason || '').startsWith('core-pack-4-axis3 grandfather');
        if (row.granted) {
          if (!(isGrandfather && (code === 'inventory' || code === 'multi_branch' || code === 'branches'))) {
            features.add(code);
          }
        } else {
          features.delete(code);
        }
      }
    } catch {
      const overrides = await loadTenantFeatureOverrides(trx as never, tenant.id);
      if (overrides) {
        for (const [code, granted] of Object.entries(overrides)) {
          if (granted) features.add(code);
          else features.delete(code);
        }
      }
    }
    return features;
  }

  private resolveMaxUsers(tenant: LockedTenant, limits: { maxUsers: number | null | undefined }): number | null {
    const planId = String(tenant.plan_id || '').toLowerCase();
    if (planId.includes('omnichannel') || planId.includes('ultimate') || planId.includes('enterprise')) {
      return null;
    }
    if (limits.maxUsers === null) return null;
    if (typeof limits.maxUsers === 'number' && limits.maxUsers > 0) return limits.maxUsers;
    const rank = resolvePlanRank(tenant.plan_id);
    if (rank === 2) return 6;
    if (rank === 3) return 25;
    if (rank === 4) return null;
    return tenant.status === 'trial' ? 5 : 3;
  }

  /** Throws PLAN_USER_LIMIT_REACHED when one more active user exceeds the plan. */
  async assertCanAddUser(trx: Trx, tenantId: string): Promise<void> {
    const tenant = await this.lockTenant(trx, tenantId);
    if (!tenant) return;
    const limits = await this.resolveSaasPlanLimits(trx, tenant);
    const maxUsers = this.resolveMaxUsers(tenant, limits);
    if (maxUsers === null) return;
    const row = await trx
      .selectFrom('users')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .executeTakeFirstOrThrow();
    if (Number(row.count || 0) >= maxUsers) {
      throw new AppError(
        `وصلت للحد الأقصى لعدد المستخدمين في باقتك (${maxUsers} مستخدمين). يرجى ترقية الباقة لإضافة مستخدمين جدد.`,
        'PLAN_USER_LIMIT_REACHED',
        403,
      );
    }
  }

  /** Throws PLAN_LIMIT_REACHED when one more active branch exceeds the plan. */
  async assertCanAddBranch(trx: Trx, tenantId: string): Promise<void> {
    const tenant = await this.lockTenant(trx, tenantId);
    if (!tenant) return;
    const limits = await this.resolveSaasPlanLimits(trx, tenant);
    let maxBranches: number;
    if (limits.maxBranches === null) {
      maxBranches = 999;
    } else if (typeof limits.maxBranches === 'number') {
      maxBranches = limits.maxBranches;
    } else {
      const features = await this.tenantFeatureSet(trx, tenant);
      const hasMultiBranch = features.has('multi_branch') || features.has('branches') || features.has('inventory');
      maxBranches = hasMultiBranch
        ? resolvePlanRank(tenant.plan_id) === 2
          ? 3
          : 999
        : tenant.status === 'trial'
          ? 2
          : 1;
    }
    const row = await trx
      .selectFrom('branches')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .executeTakeFirstOrThrow();
    if (Number(row.count || 0) >= maxBranches) {
      throw new AppError(
        `وصلت للحد الأقصى المسموح به في باقتك (${maxBranches} فرع). يرجى ترقية الباقة لإضافة فروع جديدة.`,
        'PLAN_LIMIT_REACHED',
        403,
      );
    }
  }

  /** Throws PLAN_LIMIT_REACHED when a second location needs the inventory feature. */
  async assertCanAddLocation(trx: Trx, tenantId: string): Promise<void> {
    const tenant = await this.lockTenant(trx, tenantId);
    if (!tenant) return;
    const features = await this.tenantFeatureSet(trx, tenant);
    if (features.has('inventory')) return;
    const row = await trx
      .selectFrom('stock_locations')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .executeTakeFirstOrThrow();
    if (Number(row.count || 0) >= 1) {
      throw new AppError(
        'وصلت للحد الأقصى المسموح به في باقتك (مخزن واحد). يرجى ترقية الباقة لتفعيل موديول المخزون لإضافة مخازن إضافية.',
        'PLAN_LIMIT_REACHED',
        403,
      );
    }
  }
}
