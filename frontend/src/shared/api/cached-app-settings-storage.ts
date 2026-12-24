import type { AppSettings } from '@/types/domain';

/**
 * The ONE localStorage record holding cached app settings, shared by
 * the settings API (full settings, scope = tenant::account of the
 * signed-in session), the van receipt-settings cache (whitelisted
 * receipt subset, scope = tenant::driver of the rep session) and
 * the print-settings reader fallback. Scope is part of the record
 * so a different tenant/account on the same device never inherits
 * the previous shop's identity.
 */
export const CACHED_APP_SETTINGS_KEY = 'zs_cached_app_settings_v1';

export interface CachedAppSettingsRecord {
  scopeKey: string;
  settings: Partial<AppSettings>;
}

export function readCachedAppSettingsRecord(): CachedAppSettingsRecord | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(CACHED_APP_SETTINGS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedAppSettingsRecord> | null;
    if (
      parsed &&
      typeof parsed.scopeKey === 'string' &&
      parsed.settings &&
      typeof parsed.settings === 'object'
    ) {
      return { scopeKey: parsed.scopeKey, settings: parsed.settings };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeCachedAppSettingsRecord(
  scopeKey: string,
  settings: Partial<AppSettings>,
): void {
  try {
    if (typeof localStorage === 'undefined' || !scopeKey) return;
    localStorage.setItem(
      CACHED_APP_SETTINGS_KEY,
      JSON.stringify({ scopeKey, settings }),
    );
  } catch {
    // Non-fatal: the in-memory query cache still carries the settings
    // for this session; only offline-reload printing loses them.
  }
}
