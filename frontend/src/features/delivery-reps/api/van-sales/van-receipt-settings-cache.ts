import { queryClient } from '@/app/providers';
import { queryKeys } from '@/app/query-keys';
import {
  readCachedAppSettingsRecord,
  writeCachedAppSettingsRecord,
} from '@/shared/api/cached-app-settings-storage';
import { getStoredDriverSession } from '@/shared/api/driver-session-storage';
import type { AppSettings } from '@/types/domain';

/**
 * Exact mirror of backend VAN_RECEIPT_SETTINGS_KEYS so live refreshes
 * replace managed receipt keys cleanly without leaving stale toggles behind
 * while preserving unrelated non-receipt settings on shared devices.
 */
export const VAN_RECEIPT_MANAGED_KEYS = [
  'brandName',
  'storeName',
  'logoData',
  'address',
  'phone',
  'taxNumber',
  'currency',
  'printShowLogo',
  'printShowAddress',
  'printShowPhone',
  'printShowTaxNumber',
  'posReceiptTheme',
  'printCompactReceipt',
  'printNumberFormat',
  'printMergeIdenticalReceiptItems',
  'printShowDocumentType',
  'printShowDocumentNumber',
  'printShowDate',
  'printShowBranch',
  'printShowLocation',
  'printShowCashier',
  'printShowCustomer',
  'printShowDeliveryCustomerDetails',
  'printShowItemSummary',
  'printShowItemCount',
  'printShowPiecesCount',
  'printShowItemOffers',
  'printShowDiscountBreakdown',
  'printShowSavingsBanner',
  'printShowPaymentMethod',
  'printShowPaymentBreakdown',
  'printShowCustomerBalance',
  'printShowInvoiceBarcode',
  'printShowFooter',
  'printShowConsumerPriceOnReceipt',
  'invoiceFooter',
  'walletNumber',
  'walletProviderName',
  'instapayAddress',
  'vanPrintShowCustomerBalance',
  'vanPrintShowTransferNumbers',
  'vanPrintShowCustomerAddress',
  'vanPrintShowItemCount',
  'vanPrintShowRepVehicle',
  'vanPrintShowWarehouse',
  'receiptWidthMm',
] as const;

let hasLiveReceiptSettingsInSession = false;
let inflightLiveRefresh: Promise<boolean> | null = null;

function mergeManagedReceiptSlice(
  prev: Partial<AppSettings>,
  incoming: Partial<AppSettings>,
  replaceReceiptKeys: boolean,
): Partial<AppSettings> {
  const base: Record<string, unknown> = { ...prev };
  if (replaceReceiptKeys) {
    for (const key of VAN_RECEIPT_MANAGED_KEYS) {
      if (!(key in incoming)) {
        delete base[key];
      }
    }
  }
  return { ...(base as Partial<AppSettings>), ...incoming };
}

/**
 * INV-VAN-RECEIPT-SETTINGS-TO-REP (device half) &
 * INV-VAN-RECEIPT-LIVE-SETTINGS-SYNC: caches whitelisted receipt settings
 * from live server responses into the settings query cache AND localStorage
 * under the driver's tenant scope. Stale IndexedDB offline snapshots never
 * overwrite fresher live settings already cached for the same tenant.
 */
export function cacheVanReceiptSettings(
  receiptSettings: Partial<AppSettings> | null | undefined,
  options: { source?: 'live' | 'offline-snapshot'; replaceReceiptKeys?: boolean } = {},
): void {
  if (!receiptSettings || typeof receiptSettings !== 'object') return;
  if (Object.keys(receiptSettings).length === 0) return;

  const source = options.source ?? 'live';
  const replaceReceiptKeys = options.replaceReceiptKeys === true;

  if (source === 'offline-snapshot') {
    if (hasLiveReceiptSettingsInSession) return;
    const existingQuery = queryClient.getQueryData(queryKeys.settings);
    if (existingQuery && typeof existingQuery === 'object' && Object.keys(existingQuery as object).length > 0) {
      return;
    }
    const driverTenantIdForCheck = String(getStoredDriverSession()?.rep?.tenantId || '').trim();
    const existingRecord = readCachedAppSettingsRecord();
    if (
      driverTenantIdForCheck &&
      existingRecord &&
      existingRecord.scopeKey.startsWith(`${driverTenantIdForCheck}::`) &&
      Object.keys(existingRecord.settings || {}).length > 0
    ) {
      // Hydrate query cache from the newer persisted record rather than the older IndexedDB snapshot.
      queryClient.setQueryData(queryKeys.settings, existingRecord.settings);
      return;
    }
  } else {
    hasLiveReceiptSettingsInSession = true;
  }

  queryClient.setQueryData(queryKeys.settings, (prev: unknown) => {
    const prevSettings =
      prev && typeof prev === 'object'
        ? ((prev as { settings?: Partial<AppSettings> }).settings ??
          (prev as Partial<AppSettings>))
        : {};
    return mergeManagedReceiptSlice(prevSettings, receiptSettings, replaceReceiptKeys);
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
    writeCachedAppSettingsRecord(
      existing.scopeKey,
      mergeManagedReceiptSlice(existing.settings, receiptSettings, replaceReceiptKeys),
    );
    return;
  }
  writeCachedAppSettingsRecord(`${driverTenantId}::driver`, {
    ...receiptSettings,
  });
}

/**
 * Fetches the tenant's latest receipt settings via the fast (~5ms)
 * `/receipt-settings` endpoint (falling back to `getActiveTrip` only if
 * running against an older server or legacy test mock). Deduplicates
 * concurrent calls while ALWAYS allowing a fresh fetch on the next print
 * tap so any toggle saved in PC Settings propagates immediately.
 */
export async function refreshVanReceiptSettingsLive(maxWaitMs = 2000): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    try {
      const { vanSalesApi } = await import('../van-sales.api');
      if (typeof vanSalesApi.getReceiptSettings === 'function') {
        try {
          const res = await vanSalesApi.getReceiptSettings();
          if (res?.receiptSettings && Object.keys(res.receiptSettings).length > 0) {
            cacheVanReceiptSettings(res.receiptSettings, { source: 'live', replaceReceiptKeys: true });
            return true;
          }
        } catch (err: unknown) {
          const status = (err as { status?: number } | null)?.status;
          // Fall back to active-trip only on 404/405 (older server before /receipt-settings).
          if (status !== 404 && status !== 405) {
            return false;
          }
        }
      }
      if (typeof vanSalesApi.getActiveTrip === 'function') {
        const trip = await vanSalesApi.getActiveTrip();
        if (trip?.receiptSettings && Object.keys(trip.receiptSettings).length > 0) {
          cacheVanReceiptSettings(trip.receiptSettings, { source: 'live', replaceReceiptKeys: true });
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  if (!inflightLiveRefresh) {
    const p = run().finally(() => {
      if (inflightLiveRefresh === p) inflightLiveRefresh = null;
    });
    inflightLiveRefresh = p;
  }

  try {
    return await Promise.race([
      inflightLiveRefresh,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), maxWaitMs)),
    ]);
  } catch {
    return false;
  }
}

export function __resetVanReceiptSettingsCacheStateForTests(): void {
  hasLiveReceiptSettingsInSession = false;
  inflightLiveRefresh = null;
}
