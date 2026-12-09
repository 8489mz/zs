import { useAuthStore } from '@/stores/auth-store';

export const VAN_OFFLINE_MAX_ATTEMPTS = 5;

/**
 * HTTP status codes representing permanent business / validation / authorization / conflict
 * rejections that will never succeed on blind retry and must be quarantined immediately so
 * a single poison-pill invoice never enters an infinite loop or blocks the rest of the queue.
 */
export const NON_RETRYABLE_SYNC_STATUSES = new Set<number>([400, 403, 409, 422]);

export interface VanOfflineScope {
  tenantId: string;
  accountId: string;
  repId: number | null;
  scopeKey: string;
}

export interface ScopedOutboxIdentity {
  tenantId?: string;
  accountId?: string;
  repId?: number | null;
  scopeKey?: string;
  payload?: Record<string, any>;
}

export interface LegacySessionHint {
  rep?: { id?: number | string; tenantId?: string; accountId?: string } | null;
}

export interface LegacySnapshotHint {
  trip?: { id?: number | string } | null;
}

/**
 * Builds a normalized tenant+account scope key matching POS offline vault semantics
 * (`${tenantId}::${accountId}`).
 */
export function buildVanOfflineScope(params: {
  tenantId?: unknown;
  accountId?: unknown;
  repId?: unknown;
}): VanOfflineScope | null {
  const tenantId = String(params.tenantId || '').trim();
  if (!tenantId) return null;

  const rawRepId = params.repId != null && params.repId !== '' ? Number(params.repId) : null;
  const repId = rawRepId != null && Number.isFinite(rawRepId) && rawRepId > 0 ? rawRepId : null;
  const rawAccount = String(params.accountId || '').trim();
  const accountId = rawAccount || (repId != null ? `rep-${repId}` : 'default');

  return {
    tenantId,
    accountId,
    repId,
    scopeKey: `${tenantId}::${accountId}`,
  };
}

/**
 * Resolves the active Van Sales offline storage scope from:
 * 1. Explicit caller override (tests / callers holding session)
 * 2. Active Driver Portal session (`zs_driver_portal_rep`)
 * 3. Active ERP Auth Store (`useAuthStore`)
 *
 * Fail-closed: returns `null` when no tenant identity is active so unauthenticated
 * sessions can never read or write another tenant's offline data.
 */
export function resolveActiveVanOfflineScope(
  explicit?: Partial<VanOfflineScope> | null,
): VanOfflineScope | null {
  if (explicit && explicit.tenantId) {
    return buildVanOfflineScope(explicit);
  }

  if (typeof localStorage !== 'undefined') {
    try {
      const rawRep = localStorage.getItem('zs_driver_portal_rep');
      if (rawRep) {
        const rep = JSON.parse(rawRep) as { id?: number; tenantId?: string; accountId?: string };
        const scoped = buildVanOfflineScope({
          tenantId: rep?.tenantId,
          accountId: rep?.accountId,
          repId: rep?.id,
        });
        if (scoped) return scoped;
      }
    } catch {
      // Malformed localStorage entry — fall through to ERP auth store or fail closed.
    }
  }

  try {
    const auth = useAuthStore.getState();
    const scoped = buildVanOfflineScope({
      tenantId: auth.tenant?.id || auth.user?.tenantId,
      accountId: auth.tenant?.accountId || auth.user?.accountId,
      repId: null,
    });
    if (scoped) return scoped;
  } catch {
    // Store unavailable
  }

  return null;
}

export function belongsToVanOfflineScope(
  item: ScopedOutboxIdentity,
  scope: VanOfflineScope,
): boolean {
  if (!item.tenantId || item.tenantId !== scope.tenantId) return false;
  if (item.scopeKey && scope.scopeKey) {
    return item.scopeKey === scope.scopeKey;
  }
  if (item.accountId && scope.accountId) {
    return item.accountId === scope.accountId;
  }
  if (item.repId != null && scope.repId != null) {
    return Number(item.repId) === Number(scope.repId);
  }
  return true;
}

export function isUnscopedLegacyItem(item: ScopedOutboxIdentity): boolean {
  return !item.tenantId && !item.scopeKey;
}

/**
 * Verifies whether a pre-upgrade unscoped outbox record can be safely claimed by
 * the currently logged-in scope without losing pending driver work OR leaking
 * another tenant's records.
 */
export function canClaimLegacyUnscopedItem(
  item: ScopedOutboxIdentity,
  scope: VanOfflineScope,
  legacySession: LegacySessionHint | null,
  legacySnapshot: LegacySnapshotHint | null,
): boolean {
  const payload = item.payload || {};

  // Case 1: payload itself carries an explicit tenantId
  if (payload.tenantId) {
    if (String(payload.tenantId).trim() !== scope.tenantId) return false;
    if (payload.repId != null && scope.repId != null && Number(payload.repId) !== scope.repId) {
      return false;
    }
    return true;
  }

  // Case 2: verify against the legacy offline_session stored prior to upgrade
  const legacyTenantId = String(legacySession?.rep?.tenantId || '').trim();
  if (!legacyTenantId || legacyTenantId !== scope.tenantId) {
    return false;
  }

  const legacyRepId = legacySession?.rep?.id != null ? Number(legacySession.rep.id) : null;
  if (scope.repId != null && legacyRepId != null && legacyRepId !== scope.repId) {
    return false;
  }

  // Cross-check tripId or repId if present on payload so stale foreign-trip rows are never claimed blindly
  if (payload.repId != null && legacyRepId != null) {
    return Number(payload.repId) === legacyRepId;
  }
  if (payload.tripId != null && legacySnapshot?.trip?.id != null) {
    return Number(payload.tripId) === Number(legacySnapshot.trip.id);
  }

  // Legacy session matches tenant & rep and no conflicting trip/rep identifier exists
  return true;
}

export function extractHttpErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown; statusCode?: unknown };
  };
  const raw =
    candidate.status ??
    candidate.statusCode ??
    candidate.response?.status ??
    candidate.response?.statusCode;
  const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{3}$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

export function isTerminalSyncStatus(status?: number): boolean {
  return typeof status === 'number' && NON_RETRYABLE_SYNC_STATUSES.has(status);
}

export function scopedMetaKey(baseKey: string, scope: VanOfflineScope): string {
  return `${baseKey}::${scope.scopeKey}`;
}
