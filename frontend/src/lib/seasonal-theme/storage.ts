import { resolveRequestUrl } from '@/lib/http';
import {
  isCloudBrowserWanOffline,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';
import { normalizeRemoteThemeValue, normalizeSeasonalThemeId } from './presets';
import { resolveSeasonalThemeState } from './resolver';
import type {
  ResolvedSeasonalThemeState,
  SeasonalThemeId,
  SeasonalThemeRemoteConfig,
} from './types';

export const SEASONAL_THEME_USE_ORIGINAL_KEY = 'zs_seasonal_theme_use_original_v1';
export const SEASONAL_THEME_PREVIEW_KEY = 'zs_seasonal_theme_preview_v1';
export const SEASONAL_THEME_REMOTE_CACHE_KEY = 'zs_seasonal_theme_remote_cache_v1';
export const SEASONAL_THEME_EVENT = 'zs-seasonal-theme-changed';

export interface ElectronSeasonalThemeBridge {
  getState?: () => Promise<Partial<ElectronSeasonalThemeSnapshot> | null>;
  updateState?: (patch: Partial<ElectronSeasonalThemeSnapshot>) => Promise<unknown>;
  onStateUpdated?: (cb: (snapshot: Partial<ElectronSeasonalThemeSnapshot>) => void) => () => void;
}

export interface ElectronSeasonalThemeSnapshot {
  useOriginalTheme: boolean;
  adminPreviewTheme: SeasonalThemeId | null;
  remoteConfig: SeasonalThemeRemoteConfig | null;
}

function getElectronBridge(): ElectronSeasonalThemeBridge | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { electronSeasonalTheme?: ElectronSeasonalThemeBridge })
    .electronSeasonalTheme;
  return candidate && typeof candidate === 'object' ? candidate : null;
}

export function sanitizeRemoteConfig(raw: unknown): SeasonalThemeRemoteConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const activeTheme = normalizeRemoteThemeValue(obj.activeTheme);
  const startsAt = typeof obj.startsAt === 'string' && obj.startsAt.trim() ? obj.startsAt.trim() : null;
  const endsAt = typeof obj.endsAt === 'string' && obj.endsAt.trim() ? obj.endsAt.trim() : null;
  const customGreetingAr =
    typeof obj.customGreetingAr === 'string' && obj.customGreetingAr.trim()
      ? obj.customGreetingAr.trim().slice(0, 140)
      : null;
  const customGreetingEn =
    typeof obj.customGreetingEn === 'string' && obj.customGreetingEn.trim()
      ? obj.customGreetingEn.trim().slice(0, 140)
      : null;
  const updatedAt =
    typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt.trim() : null;

  return {
    activeTheme,
    startsAt,
    endsAt,
    customGreetingAr,
    customGreetingEn,
    updatedAt,
  };
}

export function readUseOriginalThemePref(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SEASONAL_THEME_USE_ORIGINAL_KEY) === '1';
  } catch {
    return false;
  }
}

export function readAdminPreviewTheme(): SeasonalThemeId | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SEASONAL_THEME_PREVIEW_KEY);
    return normalizeSeasonalThemeId(raw);
  } catch {
    return null;
  }
}

export function readCachedRemoteSeasonalConfig(): SeasonalThemeRemoteConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SEASONAL_THEME_REMOTE_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return sanitizeRemoteConfig(parsed);
  } catch {
    return null;
  }
}

export function applySeasonalThemeToDocument(theme: SeasonalThemeId): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (theme === 'default') {
    root.removeAttribute('data-seasonal-theme');
  } else {
    root.setAttribute('data-seasonal-theme', theme);
  }
}

function dispatchSeasonalThemeEvent(state: ResolvedSeasonalThemeState): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(SEASONAL_THEME_EVENT, { detail: state }));
  } catch {
    // Ignore in restricted environments
  }
}

function pushToElectron(patch: Partial<ElectronSeasonalThemeSnapshot>): void {
  const bridge = getElectronBridge();
  if (!bridge?.updateState) return;
  void bridge.updateState(patch).catch(() => {});
}

export function getCurrentSeasonalThemeState(now: Date = new Date()): ResolvedSeasonalThemeState {
  return resolveSeasonalThemeState({
    useOriginalTheme: readUseOriginalThemePref(),
    adminPreviewTheme: readAdminPreviewTheme(),
    remoteConfig: readCachedRemoteSeasonalConfig(),
    now,
  });
}

export function initSeasonalThemeEarly(now: Date = new Date()): ResolvedSeasonalThemeState {
  const state = getCurrentSeasonalThemeState(now);
  applySeasonalThemeToDocument(state.effectiveTheme);
  return state;
}

export function setUseOriginalThemePref(useOriginal: boolean): ResolvedSeasonalThemeState {
  if (typeof window !== 'undefined') {
    try {
      if (useOriginal) {
        window.localStorage.setItem(SEASONAL_THEME_USE_ORIGINAL_KEY, '1');
      } else {
        window.localStorage.removeItem(SEASONAL_THEME_USE_ORIGINAL_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }
  pushToElectron({ useOriginalTheme: useOriginal });
  const state = getCurrentSeasonalThemeState();
  applySeasonalThemeToDocument(state.effectiveTheme);
  dispatchSeasonalThemeEvent(state);
  return state;
}

export function setAdminPreviewTheme(theme: SeasonalThemeId | null): ResolvedSeasonalThemeState {
  const normalized = theme ? normalizeSeasonalThemeId(theme) : null;
  if (typeof window !== 'undefined') {
    try {
      if (normalized) {
        window.localStorage.setItem(SEASONAL_THEME_PREVIEW_KEY, normalized);
        // Selecting a live preview clears user opt-out so preview is immediately visible
        window.localStorage.removeItem(SEASONAL_THEME_USE_ORIGINAL_KEY);
      } else {
        window.localStorage.removeItem(SEASONAL_THEME_PREVIEW_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }
  pushToElectron({
    adminPreviewTheme: normalized,
    ...(normalized ? { useOriginalTheme: false } : {}),
  });
  const state = getCurrentSeasonalThemeState();
  applySeasonalThemeToDocument(state.effectiveTheme);
  dispatchSeasonalThemeEvent(state);
  return state;
}

export function saveCachedRemoteSeasonalConfig(
  config: SeasonalThemeRemoteConfig | null,
  syncElectron = true,
): ResolvedSeasonalThemeState {
  const sanitized = sanitizeRemoteConfig(config);
  if (typeof window !== 'undefined') {
    try {
      if (sanitized) {
        window.localStorage.setItem(SEASONAL_THEME_REMOTE_CACHE_KEY, JSON.stringify(sanitized));
      } else {
        window.localStorage.removeItem(SEASONAL_THEME_REMOTE_CACHE_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }
  if (syncElectron) {
    pushToElectron({ remoteConfig: sanitized });
  }
  const state = getCurrentSeasonalThemeState();
  applySeasonalThemeToDocument(state.effectiveTheme);
  dispatchSeasonalThemeEvent(state);
  return state;
}

export function applyElectronSnapshotToLocal(
  snapshot: Partial<ElectronSeasonalThemeSnapshot> | null | undefined,
): ResolvedSeasonalThemeState {
  if (!snapshot || typeof window === 'undefined') {
    return getCurrentSeasonalThemeState();
  }
  try {
    if (typeof snapshot.useOriginalTheme === 'boolean') {
      if (snapshot.useOriginalTheme) {
        window.localStorage.setItem(SEASONAL_THEME_USE_ORIGINAL_KEY, '1');
      } else {
        window.localStorage.removeItem(SEASONAL_THEME_USE_ORIGINAL_KEY);
      }
    }
    if (snapshot.adminPreviewTheme !== undefined) {
      const normalized = snapshot.adminPreviewTheme
        ? normalizeSeasonalThemeId(snapshot.adminPreviewTheme)
        : null;
      if (normalized) {
        window.localStorage.setItem(SEASONAL_THEME_PREVIEW_KEY, normalized);
      } else {
        window.localStorage.removeItem(SEASONAL_THEME_PREVIEW_KEY);
      }
    }
    if (snapshot.remoteConfig !== undefined) {
      const sanitized = sanitizeRemoteConfig(snapshot.remoteConfig);
      if (sanitized) {
        window.localStorage.setItem(SEASONAL_THEME_REMOTE_CACHE_KEY, JSON.stringify(sanitized));
      } else {
        window.localStorage.removeItem(SEASONAL_THEME_REMOTE_CACHE_KEY);
      }
    }
  } catch {
    // Ignore storage failures
  }
  const state = getCurrentSeasonalThemeState();
  applySeasonalThemeToDocument(state.effectiveTheme);
  dispatchSeasonalThemeEvent(state);
  return state;
}

export async function fetchAndSyncRemoteSeasonalTheme(): Promise<ResolvedSeasonalThemeState> {
  // In Electron desktop, main process manages background SaaS sync & userData JSON.
  // We hydrate from Electron IPC first and also allow local backend read if available.
  const bridge = getElectronBridge();
  if (isElectronOrSelfContainedDesktop() && bridge?.getState) {
    try {
      const electronState = await bridge.getState();
      if (electronState) {
        return applyElectronSnapshotToLocal(electronState);
      }
    } catch {
      // Fall back to local cache + calendar
    }
    return getCurrentSeasonalThemeState();
  }

  if (isCloudBrowserWanOffline()) {
    return getCurrentSeasonalThemeState();
  }

  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), 3500) : null;
    try {
      const res = await fetch(resolveRequestUrl('/api/public/seasonal-theme'), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller?.signal,
      });
      if (res.ok) {
        const text = (await res.text()).trim();
        if (text.startsWith('{')) {
          const parsed: unknown = JSON.parse(text);
          const sanitized = sanitizeRemoteConfig(parsed);
          if (sanitized) {
            return saveCachedRemoteSeasonalConfig(sanitized, false);
          }
        }
      }
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  } catch {
    // Silent fallback to cached remote config or offline calendar
  }
  return getCurrentSeasonalThemeState();
}
