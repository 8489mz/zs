import { useCallback, useEffect, useState } from 'react';
import {
  applyElectronSnapshotToLocal,
  fetchAndSyncRemoteSeasonalTheme,
  getCurrentSeasonalThemeState,
  SEASONAL_THEME_EVENT,
  SEASONAL_THEME_PREVIEW_KEY,
  SEASONAL_THEME_REMOTE_CACHE_KEY,
  SEASONAL_THEME_USE_ORIGINAL_KEY,
  setAdminPreviewTheme,
  setUseOriginalThemePref,
  type ElectronSeasonalThemeBridge,
  type ResolvedSeasonalThemeState,
  type SeasonalThemeId,
} from '@/lib/seasonal-theme';

const WATCHED_STORAGE_KEYS = new Set([
  SEASONAL_THEME_USE_ORIGINAL_KEY,
  SEASONAL_THEME_PREVIEW_KEY,
  SEASONAL_THEME_REMOTE_CACHE_KEY,
]);

export function useSeasonalTheme() {
  const [state, setState] = useState<ResolvedSeasonalThemeState>(() =>
    getCurrentSeasonalThemeState(),
  );

  useEffect(() => {
    const refreshFromLocal = () => {
      setState(getCurrentSeasonalThemeState());
    };

    const handleCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<ResolvedSeasonalThemeState>).detail;
      if (detail && typeof detail === 'object' && 'effectiveTheme' in detail) {
        setState(detail);
      } else {
        refreshFromLocal();
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || WATCHED_STORAGE_KEYS.has(event.key)) {
        refreshFromLocal();
      }
    };

    window.addEventListener(SEASONAL_THEME_EVENT, handleCustomEvent);
    window.addEventListener('storage', handleStorage);

    const bridge = (
      window as unknown as { electronSeasonalTheme?: ElectronSeasonalThemeBridge }
    ).electronSeasonalTheme;
    const unsubscribeElectron =
      bridge && typeof bridge.onStateUpdated === 'function'
        ? bridge.onStateUpdated((snapshot) => {
            setState(applyElectronSnapshotToLocal(snapshot));
          })
        : undefined;

    return () => {
      window.removeEventListener(SEASONAL_THEME_EVENT, handleCustomEvent);
      window.removeEventListener('storage', handleStorage);
      if (typeof unsubscribeElectron === 'function') {
        unsubscribeElectron();
      }
    };
  }, []);

  const setUseOriginal = useCallback((useOriginal: boolean) => {
    const next = setUseOriginalThemePref(useOriginal);
    setState(next);
    return next;
  }, []);

  const toggleUseOriginal = useCallback(() => {
    const current = getCurrentSeasonalThemeState();
    const next = setUseOriginalThemePref(!current.useOriginalTheme);
    setState(next);
    return next;
  }, []);

  const setPreviewTheme = useCallback((theme: SeasonalThemeId | null) => {
    const next = setAdminPreviewTheme(theme);
    setState(next);
    return next;
  }, []);

  const refreshRemote = useCallback(async () => {
    const next = await fetchAndSyncRemoteSeasonalTheme();
    setState(next);
    return next;
  }, []);

  return {
    state,
    setUseOriginal,
    toggleUseOriginal,
    setPreviewTheme,
    refreshRemote,
  };
}
