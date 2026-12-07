import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_DISPLAY_SURFACE_THEME,
  DISPLAY_SURFACE_THEME_EVENT,
  DISPLAY_SURFACE_THEME_STORAGE_KEY,
  getDeviceDisplaySurfaceTheme,
  normalizeDisplaySurfaceTheme,
  resolveEffectiveDisplaySurfaceTheme,
  setDeviceDisplaySurfaceTheme,
  type DisplaySurfaceTheme,
} from '@/lib/theme';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { useAuthStore } from '@/stores/auth-store';

export function useDisplaySurfaceTheme(tenantDefaultOverride?: unknown) {
  const user = useAuthStore((state) => state.user);
  const { data: settings } = useSettingsQuery({ enabled: Boolean(user) && tenantDefaultOverride === undefined });
  const rawTenantDefault = tenantDefaultOverride !== undefined
    ? tenantDefaultOverride
    : settings?.displaySurfaceTheme;
  const tenantDefaultTheme: DisplaySurfaceTheme =
    normalizeDisplaySurfaceTheme(rawTenantDefault) ?? DEFAULT_DISPLAY_SURFACE_THEME;

  const [deviceTheme, setDeviceThemeState] = useState<DisplaySurfaceTheme | null>(() =>
    getDeviceDisplaySurfaceTheme(),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ deviceTheme?: DisplaySurfaceTheme | null }>).detail;
      if (detail && 'deviceTheme' in detail) {
        setDeviceThemeState(detail.deviceTheme ?? null);
      } else {
        setDeviceThemeState(getDeviceDisplaySurfaceTheme());
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === DISPLAY_SURFACE_THEME_STORAGE_KEY) {
        setDeviceThemeState(getDeviceDisplaySurfaceTheme());
      }
    };

    window.addEventListener(DISPLAY_SURFACE_THEME_EVENT, handleCustomEvent);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(DISPLAY_SURFACE_THEME_EVENT, handleCustomEvent);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const effectiveTheme = resolveEffectiveDisplaySurfaceTheme(tenantDefaultTheme, deviceTheme);

  const setDeviceTheme = useCallback(
    (nextTheme: DisplaySurfaceTheme | null) => {
      setDeviceThemeState(nextTheme);
      setDeviceDisplaySurfaceTheme(nextTheme, tenantDefaultTheme);
    },
    [tenantDefaultTheme],
  );

  return {
    deviceTheme,
    tenantDefaultTheme,
    effectiveTheme,
    isDeviceOverridden: deviceTheme !== null,
    setDeviceTheme,
  };
}
