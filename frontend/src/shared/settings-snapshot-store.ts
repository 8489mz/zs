import { create } from 'zustand';
import type { AppSettings } from '@/types/domain';

/*
 * Synchronous settings snapshot for the route guard.
 *
 * The guard (access.ts) is a pure synchronous predicate, but the
 * module switches it must honour live in settings, which arrive
 * asynchronously. Before this store the guard passed `undefined`
 * settings, so module-off deep suites stayed reachable by URL while
 * the sidebar/search (which receive real settings) hid them.
 *
 * settingsApi.settings() writes here on EVERY fetch (cloud and
 * Electron alike — no dependency on the offline settings cache,
 * which Electron skips), and settingsApi.update() writes the
 * mutation result. `undefined` means "not loaded yet": core routes
 * keep legacy behaviour, deep-suite routes fail closed except the
 * tenant's home vertical (see is-route-allowed-in-vertical), and
 * ProtectedLayout waits instead of bouncing a cold deep link.
 */
type SettingsSnapshotState = {
  settings: AppSettings | undefined;
  setSettings: (settings: AppSettings) => void;
  clearSettings: () => void;
};

export const useSettingsSnapshotStore = create<SettingsSnapshotState>((set) => ({
  settings: undefined,
  setSettings: (settings) => set({ settings }),
  clearSettings: () => set({ settings: undefined }),
}));

export function getSettingsSnapshot(): AppSettings | undefined {
  return useSettingsSnapshotStore.getState().settings;
}

export function setSettingsSnapshot(settings: AppSettings | null | undefined): void {
  // An empty payload is the api layer's "nothing came back" fallback,
  // not a loaded settings object — marking it loaded would fail-close
  // every deep suite on a transient empty response.
  if (!settings || typeof settings !== 'object' || Object.keys(settings).length === 0) return;
  useSettingsSnapshotStore.getState().setSettings(settings);
}

export function clearSettingsSnapshot(): void {
  useSettingsSnapshotStore.getState().clearSettings();
}
