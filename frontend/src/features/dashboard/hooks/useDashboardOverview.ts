import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { dayRangeLast30 } from '@/lib/format';
import {
  clearDashboardOverviewCache,
  dashboardOverviewCacheIdentity,
  dashboardOverviewIdentityKey,
  dashboardOverviewIdentityMatches,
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
  const identityKey = dashboardOverviewIdentityKey(identity);
  const range = useMemo(() => {
    const reference = new Date();
    reference.setHours(23, 59, 59, 999);
    return dayRangeLast30(reference);
  }, []);

  return useQuery({
    // Identity in the key: a bootstrap session swap must never paint the
    // previous user's overview from the React Query cache.
    queryKey: queryKeys.dashboardOverview(range.from, range.to, identityKey),
    queryFn: async () => {
      const data = await dashboardApi.overview(range.from, range.to);
      // In-flight race: if the session changed while this request was in
      // the air (logout/login), do not rewrite the placeholder cache with
      // the previous user's figures after it was cleared.
      const current = useAuthStore.getState();
      const currentIdentity = dashboardOverviewCacheIdentity(current.user, current.tenant);
      if (dashboardOverviewIdentityMatches(identity, currentIdentity)) {
        writeDashboardOverviewCache(identity, data);
      }
      return data;
    },
    enabled,
    // Instant zero-delay initial paint from cache, while automatically
    // validating fresh data in background. Never carry previousData across
    // a different signed-in identity (e.g. bootstrap session swap).
    placeholderData: (previousData, previousQuery) =>
      (Boolean(identityKey) && previousQuery?.queryKey?.[1] === identityKey
        ? previousData
        : undefined) ?? readDashboardOverviewCache<DashboardOverviewPayload>(identity),
    staleTime: 30_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  });
}
