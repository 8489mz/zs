import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { dayRangeLast30 } from '@/lib/format';
import {
  clearDashboardOverviewCache,
  dashboardOverviewCacheIdentity,
  readDashboardOverviewCache,
  writeDashboardOverviewCache,
} from '@/lib/dashboard-overview-cache';
import { useAuthStore } from '@/stores/auth-store';
import { dashboardApi } from '@/features/dashboard/api/dashboard.api';
import type { DashboardOverviewPayload } from '@/features/dashboard/api/dashboard.types';

export function clearDashboardCache(): void {
  clearDashboardOverviewCache();
}

export function useDashboardOverview(enabled = true) {
  const user = useAuthStore((state) => state.user);
  const tenant = useAuthStore((state) => state.tenant);
  const identity = dashboardOverviewCacheIdentity(user, tenant);
  const range = useMemo(() => {
    const reference = new Date();
    reference.setHours(23, 59, 59, 999);
    return dayRangeLast30(reference);
  }, []);

  return useQuery({
    queryKey: queryKeys.dashboardOverview(range.from, range.to),
    queryFn: async () => {
      const data = await dashboardApi.overview(range.from, range.to);
      writeDashboardOverviewCache(identity, data);
      return data;
    },
    enabled,
    // Instant zero-delay initial paint from cache, while automatically
    // validating fresh data in background. The cache is bound to the
    // signed-in tenant+user+role, so another user's figures never paint.
    placeholderData: (previousData) =>
      previousData ?? readDashboardOverviewCache<DashboardOverviewPayload>(identity),
    staleTime: 30_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  });
}
