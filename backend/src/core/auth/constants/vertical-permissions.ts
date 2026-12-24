import { normalizeIndustryProfileKey } from '../../tenant/industry-profiles';

/**
 * The dedicated-vertical permission keys. They are deliberately NOT
 * part of SUPER_ADMIN_PERMISSIONS: a retail owner must not hold
 * maritime/contracting keys, and a maritime/contracting owner must
 * hold his own vertical's keys or every suite screen 403s. They are
 * granted by activity: at provisioning, on an activity switch, on a
 * SaaS-admin plan mutation, and by the one-time backfill migration
 * for tenants that already run the vertical. Grants are union-only:
 * switching away never removes a key (the tenant may switch back,
 * and removing a permission a manager deliberately assigned is not
 * this mechanism's call).
 */
export const CONTRACTING_PERMISSIONS = [
  'contractingProjects',
  'contractingBoq',
  'contractingInvoices',
  'contractingSubcontractors',
  'contractingDailyLogs',
  'contractingChangeOrders',
] as const;

export const MARITIME_PERMISSIONS = [
  'maritimeJobs',
  'maritimePolicies',
  'maritimeRfqs',
  'maritimeQuotations',
  'maritimeContainers',
  'maritimeInquiries',
] as const;

export function verticalPermissionsForActivity(activityType?: string | null): string[] {
  const key = normalizeIndustryProfileKey(activityType);
  if (key === 'contracting') return [...CONTRACTING_PERMISSIONS];
  if (key === 'maritime_freight') return [...MARITIME_PERMISSIONS];
  return [];
}

function parsePermissionsJson(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((entry) => String(entry)).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((entry) => String(entry)).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Union-grant the activity's vertical keys to the tenant's admin
 * users (role admin / super_admin). Idempotent: a user who already
 * holds every key is not rewritten. Returns how many users changed,
 * so callers know whether an auth-cache invalidation is owed.
 * A missing permissions_json column (minimal spec fixtures) means
 * there is nothing to grant into; production always has the column.
 */
export async function grantVerticalPermissionsToTenantAdmins(
  db: any,
  tenantId: string,
  activityType?: string | null,
): Promise<number> {
  const keys = verticalPermissionsForActivity(activityType);
  if (!keys.length || !tenantId) return 0;
  let admins: Array<{ id: unknown; permissions_json: unknown }>;
  try {
    admins = await db
      .selectFrom('users')
      .select(['id', 'permissions_json'])
      .where('tenant_id', '=', tenantId)
      .where('role', 'in', ['admin', 'super_admin'])
      .execute();
  } catch {
    return 0;
  }
  let changed = 0;
  for (const admin of admins) {
    const current = parsePermissionsJson(admin.permissions_json);
    const merged = [...new Set([...current, ...keys])];
    if (merged.length === current.length) continue;
    await db
      .updateTable('users')
      .set({ permissions_json: JSON.stringify(merged) })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', admin.id)
      .execute();
    changed += 1;
  }
  return changed;
}
