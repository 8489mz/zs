import { useEffect, useState } from 'react';
import { settingsApi } from '@/shared/api/settings.api';
import { getSettingsSnapshot, useSettingsSnapshotStore } from '@/shared/settings-snapshot-store';
import { isDeepSuiteRoute } from '@/shared/verticals/vertical-scope';

/*
 * Cold deep-link protection for the route guard.
 *
 * Subscribing to the snapshot re-evaluates the guard the moment
 * settings land. While the snapshot is still empty, a deep-suite
 * route (pharmacy/maritime/contracting/manufacturing/import/
 * maintenance/restaurant screens/van admin) must not bounce to the
 * workspace fallback just because its module switch has not loaded
 * yet — the caller shows the splash and this hook fetches settings
 * (the fetch itself writes the snapshot). If that fetch fails or
 * returns nothing usable, waiting ends and the guard decides with
 * the fail-closed deep-suite / legacy core behaviour.
 *
 * Returns true while the caller should wait instead of redirecting.
 * Core routes never wait.
 */
export function useSettingsSnapshotGate(pathname: string): boolean {
  const settings = useSettingsSnapshotStore((state) => state.settings);
  const [loadFailed, setLoadFailed] = useState(false);
  const waiting = !settings && !loadFailed && isDeepSuiteRoute(pathname);

  useEffect(() => {
    if (!waiting) return;
    let live = true;
    settingsApi
      .settings()
      .then(() => {
        if (live && !getSettingsSnapshot()) setLoadFailed(true);
      })
      .catch(() => {
        if (live) setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, [waiting, pathname]);

  return waiting;
}
