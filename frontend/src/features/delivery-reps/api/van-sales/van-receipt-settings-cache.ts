import { queryClient } from '@/app/providers';
import { queryKeys } from '@/app/query-keys';
import {
  readCachedAppSettingsRecord,
  writeCachedAppSettingsRecord,
} from '@/shared/api/cached-app-settings-storage';
import { getStoredDriverSession } from '@/shared/api/driver-session-storage';
import type { AppSettings } from '@/types/domain';

/**
 * INV-VAN-RECEIPT-SETTINGS-TO-REP (device half): the active-trip
 * response carries the whitelisted receipt settings because the rep
 * phone cannot load the settings query (driver token, settings
 * query excluded on the van routes) — without this merge the receipt
 * resolvers read an empty cache and print the generic field-sales
 * title, classic theme and default toggles instead of the shop's
 * real identity/theme. Merged into the settings query cache for
 * this session AND persisted to the cached-settings localStorage
 * record under the driver tenant scope, so an offline reload still
 * prints the shop identity (getCachedAppSettings fallback).
 */
export function cacheVanReceiptSettings(
  receiptSettings: Partial<AppSettings> | null | undefined,
): void {
  if (!receiptSettings || typeof receiptSettings !== 'object') return;
  if (Object.keys(receiptSettings).length === 0) return;

  queryClient.setQueryData(queryKeys.settings, (prev: unknown) => {
    const prevSettings =
      prev && typeof prev === 'object'
        ? ((prev as { settings?: Partial<AppSettings> }).settings ??
          (prev as Partial<AppSettings>))
        : {};
    return { ...prevSettings, ...receiptSettings };
  });
  // The merged subset must never pose as a fresh full-settings load:
  // mark stale (no refetch here — the settings query is disabled on
  // van routes) so the next enabled mount fetches the real settings.
  void queryClient.invalidateQueries({ queryKey: queryKeys.settings, refetchType: 'none' });

  const driverTenantId = String(
    getStoredDriverSession()?.rep?.tenantId || '',
  ).trim();
  if (!driverTenantId) return;
  const existing = readCachedAppSettingsRecord();
  // Same tenant already cached (driver scope, or the signed-in
  // session's tenant::account record on a shared device): merge in
  // place and keep that scope, so the session's full-settings
  // offline placeholder is not wiped by the receipt subset. A
  // record from another tenant is replaced, never blended.
  if (existing && existing.scopeKey.startsWith(`${driverTenantId}::`)) {
    writeCachedAppSettingsRecord(existing.scopeKey, {
      ...existing.settings,
      ...receiptSettings,
    });
    return;
  }
  writeCachedAppSettingsRecord(`${driverTenantId}::driver`, {
    ...receiptSettings,
  });
}
