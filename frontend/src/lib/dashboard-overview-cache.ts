// Dashboard overview placeholder cache, bound to the signed-in identity.
//
// The stored overview carries money figures, so it must never paint for a
// different user: an entry is only read back when tenant, user and role
// all match the current session. Entries written before identity binding
// (no identity field) are ignored. The cache is also cleared on every
// authenticated-client reset (login, logout, impersonation switch).
export interface DashboardOverviewCacheIdentity {
  tenantId: string;
  userId: string;
  role: string;
}

const STORAGE_KEY = 'zs_dashboard_overview_cache_v2';
const LEGACY_STORAGE_KEY = 'zs_dashboard_overview_cache_v1';
const CACHE_MAX_AGE_MS = 3 * 60 * 1000;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function dashboardOverviewCacheIdentity(
  user: { id?: string | null; role?: string | null; tenantId?: string | null } | null | undefined,
  tenant: { id?: string | null } | null | undefined,
): DashboardOverviewCacheIdentity | null {
  const userId = String(user?.id || '').trim();
  const role = String(user?.role || '').trim();
  const tenantId = String(user?.tenantId || tenant?.id || '').trim();
  if (!userId || !role || !tenantId) return null;
  return { tenantId, userId, role };
}

export function dashboardOverviewIdentityMatches(
  a: DashboardOverviewCacheIdentity | null | undefined,
  b: DashboardOverviewCacheIdentity | null | undefined,
): boolean {
  return Boolean(
    a && b && a.tenantId === b.tenantId && a.userId === b.userId && a.role === b.role,
  );
}

export function clearDashboardOverviewCache(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
    storage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function readDashboardOverviewCache<T>(
  identity: DashboardOverviewCacheIdentity | null,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): T | undefined {
  if (!identity || !storage) return undefined;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed._timestamp === 'number' &&
      now - parsed._timestamp < CACHE_MAX_AGE_MS &&
      parsed.data &&
      dashboardOverviewIdentityMatches(parsed.identity, identity)
    ) {
      return parsed.data as T;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export function writeDashboardOverviewCache<T>(
  identity: DashboardOverviewCacheIdentity | null,
  data: T,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!identity || !storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify({ _timestamp: now, identity, data }));
  } catch {
    // ignore
  }
}

export function dashboardOverviewIdentityKey(
  identity: DashboardOverviewCacheIdentity | null,
): string {
  return identity ? `${identity.tenantId}:${identity.userId}:${identity.role}` : '';
}
