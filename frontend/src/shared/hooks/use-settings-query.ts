import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { settingsApi } from '@/features/settings/api/settings.api';
import { getCachedAppSettingsSync } from '@/shared/api/settings.api';

const referenceStaleTime = 60_000;

export function useSettingsQuery(options?: { enabled?: boolean }) {
  const isExcludedRoute = typeof window !== 'undefined' && (
    window.location.pathname.startsWith('/van-sales') ||
    window.location.pathname.startsWith('/driver') ||
    window.location.pathname.startsWith('/login') ||
    window.location.pathname.startsWith('/track') ||
    window.location.pathname.startsWith('/portal')
  );
  const isExplicitlyEnabled = options?.enabled ?? true;
  return useQuery({
    queryKey: queryKeys.settings,
    queryFn: settingsApi.settings,
    placeholderData: (prev) => prev ?? getCachedAppSettingsSync(),
    staleTime: referenceStaleTime,
    enabled: isExplicitlyEnabled && !isExcludedRoute,
    retry: false,
  });
}
