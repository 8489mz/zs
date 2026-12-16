import { describe, expect, it } from 'vitest';
import {
  clearDashboardOverviewCache,
  dashboardOverviewCacheIdentity,
  dashboardOverviewIdentityKey,
  dashboardOverviewIdentityMatches,
  readDashboardOverviewCache,
  writeDashboardOverviewCache,
} from './dashboard-overview-cache';
import { clearQueryClientData } from './query-client-session';

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

const manager = { tenantId: 't1', userId: 'u-manager', role: 'admin' };
const cashier = { tenantId: 't1', userId: 'u-cashier', role: 'cashier' };

describe('dashboard overview cache identity binding', () => {
  it('reads back only for the same tenant, user and role', () => {
    const storage = fakeStorage();
    writeDashboardOverviewCache(manager, { summary: { treasury: { net: 500 } } }, storage, 1_000);
    expect(readDashboardOverviewCache(manager, storage, 2_000)).toEqual({
      summary: { treasury: { net: 500 } },
    });
    // Manager figures must never paint for the cashier who logs in next.
    expect(readDashboardOverviewCache(cashier, storage, 2_000)).toBeUndefined();
    expect(
      readDashboardOverviewCache({ ...manager, tenantId: 't2' }, storage, 2_000),
    ).toBeUndefined();
    expect(
      readDashboardOverviewCache({ ...manager, role: 'cashier' }, storage, 2_000),
    ).toBeUndefined();
    expect(readDashboardOverviewCache(null, storage, 2_000)).toBeUndefined();
  });

  it('ignores expired and legacy unbound entries, and clear removes both keys', () => {
    const storage = fakeStorage();
    writeDashboardOverviewCache(manager, { ok: true }, storage, 1_000);
    expect(readDashboardOverviewCache(manager, storage, 1_000 + 3 * 60 * 1000)).toBeUndefined();

    // Legacy v1 entry without v2 must be ignored even within the 3-minute window.
    const legacyOnlyStorage = fakeStorage();
    legacyOnlyStorage.setItem(
      'zs_dashboard_overview_cache_v1',
      JSON.stringify({ _timestamp: 1_000, data: { ok: true } }),
    );
    expect(readDashboardOverviewCache(manager, legacyOnlyStorage, 2_000)).toBeUndefined();

    // Clearing removes both v2 and legacy v1 keys.
    storage.setItem(
      'zs_dashboard_overview_cache_v1',
      JSON.stringify({ _timestamp: 1_000, data: { ok: true } }),
    );
    clearDashboardOverviewCache(storage);
    expect(storage.map.size).toBe(0);
  });

  it('builds identity from user and tenant, null when incomplete', () => {
    expect(
      dashboardOverviewCacheIdentity({ id: 'u1', role: 'admin', tenantId: 't1' }, null),
    ).toEqual({ tenantId: 't1', userId: 'u1', role: 'admin' });
    expect(dashboardOverviewCacheIdentity({ id: 'u1', role: 'cashier' }, { id: 't9' })).toEqual({
      tenantId: 't9',
      userId: 'u1',
      role: 'cashier',
    });
    expect(dashboardOverviewCacheIdentity(null, { id: 't9' })).toBeNull();
    expect(dashboardOverviewCacheIdentity({ id: 'u1', role: 'admin' }, null)).toBeNull();
  });

  it('identity key and matcher separate users for the query key and in-flight guard', () => {
    expect(dashboardOverviewIdentityKey(manager)).toBe('t1:u-manager:admin');
    expect(dashboardOverviewIdentityKey(cashier)).not.toBe(dashboardOverviewIdentityKey(manager));
    expect(dashboardOverviewIdentityKey(null)).toBe('');
    expect(dashboardOverviewIdentityMatches(manager, { ...manager })).toBe(true);
    expect(dashboardOverviewIdentityMatches(manager, cashier)).toBe(false);
    expect(dashboardOverviewIdentityMatches(manager, null)).toBe(false);
  });

  it('clearQueryClientData drops the stored overview on auth switch', async () => {
    writeDashboardOverviewCache(manager, { summary: { treasury: { net: 500 } } });
    expect(readDashboardOverviewCache(manager)).toBeDefined();

    const fakeClient = {
      cancelQueries: async () => undefined,
      clear: () => undefined,
    };
    await clearQueryClientData(fakeClient as never);

    expect(readDashboardOverviewCache(manager)).toBeUndefined();
    expect(window.sessionStorage.getItem('zs_dashboard_overview_cache_v2')).toBeNull();
  });
});
