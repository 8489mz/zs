import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardApi } from '@/features/dashboard/api/dashboard.api';
import type { DashboardOverviewPayload } from '@/features/dashboard/api/dashboard.types';
import { useDashboardOverview } from '@/features/dashboard/hooks/useDashboardOverview';
import {
  clearDashboardOverviewCache,
  writeDashboardOverviewCache,
} from '@/lib/dashboard-overview-cache';
import { clearLocalSessionFallback, setLocalSessionFallback } from '@/lib/http';
import { clearQueryClientData, resetAuthenticatedClient } from '@/lib/query-client-session';
import { useAuthStore } from '@/stores/auth-store';
import { createTestQueryClient } from '@/test/test-query-client';
import type { AuthTenant, AuthUser } from '@/types/auth';

const tenantOne: AuthTenant = {
  id: 't1',
  accountId: 'acc-1',
  slug: 'store-one',
  businessName: 'Store One',
  status: 'active',
  isTrial: false,
  trialEndsAt: null,
  trialDaysRemaining: null,
};

const managerUser: AuthUser = {
  id: 'u-manager',
  username: 'admin',
  role: 'admin',
  permissions: ['dashboard', 'reports', 'sales'],
  displayName: 'Manager',
  branchIds: ['b-1'],
  defaultBranchId: 'b-1',
  tenantId: 't1',
};

const cashierUser: AuthUser = {
  id: 'u-cashier',
  username: 'cashier',
  role: 'cashier',
  permissions: ['dashboard', 'sales'],
  displayName: 'Cashier',
  branchIds: ['b-1'],
  defaultBranchId: 'b-1',
  tenantId: 't1',
};

function makeOverview(treasuryNet: number): DashboardOverviewPayload {
  return {
    range: { from: '2026-11-16T00:00:00.000Z', to: '2026-12-16T23:59:59.999Z' },
    summary: {
      sales: { count: 0, total: 0, netSales: 0 },
      purchases: { count: 0, total: 0, netPurchases: 0 },
      expenses: { count: 0, total: 0 },
      returns: { count: 0, total: 0, salesTotal: 0, purchasesTotal: 0 },
      treasury: { cashIn: treasuryNet, cashOut: 0, net: treasuryNet },
      commercial: {
        grossProfit: 0,
        grossMarginPercent: 0,
        netOperatingProfit: 0,
        cogs: 0,
        informationalOnlyPurchasesInPeriod: 0,
      },
      totalProducts: 0,
      totalCustomers: 0,
      totalSuppliers: 0,
      lowStockCount: 0,
      outOfStockCount: 0,
      activeOffers: 0,
    },
    stats: {
      productsCount: 0,
      customersCount: 0,
      suppliersCount: 0,
      todaySalesCount: 0,
      todaySalesAmount: 0,
      todayPurchasesCount: 0,
      todayPurchasesAmount: 0,
      inventoryCost: 0,
      inventorySaleValue: 0,
      customerDebt: 0,
      supplierDebt: 0,
      nearCreditLimit: 0,
      aboveCreditLimit: 0,
      highSupplierBalances: 0,
      activeOffers: 0,
    },
    lowStock: [],
    topToday: [],
    topCustomers: [],
    topSuppliers: [],
    trends: { sales: [], purchases: [] },
  };
}

function OverviewProbe() {
  const { data } = useDashboardOverview(true);
  return (
    <div data-testid="treasury-net">
      {data ? String(data.summary?.treasury?.net ?? 'missing') : 'empty'}
    </div>
  );
}

describe('useDashboardOverview identity isolation', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearDashboardOverviewCache();
    clearLocalSessionFallback();
    useAuthStore.getState().clearSession();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).electronRuntime;
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    useAuthStore.getState().clearSession();
  });

  it('never leaks previousData from manager to cashier when identity changes in place', async () => {
    let resolveCashier!: (payload: DashboardOverviewPayload) => void;
    const cashierPromise = new Promise<DashboardOverviewPayload>((resolve) => {
      resolveCashier = resolve;
    });

    const overviewSpy = vi
      .spyOn(dashboardApi, 'overview')
      .mockResolvedValueOnce(makeOverview(5000))
      .mockReturnValueOnce(cashierPromise);

    useAuthStore.setState({ user: managerUser, tenant: tenantOne, initialized: true, appGate: 'ready' });
    const queryClient = createTestQueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <OverviewProbe />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('treasury-net').textContent).toBe('5000');
    });

    // Simulate an in-place bootstrap session swap to cashier while the dashboard
    // stays mounted and cashier's fetch is still pending.
    act(() => {
      useAuthStore.setState({ user: cashierUser, tenant: tenantOne });
    });

    await waitFor(() => {
      expect(overviewSpy).toHaveBeenCalledTimes(2);
    });
    // Must not keep showing manager's 5000 through placeholderData(previousData).
    expect(screen.getByTestId('treasury-net').textContent).toBe('empty');

    act(() => {
      resolveCashier(makeOverview(0));
    });

    await waitFor(() => {
      expect(screen.getByTestId('treasury-net').textContent).toBe('0');
    });
  });

  it('does not rewrite sessionStorage when an in-flight overview resolves after logout', async () => {
    let resolveManager!: (payload: DashboardOverviewPayload) => void;
    const managerPromise = new Promise<DashboardOverviewPayload>((resolve) => {
      resolveManager = resolve;
    });
    vi.spyOn(dashboardApi, 'overview').mockReturnValueOnce(managerPromise);

    useAuthStore.setState({ user: managerUser, tenant: tenantOne, initialized: true, appGate: 'ready' });
    const queryClient = createTestQueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <OverviewProbe />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(dashboardApi.overview).toHaveBeenCalledTimes(1);
    });

    // User logs out while manager's overview fetch is still in flight.
    await act(async () => {
      await clearQueryClientData(queryClient);
      useAuthStore.getState().clearSession();
    });

    // Stale fetch completes after logout.
    await act(async () => {
      resolveManager(makeOverview(9999));
      await Promise.resolve();
    });

    expect(window.sessionStorage.getItem('zs_dashboard_overview_cache_v2')).toBeNull();
  });

  it('resetAuthenticatedClient clears dashboard cache without clearing the Electron session fallback', async () => {
    // The stored fallback exists only on Electron; web/PWA are cookie-only
    // and purge it. The logout trap: reset must not clear a just-written
    // Electron session id.
    (window as unknown as Record<string, unknown>).electronRuntime = { config: {} };
    const queryClient = createTestQueryClient();
    writeDashboardOverviewCache(
      { tenantId: 't1', userId: 'u-manager', role: 'admin' },
      makeOverview(777),
    );
    setLocalSessionFallback('impersonated-session-id');

    await resetAuthenticatedClient(queryClient, useAuthStore.getState().clearSession);

    expect(window.sessionStorage.getItem('zs_dashboard_overview_cache_v2')).toBeNull();
    expect(window.localStorage.getItem('zs.localSessionId')).toBe('impersonated-session-id');
  });
});
