import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Request-scoped tenant context (Core Pack 3 Axis 5).
 *
 * Revived: SessionAuthGuard enters the authenticated tenant scope for the
 * whole request, and TenantGuardKyselyPlugin reads it to assert that
 * queries against tenant tables carry a tenant_id predicate.
 *
 * Cross-tenant work (platform tenant `zs`, cron/schedulers, login/session
 * resolution before a tenant is known) must opt out EXPLICITLY through
 * runWithoutTenantScope(reason, fn) — the reason is mandatory so every
 * bypass is greppable and auditable. There is no implicit bypass.
 */
export type TenantScope = {
  tenantId: string;
  accountId: string;
  /** Set only by runWithoutTenantScope / platform-tenant entry. */
  bypassReason?: string;
};

const storage = new AsyncLocalStorage<TenantScope>();

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function runWithTenantScope<T>(scope: Partial<TenantScope>, callback: () => T): T {
  const tenantId = clean(scope.tenantId);
  const accountId = clean(scope.accountId) || tenantId;
  return storage.run({ tenantId, accountId }, callback);
}

export function enterTenantScope(scope: Partial<TenantScope>): void {
  const tenantId = clean(scope.tenantId);
  const accountId = clean(scope.accountId) || tenantId;
  storage.enterWith({ tenantId, accountId });
}

/**
 * Explicit, reasoned opt-out of tenant-scope assertion for work that is
 * legitimately cross-tenant or pre-tenant: platform (`zs`) administration,
 * cron/scheduler sweeps, and login/session resolution. The callback runs
 * with a bypass scope; nested runWithTenantScope calls still win inside
 * their own callback.
 */
export function runWithoutTenantScope<T>(reason: string, callback: () => T): T {
  const cleanReason = clean(reason);
  if (!cleanReason) {
    throw new Error('runWithoutTenantScope requires an explicit reason');
  }
  return storage.run({ tenantId: '', accountId: '', bypassReason: cleanReason }, callback);
}

/** Enter a bypass scope for the rest of the current async context (guard use). */
export function enterWithoutTenantScope(reason: string): void {
  const cleanReason = clean(reason);
  if (!cleanReason) {
    throw new Error('enterWithoutTenantScope requires an explicit reason');
  }
  storage.enterWith({ tenantId: '', accountId: '', bypassReason: cleanReason });
}

export function getTenantScope(): TenantScope | undefined {
  const scope = storage.getStore();
  if (!scope?.tenantId) return undefined;
  return scope;
}

/** Raw store including bypass scopes (plugin use). */
export function getTenantScopeState(): TenantScope | undefined {
  return storage.getStore();
}

export function isTenantScopeBypassed(): boolean {
  return Boolean(storage.getStore()?.bypassReason);
}
