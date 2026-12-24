import { beforeEach, describe, expect, it } from 'vitest';
import { queryClient } from '@/app/providers';
import { queryKeys } from '@/app/query-keys';
import { getCachedAppSettings } from '@/lib/browser';
import { CACHED_APP_SETTINGS_KEY } from '@/shared/api/cached-app-settings-storage';
import {
  resolveVanReceiptIdentity,
  resolveVanReceiptPrintOptions,
} from '../../utils/van-sales-receipt.utils';
import {
  cacheVanReceiptSettings,
  __resetVanReceiptSettingsCacheStateForTests,
} from './van-receipt-settings-cache';

/**
 * The rep device never loads the settings query, so the receipt
 * identity/theme must arrive with the active-trip response and be
 * cached for both the live session and an offline reload. Before
 * this, the rep receipt printed the generic field-sales title with
 * the classic theme while the owner's POS preview showed the real
 * shop name/logo/theme.
 */
const RECEIPT_SETTINGS = {
  brandName: 'عماد فخرى',
  phone: '01001234567',
  logoData: 'data:image/png;base64,AAA',
  printShowLogo: true,
  printShowPhone: true,
  posReceiptTheme: 'ultra-compact' as const,
  vanPrintShowCustomerBalance: false,
  printShowBranch: true,
  printShowLocation: true,
  // Owner photo 2026-12-24: van warehouse unchecked while general
  // branch/warehouse stay checked — warehouse must not print, even
  // if the OFF value arrives in string form.
  vanPrintShowWarehouse: 'false' as unknown as boolean,
};

function setDriverSession(tenantId: string) {
  localStorage.setItem('zs_driver_portal_token', 'tok-test');
  localStorage.setItem(
    'zs_driver_portal_rep',
    JSON.stringify({ id: 4, name: 'مندوب', tenantId }),
  );
}

describe('van receipt settings cache (active-trip -> rep device)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    queryClient.clear();
    __resetVanReceiptSettingsCacheStateForTests();
    setDriverSession('tenant-emad');
  });

  it('merges receiptSettings into the settings query cache so identity and theme resolve', () => {
    queryClient.setQueryData(queryKeys.settings, { currency: 'EGP' });
    cacheVanReceiptSettings(RECEIPT_SETTINGS);

    const cached = queryClient.getQueryData<Record<string, unknown>>(
      queryKeys.settings,
    );
    expect(cached?.currency).toBe('EGP');
    expect(cached?.brandName).toBe('عماد فخرى');

    const identity = resolveVanReceiptIdentity();
    expect(identity.storeName).toBe('عماد فخرى');
    expect(identity.phone).toBe('01001234567');
    expect(identity.logoData).toBe('data:image/png;base64,AAA');

    const print = resolveVanReceiptPrintOptions();
    expect(print.theme).toBe('ultra-compact');
    expect(print.showCustomerBalance).toBe(false);
    expect(print.showWarehouse).toBe(false);
  });

  it('persists under the driver tenant scope so an offline reload still prints the shop identity', () => {
    cacheVanReceiptSettings(RECEIPT_SETTINGS);
    const record = JSON.parse(
      localStorage.getItem(CACHED_APP_SETTINGS_KEY) || '{}',
    );
    expect(record.scopeKey).toBe('tenant-emad::driver');
    expect(record.settings.brandName).toBe('عماد فخرى');

    // Offline reload: query cache empty, localStorage record remains.
    queryClient.clear();
    expect(getCachedAppSettings().brandName).toBe('عماد فخرى');
    expect(resolveVanReceiptIdentity().storeName).toBe('عماد فخرى');
    expect(resolveVanReceiptPrintOptions().theme).toBe('ultra-compact');
  });

  it('ignores a cached record from another tenant on the same device', () => {
    cacheVanReceiptSettings(RECEIPT_SETTINGS);
    queryClient.clear();
    setDriverSession('tenant-other');
    expect(getCachedAppSettings()).toEqual({});
    expect(resolveVanReceiptIdentity().storeName).toBe(
      'مبيعات التوزيع الميداني',
    );
    expect(resolveVanReceiptPrintOptions().theme).toBe('classic');
  });

  it('merges into a same-tenant session record without wiping its full settings', () => {
    localStorage.setItem(
      CACHED_APP_SETTINGS_KEY,
      JSON.stringify({ scopeKey: 'tenant-emad::acct-1', settings: { currency: 'EGP', taxRate: 14 } }),
    );
    cacheVanReceiptSettings(RECEIPT_SETTINGS);
    const record = JSON.parse(localStorage.getItem(CACHED_APP_SETTINGS_KEY) || '{}');
    expect(record.scopeKey).toBe('tenant-emad::acct-1');
    expect(record.settings.currency).toBe('EGP');
    expect(record.settings.taxRate).toBe(14);
    expect(record.settings.brandName).toBe('عماد فخرى');
    // Offline reload as the rep still reads the same-tenant record.
    queryClient.clear();
    expect(resolveVanReceiptIdentity().storeName).toBe('عماد فخرى');
  });

  it('empty or missing receiptSettings changes nothing', () => {
    cacheVanReceiptSettings(undefined);
    cacheVanReceiptSettings({});
    expect(queryClient.getQueryData(queryKeys.settings)).toBeUndefined();
    expect(localStorage.getItem(CACHED_APP_SETTINGS_KEY)).toBeNull();
  });

  it('never allows a stale offline IndexedDB snapshot to overwrite fresher live receipt settings (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', () => {
    // Live server response turns warehouse OFF.
    cacheVanReceiptSettings(
      { brandName: 'عماد فخرى', posReceiptTheme: 'boxed', vanPrintShowWarehouse: false },
      { source: 'live', replaceReceiptKeys: true },
    );
    expect(resolveVanReceiptPrintOptions().showWarehouse).toBe(false);

    // Later transient offline fallback replays an older morning snapshot with warehouse ON.
    cacheVanReceiptSettings(
      { brandName: 'عماد فخرى', posReceiptTheme: 'classic', vanPrintShowWarehouse: true },
      { source: 'offline-snapshot' },
    );
    expect(resolveVanReceiptPrintOptions().showWarehouse).toBe(false);
    expect(resolveVanReceiptPrintOptions().theme).toBe('boxed');
  });
});
