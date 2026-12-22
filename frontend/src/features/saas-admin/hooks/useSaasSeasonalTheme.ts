import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { saasAdminApi } from '@/features/saas-admin/api/saas-admin.api';
import {
  saveCachedRemoteSeasonalConfig,
  type RemoteSeasonalThemeValue,
  type SeasonalThemeRemoteConfig,
} from '@/lib/seasonal-theme';

export interface SaveSeasonalThemePayload {
  activeTheme: RemoteSeasonalThemeValue;
  startsAt?: string;
  endsAt?: string;
  customGreetingAr?: string;
  customGreetingEn?: string;
}

const QUERY_KEY = ['saas-admin', 'seasonal-theme'] as const;

export function useSaasSeasonalTheme() {
  const queryClient = useQueryClient();

  const configQuery = useQuery<SeasonalThemeRemoteConfig>({
    queryKey: QUERY_KEY,
    queryFn: () => saasAdminApi.getSeasonalTheme(),
  });

  const saveMutation = useMutation({
    mutationFn: (payload: SaveSeasonalThemePayload) =>
      saasAdminApi.updateSeasonalTheme(payload),
    onSuccess: (saved) => {
      queryClient.setQueryData(QUERY_KEY, saved);
      saveCachedRemoteSeasonalConfig(saved);
    },
  });

  return {
    config: configQuery.data ?? null,
    isLoading: configQuery.isLoading,
    isError: configQuery.isError,
    isSaving: saveMutation.isPending,
    saveConfig: saveMutation.mutateAsync,
  };
}
