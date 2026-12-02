import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isCloudBrowserWanOffline,
  isCloudSaasOfflineEligible,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';
import {
  isFastOfflineMode,
  markNetworkFailure,
  resetNetworkCircuitBreakerForTests,
} from '@/lib/network-circuit-breaker';
import { isNetworkOrOfflineError } from '@/features/pos/hooks/usePosSaleMutation';
import {
  clearOfflineQueue,
  enqueueOfflineSale,
  getOfflineSalesQueue,
} from '@/features/pos/lib/pos-offline-sync';
import {
  createOfflineProvisionalShift,
  createOfflineQuickCustomer,
  saveOfflineHeldDraft,
} from '@/features/pos/lib/pos-offline-vault';
import { dispatchPosSecurityAuditEvent } from '@/features/pos/lib/pos-security-audit-queue';
import { useAuthStore } from '@/stores/auth-store';
import type { CreatePosSaleInput } from '@/features/pos/contracts';

const SAMPLE_SALE_INPUT = {
  cart: [
    {
      productId: '101',
      name: 'صنف اختبار',
      qty: 1,
      unitPrice: 50,
      unitMultiplier: 1,
      unitName: 'قطعة',
      priceType: 'retail',
    },
  ],
  paymentType: 'cash',
  paymentChannel: 'cash',
  paidAmount: 50,
  cashAmount: 50,
  cardAmount: 0,
  transferAmount: 0,
  discount: 0,
  deliveryFee: 0,
  note: '',
  branchId: '1',
  locationId: '1',
  orderType: 'takeaway',
} as unknown as CreatePosSaleInput;

function setNavigatorOnline(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => value,
  });
}

function clearElectronGlobals() {
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.electronRuntime;
  delete win.electronPrinter;
}

describe('Constitutional SaaS vs Electron Offline Isolation Boundary', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    localStorage.clear();
    clearElectronGlobals();
    setNavigatorOnline(true);
    resetNetworkCircuitBreakerForTests();
    useAuthStore.setState({
      user: {
        id: '7',
        username: 'cashier1',
        displayName: 'كاشير 1',
        role: 'cashier',
        permissions: [],
        tenantId: 'tenant-a',
        accountId: 'acc-a',
      } as never,
      tenant: {
        id: 'tenant-a',
        accountId: 'acc-a',
        name: 'متجر أ',
      } as never,
    });
  });

  afterEach(() => {
    clearElectronGlobals();
    setNavigatorOnline(true);
    resetNetworkCircuitBreakerForTests();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('keeps Electron Standalone 100% live and forbids offline queueing even when navigator.onLine is false', async () => {
    (window as unknown as Record<string, unknown>).electronRuntime = {
      config: { runtimeMode: 'standalone', apiBaseUrl: 'http://127.0.0.1:3001' },
    };
    setNavigatorOnline(false);

    expect(isElectronOrSelfContainedDesktop()).toBe(true);
    expect(isCloudSaasOfflineEligible()).toBe(false);
    expect(isCloudBrowserWanOffline()).toBe(false);
    expect(isFastOfflineMode()).toBe(false);

    markNetworkFailure('navigator_offline');
    expect(isFastOfflineMode()).toBe(false);
    expect(isNetworkOrOfflineError(new TypeError('Failed to fetch'))).toBe(false);

    expect(() => enqueueOfflineSale(SAMPLE_SALE_INPUT)).toThrow(/مخصص للنسخة السحابية فقط/);
    expect(getOfflineSalesQueue()).toHaveLength(0);

    expect(() =>
      createOfflineProvisionalShift({
        openingCash: 100,
        branchId: 1,
        locationId: 1,
        note: '',
        terminalCode: 'T1',
      }),
    ).toThrow(/مخصصة للنسخة السحابية فقط/);

    expect(() => saveOfflineHeldDraft({ cart: [] })).toThrow(/مخصص للنسخة السحابية فقط/);
    expect(() => createOfflineQuickCustomer({ name: 'عميل', phone: '01000000000', address: '' })).toThrow(
      /مخصص للنسخة السحابية فقط/,
    );

    const postRaw = vi.fn().mockResolvedValue({ ok: true });
    await dispatchPosSecurityAuditEvent({ eventType: 'cart_remove', productName: 'صنف' }, postRaw);
    expect(postRaw).toHaveBeenCalledTimes(1);
  });

  it('isolates Electron LAN Client and Portable (:8080 / file:) runtimes identically without internet', () => {
    setNavigatorOnline(false);

    (window as unknown as Record<string, unknown>).electronRuntime = {
      config: { runtimeMode: 'lan_client', apiBaseUrl: 'http://192.168.1.25:3001' },
    };
    expect(isElectronOrSelfContainedDesktop()).toBe(true);
    expect(isFastOfflineMode()).toBe(false);

    clearElectronGlobals();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, protocol: 'file:', hostname: '', port: '' },
    });
    expect(isElectronOrSelfContainedDesktop()).toBe(true);

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, protocol: 'http:', hostname: '127.0.0.1', port: '8080' },
    });
    expect(isElectronOrSelfContainedDesktop()).toBe(true);
  });

  it('preserves Cloud SaaS offline resilience when running in a web browser without Electron globals', () => {
    clearElectronGlobals();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, protocol: 'https:', hostname: 'app.zsystemai.com', port: '' },
    });

    setNavigatorOnline(true);
    expect(isElectronOrSelfContainedDesktop()).toBe(false);
    expect(isCloudSaasOfflineEligible()).toBe(true);
    expect(isCloudBrowserWanOffline()).toBe(false);
    expect(isFastOfflineMode()).toBe(false);

    setNavigatorOnline(false);
    expect(isCloudBrowserWanOffline()).toBe(true);
    expect(isFastOfflineMode()).toBe(true);
    expect(isNetworkOrOfflineError(new TypeError('Failed to fetch'))).toBe(true);
    // HTTP 400 validation errors from the server must never be misclassified as offline sales
    expect(isNetworkOrOfflineError({ status: 400, message: 'الرصيد غير كافٍ' })).toBe(false);

    const queued = enqueueOfflineSale(SAMPLE_SALE_INPUT, 'saas-offline-key-1');
    expect(queued.id).toBe('saas-offline-key-1');
    expect(getOfflineSalesQueue()).toHaveLength(1);
    clearOfflineQueue();
  });
});
