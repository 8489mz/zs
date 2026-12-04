/*
 * New file: frontend/src/shared/api/delivery-reps.api.spec.ts
 *
 * WHAT THIS PINS (INV-VAN-REP-PERMISSIONS-RELOAD, P1 #1 — stale rep
 * permissions snapshot, live trial emad 2026-12-03): the stored rep
 * snapshot (zs_driver_portal_rep, including rep.permissions) is
 * written once at login and never refreshed, so a discount permission
 * granted afterwards stays invisible — the checkout hides the
 * discount field until the rep logs out and back in. The portal now
 * replays the login with the device's own cached credentials when it
 * opens, and the stored session carries the server's current
 * permissions from the first render.
 *
 * WHAT IS DRIVEN (real api function, mocked http): the request and
 * the stored session of driverPortalApi.refreshStoredSession.
 * - Case 1: a stale snapshot (both discount flags false) + a login
 *   reply granting both flags -> the refresh returns the fresh
 *   session, posts phone + PIN + the stored rep's tenant as the
 *   company code, and localStorage carries the granted flags.
 * - Case 2: offline -> null, no request, the stored snapshot
 *   untouched.
 * - Case 3: no stored session -> null, no request.
 * - Case 4: no cached credentials -> null, no request.
 * - Case 5: cached credentials without a PIN -> null, no request.
 * - Case 6: the login rejects (401) -> null, no throw, the stored
 *   snapshot untouched.
 * - Case 7: the network drops mid-flight and the login falls back to
 *   the cached reply -> null (a fallback reply is not a refresh),
 *   the stored snapshot untouched.
 * - Case 8: the login reports mustChangePin -> the fresh rep (with
 *   the granted flags) is still returned and the forced-change flag
 *   is set; the refresh does not swallow that signal.
 * - Case 9: the cached credentials belong to a different rep than
 *   the stored session -> null, no request, the stored snapshot
 *   untouched.
 *
 * NOT DRIVEN: the backend login itself (proven by the backend
 * driver-portal specs); the portal-open wiring in useVanShell (the
 * reload call lives there, this spec pins the reload it calls); the
 * checkout's discount-field gating (pinned by
 * VanSaleCheckoutModal.spec.tsx).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { httpMock } = vi.hoisted(() => ({ httpMock: vi.fn() }));

vi.mock('@/lib/http', () => ({
  http: httpMock,
}));

import { driverPortalApi } from './delivery-reps.api';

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

function seedAuthCache(cache: Record<string, unknown>): void {
  localStorage.setItem('zs_driver_portal_auth_cache', JSON.stringify(cache));
}

function storedRep(): Record<string, any> {
  return JSON.parse(localStorage.getItem('zs_driver_portal_rep') || '{}') as Record<string, any>;
}

describe('driverPortalApi.refreshStoredSession', () => {
  beforeEach(() => {
    localStorage.clear();
    setOnline(true);
  });

  afterEach(() => {
    localStorage.clear();
    setOnline(true);
  });

  it('reloads a stale snapshot from the server and stores the granted discount flags', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01012345678', pinCode: '4321', token: 'stale-token', rep: STALE_REP });
    httpMock.mockResolvedValueOnce({ token: 'fresh-token', rep: FRESH_REP, mustChangePin: false });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toEqual({ token: 'fresh-token', rep: FRESH_REP });
    expect(httpMock).toHaveBeenCalledTimes(1);
    const [url, init] = httpMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/driver-portal/login');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ phone: '01012345678', pinCode: '4321', companyCode: 'emad' });
    expect(storedRep().permissions).toEqual({
      require_gps_on_visit: true,
      can_give_discount: true,
      can_give_invoice_discount: true,
    });
    expect(driverPortalApi.getStoredSession()?.rep.permissions?.can_give_discount).toBe(true);
  });

  it('returns null offline without a request and leaves the stored snapshot untouched', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01012345678', pinCode: '4321', token: 'stale-token', rep: STALE_REP });
    setOnline(false);

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
    expect(storedRep().permissions?.can_give_discount).toBe(false);
  });

  it('returns null without a request when there is no stored session', async () => {
    seedAuthCache({ phone: '01012345678', pinCode: '4321', token: 'stale-token', rep: STALE_REP });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
  });

  it('returns null without a request when there are no cached credentials', async () => {
    seedStoredSession();

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
  });

  it('returns null without a request when the cached credentials have no PIN', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01012345678', pinCode: '', token: 'stale-token', rep: STALE_REP });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
  });

  it('returns null without throwing when the login rejects, and leaves the stored snapshot untouched', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01012345678', pinCode: '4321', token: 'stale-token', rep: STALE_REP });
    httpMock.mockRejectedValueOnce(Object.assign(new Error('بيانات الدخول غير صحيحة'), { status: 401 }));

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(storedRep().permissions?.can_give_discount).toBe(false);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
  });

  it('returns null when the network drops and the login falls back to the cached reply', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01012345678', pinCode: '4321', token: 'stale-token', rep: STALE_REP });
    httpMock.mockRejectedValueOnce(new Error('failed to fetch'));

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).toHaveBeenCalledTimes(1);
    expect(storedRep().permissions?.can_give_discount).toBe(false);
  });

  it('still returns the fresh rep when the login reports mustChangePin', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01012345678', pinCode: '1234', token: 'stale-token', rep: STALE_REP });
    httpMock.mockResolvedValueOnce({ token: 'fresh-token', rep: FRESH_REP, mustChangePin: true });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toEqual({ token: 'fresh-token', rep: FRESH_REP });
    expect(storedRep().permissions?.can_give_discount).toBe(true);
    expect(localStorage.getItem('zs_driver_portal_must_change_pin')).toBe('1');
  });

  it('returns null without a request when the cached credentials belong to a different rep', async () => {
    seedStoredSession();
    seedAuthCache({ phone: '01099999999', pinCode: '4321', token: 'other-token', rep: { ...STALE_REP, id: 99 } });

    const fresh = await driverPortalApi.refreshStoredSession();

    expect(fresh).toBeNull();
    expect(httpMock).not.toHaveBeenCalled();
    expect(storedRep().id).toBe(7);
    expect(localStorage.getItem('zs_driver_portal_token')).toBe('stale-token');
  });
});
