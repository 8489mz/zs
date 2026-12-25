/*
 * frontend/src/shared/api/delivery-reps.api.spec.ts
 *
 * WHAT THIS PINS:
 * 1. INV-VAN-REP-PERMISSIONS-RELOAD: the stored rep snapshot
 *    (including rep.permissions) is written once at login and never
 *    refreshed, so a discount permission granted afterwards stays
 *    invisible — the checkout hides the discount field until the rep
 *    logs out and back in. The portal reloads the snapshot from
 *    GET /api/driver-portal/profile with the CURRENT session token.
 * 2. The rep PIN is never stored on the device in any form: no
 *    plaintext, no offline auth cache, no offline PIN login, no PIN
 *    replay for a refresh. Owner decision 2026-12-23: the session
 *    (token + rep + must-change flag) is persisted on the device in
 *    localStorage via driver-session-storage, so closing the page
 *    and reopening it offline stays logged in; a legacy plaintext-PIN
 *    auth cache purges the whole legacy session on sight, and both
 *    manual logout and a PIN change wipe every zs_driver_portal_*
 *    key plus the rep's session data — except unsynced offline
 *    money queues, whose deletion would be silent money loss.
 *
 * WHAT IS DRIVEN (real api functions, mocked http):
 * - refreshStoredSession: fresh profile snapshot stored; offline /
 *   no session / legacy-cache-only / different-rep reply / 401 /
 *   network drop / 403 PIN-change-required / rep-less reply all
 *   return null, never throw, and leave the stored session untouched.
 * - login: persists the session in localStorage, writes the PIN
 *   to no storage, purges a legacy auth cache; offline PIN login
 *   is refused even when a legacy auth cache matches the PIN.
 * - changePin: wipes the persisted session (the rotated token is
 *   not stored) and writes neither PIN to any storage.
 * - the persisted session survives a simulated page close offline
 *   (sessionStorage gone, network off, fresh read still logged in).
 * - logout: wipes portal keys from both storages plus active visit /
 *   last phone / last company, and preserves the unsynced offline
 *   settlement queues (the documented money-loss exception).
 * - getStoredSession / getDriverAuthHeaders read the persisted
 *   session; a legacy session beside a plaintext-PIN auth cache is
 *   ignored and purged, and a previous build's sessionStorage
 *   session is adopted into localStorage once.
 *
 * NOT DRIVEN: the backend login/profile themselves (proven by the
 * backend driver-portal specs); the portal-open wiring in useVanShell
 * (the reload call lives there, this spec pins the reload it calls);
 * the checkout's discount-field gating (pinned by
 * VanSaleCheckoutModal.spec.tsx).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { httpMock } = vi.hoisted(() => ({ httpMock: vi.fn() }));

vi.mock('@/lib/http', () => ({
  http: httpMock,
}));

import { driverPortalApi } from './delivery-reps.api';
import { getDriverAuthHeaders } from '@/features/delivery-reps/api/van-sales/van-sales-driver-auth';

const STALE_REP = {
  id: 7,
  name: 'محسن',
  fullName: 'محسن',
  phone: '01012345678',
  vehiclePlate: null,
  tenantId: 'emad',
  tenantName: 'emad',
  isVanRep: true,
  vanLocationId: null,
  permissions: {
    require_gps_on_visit: true,
    can_give_discount: false,
    can_give_invoice_discount: false,
  },
};

const FRESH_REP = {
  ...STALE_REP,
  permissions: {
    require_gps_on_visit: true,
    can_give_discount: true,
    can_give_invoice_discount: true,
  },
};

const PORTAL_KEYS = [
  'zs_driver_portal_token',
  'zs_driver_portal_rep',
  'zs_driver_portal_must_change_pin',
  'zs_driver_portal_auth_cache',
];

function setOnline(value: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    value,
    configurable: true,
  });
}

function seedStoredSession(rep: typeof STALE_REP = STALE_REP): void {
  localStorage.setItem('zs_driver_portal_token', 'stale-token');
  localStorage.setItem('zs_driver_portal_rep', JSON.stringify(rep));
}

function seedLegacyLocalStorage(): void {
  localStorage.setItem('zs_driver_portal_token', 'legacy-token');
  localStorage.setItem('zs_driver_portal_rep', JSON.stringify(STALE_REP));
  localStorage.setItem('zs_driver_portal_must_change_pin', '1');
  localStorage.setItem(
    'zs_driver_portal_auth_cache',
    JSON.stringify({ phone: '01012345678', pinCode: '9753', token: 'legacy-token', rep: STALE_REP }),
  );
}

function storedRep(): Record<string, any> {
  return JSON.parse(localStorage.getItem('zs_driver_portal_rep') || '{}') as Record<string, any>;
}

function expectNoLegacyCopies(): void {
  // No plaintext-PIN auth cache anywhere, and no session copies left
  // behind in sessionStorage (the persisted session is localStorage).
  expect(localStorage.getItem('zs_driver_portal_auth_cache')).toBeNull();
  for (const key of PORTAL_KEYS) {
    expect(sessionStorage.getItem(key)).toBeNull();
  }
}

function expectNoPersistedSession(): void {
  for (const key of PORTAL_KEYS) {
    expect(localStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  }
}

function expectPinInNoStorage(pin: string): void {
  for (const store of [localStorage, sessionStorage]) {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      expect(key).not.toBeNull();
      expect(store.getItem(key as string)).not.toContain(pin);
    }
  }
}

describe('driverPortalApi.refreshStoredSession', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setOnline(true);
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setOnline(true);
  });

  it('reloads a stale snapshot from the profile endpoint and stores the granted discount flags', async () => {
    seedStoredSession();
    httpMock.mockResolvedValueOnce({ ok: true, driver: { repId: 7 }, rep: FRESH_REP });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toEqual({ token: 'stale-token', rep: FRESH_REP });
    expect(httpMock).toHaveBeenCalledTimes(1);
    const [url, init] = httpMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('/api/driver-portal/profile');
    expect(init.headers).toEqual({ Authorization: 'Bearer stale-token' });
    expect(storedRep().permissions).toEqual({
      require_gps_on_visit: true,
      can_give_discount: true,
      can_give_invoice_discount: true,
    });
    expect(driverPortalApi.getStoredSession()?.rep.permissions?.can_give_discount).toBe(true);
    expectNoLegacyCopies();
  });

  it('returns null offline without a request and leaves the stored snapshot untouched', async () => {
    seedStoredSession();
    setOnline(false);

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
    expect(storedRep().permissions?.can_give_discount).toBe(false);
  });

  it('returns null without a request when there is no stored session', async () => {
    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
  });

  it('never replays a legacy auth cache: legacy-only storage refreshes nothing and is purged', async () => {
    seedLegacyLocalStorage();

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
    expectNoLegacyCopies();
    expectNoPersistedSession();
  });

  it('returns null when the profile reply belongs to a different rep, leaving the snapshot untouched', async () => {
    seedStoredSession();
    httpMock.mockResolvedValueOnce({ ok: true, rep: { ...FRESH_REP, id: 99 } });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(storedRep().id).toBe(7);
    expect(storedRep().permissions?.can_give_discount).toBe(false);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
  });

  it('returns null without throwing when the profile request rejects with 401, and keeps the session', async () => {
    seedStoredSession();
    httpMock.mockRejectedValueOnce(Object.assign(new Error('رمز الدخول غير صالح'), { status: 401 }));

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(storedRep().permissions?.can_give_discount).toBe(false);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
  });

  it('returns null when the network drops mid-refresh, leaving the stored snapshot untouched', async () => {
    seedStoredSession();
    httpMock.mockRejectedValueOnce(new Error('failed to fetch'));

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).toHaveBeenCalledTimes(1);
    expect(storedRep().permissions?.can_give_discount).toBe(false);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
  });

  it('keeps the forced-change flag when the profile is refused until the PIN changes', async () => {
    seedStoredSession();
    localStorage.setItem('zs_driver_portal_must_change_pin', '1');
    httpMock.mockRejectedValueOnce(
      Object.assign(new Error('يجب تغيير رمز الدخول الافتراضي قبل المتابعة'), {
        status: 403,
        code: 'PIN_CHANGE_REQUIRED',
      }),
    );

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(driverPortalApi.getStoredMustChangePin()).toBe(true);
    expect(storedRep().permissions?.can_give_discount).toBe(false);
  });

  it('returns null when the profile reply carries no rep snapshot', async () => {
    seedStoredSession();
    httpMock.mockResolvedValueOnce({ ok: true, driver: { repId: 7 } });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(storedRep().permissions?.can_give_discount).toBe(false);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
  });
});

describe('driverPortalApi PIN storage, legacy purge and logout', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setOnline(true);
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setOnline(true);
  });

  it('login persists the session in localStorage and writes the PIN to no storage', async () => {
    seedLegacyLocalStorage();
    httpMock.mockResolvedValueOnce({ token: 'fresh-token', rep: FRESH_REP, mustChangePin: true });

    const res = await driverPortalApi.login('01012345678', '9753', 'emad');

    expect(res.token).toBe('fresh-token');
    expect(httpMock).toHaveBeenCalledTimes(1);
    const [url, init] = httpMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/driver-portal/login');
    const loginBody = JSON.parse(init.body);
    expect(loginBody).toEqual({
      phone: '01012345678',
      pinCode: '9753',
      companyCode: 'emad',
      deviceTime: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(loginBody.deviceTime))).toBe(false);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('fresh-token');
    expect(storedRep().id).toBe(7);
    expect(localStorage.getItem('zs_driver_portal_must_change_pin')).toBe('1');
    expect(driverPortalApi.getStoredMustChangePin()).toBe(true);
    expectNoLegacyCopies();
    expectPinInNoStorage('9753');
  });

  it('refuses offline login even when a legacy auth cache matches the PIN, and purges the cache', async () => {
    seedLegacyLocalStorage();
    setOnline(false);

    await expect(driverPortalApi.login('01012345678', '9753')).rejects.toThrow('غير متصل بالإنترنت');

    expect(httpMock).not.toHaveBeenCalled();
    expectNoPersistedSession();
    expect(driverPortalApi.getStoredSession()).toBeNull();
    expectNoLegacyCopies();
    expectPinInNoStorage('9753');
  });

  it('changePin wipes the persisted session and writes neither PIN to any storage', async () => {
    seedStoredSession();
    localStorage.setItem('zs_driver_portal_must_change_pin', '1');
    httpMock.mockResolvedValueOnce({ token: 'rotated-token', rep: FRESH_REP, mustChangePin: false });

    const res = await driverPortalApi.changePin({ currentPin: '9753', newPin: '8642' });

    expect(res.token).toBe('rotated-token');
    const [url, init] = httpMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('/api/driver-portal/change-pin');
    expect(init.headers).toEqual({ Authorization: 'Bearer stale-token' });
    // The rotated token is deliberately NOT stored: PIN change wipes
    // the persisted session like a manual logout.
    expectNoPersistedSession();
    expect(driverPortalApi.getStoredSession()).toBeNull();
    expect(driverPortalApi.getStoredMustChangePin()).toBe(false);
    expectPinInNoStorage('9753');
    expectPinInNoStorage('8642');
  });

  it('logout wipes portal keys and rep session data but preserves unsynced offline money queues', () => {
    seedStoredSession();
    localStorage.setItem('zs_driver_portal_must_change_pin', '1');
    seedLegacyLocalStorage();
    localStorage.setItem('zs_van_active_visit', JSON.stringify({ customerId: 3 }));
    localStorage.setItem('zs_van_driver_last_phone', '01012345678');
    localStorage.setItem('zs_driver_last_company_code', 'emad');
    // Unsynced money evidence: deleting these on logout would lose
    // unposted settlements, so they are the documented exception.
    const offlineQueue = JSON.stringify([{ orderId: 1, total: 50 }]);
    const offlineSettlements = JSON.stringify([{ orderId: 2, total: 70 }]);
    localStorage.setItem('zs_driver_offline_queue', offlineQueue);
    localStorage.setItem('z_driver_offline_settlements', offlineSettlements);
    localStorage.setItem('zs.uiLanguage', 'ar');

    driverPortalApi.logout();

    for (const key of PORTAL_KEYS) {
      expect(localStorage.getItem(key)).toBeNull();
      expect(sessionStorage.getItem(key)).toBeNull();
    }
    expect(localStorage.getItem('zs_van_active_visit')).toBeNull();
    expect(localStorage.getItem('zs_van_driver_last_phone')).toBeNull();
    expect(localStorage.getItem('zs_driver_last_company_code')).toBeNull();
    expect(driverPortalApi.getStoredSession()).toBeNull();
    expect(localStorage.getItem('zs_driver_offline_queue')).toBe(offlineQueue);
    expect(localStorage.getItem('z_driver_offline_settlements')).toBe(offlineSettlements);
    expect(localStorage.getItem('zs.uiLanguage')).toBe('ar');
  });

  it('ignores and purges a legacy session beside a plaintext-PIN auth cache on read', () => {
    seedLegacyLocalStorage();

    expect(driverPortalApi.getStoredSession()).toBeNull();
    expect(driverPortalApi.getStoredMustChangePin()).toBe(false);
    expect(getDriverAuthHeaders()).toEqual({ Authorization: 'Bearer ' });
    expectNoLegacyCopies();
  });

  it('session survives a simulated page close offline: fresh read stays logged in, no PIN stored', async () => {
    httpMock.mockResolvedValueOnce({ token: 'fresh-token', rep: FRESH_REP, mustChangePin: false });
    await driverPortalApi.login('01012345678', '9753', 'emad');

    // Page close: everything session-scoped dies, the network is gone,
    // and the portal reopens from the persisted session alone.
    sessionStorage.clear();
    setOnline(false);

    const reopened = driverPortalApi.getStoredSession();
    expect(reopened?.token).toBe('fresh-token');
    expect(reopened?.rep.id).toBe(7);
    expect(getDriverAuthHeaders()).toEqual({ Authorization: 'Bearer fresh-token' });
    expectPinInNoStorage('9753');
  });

  it('adopts a previous build sessionStorage session into localStorage once', () => {
    sessionStorage.setItem('zs_driver_portal_token', 'stale-token');
    sessionStorage.setItem('zs_driver_portal_rep', JSON.stringify(STALE_REP));

    expect(driverPortalApi.getStoredSession()?.token).toBe('stale-token');
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
    expectNoLegacyCopies();
  });

  it('auth headers read the persisted token', () => {
    seedStoredSession();

    expect(getDriverAuthHeaders()).toEqual({ Authorization: 'Bearer stale-token' });
  });
});
