import { http } from '@/lib/http';
import { buildIdempotencyHeaders } from '@/lib/idempotency';
import {
  clearDriverSessionStorage,
  getStoredDriverMustChangePin,
  getStoredDriverSession,
  getStoredDriverToken,
  purgeLegacyDriverLocalStorage,
  storeDriverSession,
  updateStoredDriverRep,
} from '@/shared/api/driver-session-storage';

export interface DeliveryRep {
  id: number;
  name: string;
  phone: string | null;
  full_name?: string | null;
  national_id?: string | null;
  address?: string | null;
  vehicle_plate?: string | null;
  pin_code?: string | null;
  pin_hash?: string | null;
  has_pin?: boolean;
  rep_type?: 'delivery' | 'van' | 'both' | string | null;
  is_van_rep?: boolean;
  van_location_id?: number | null;
  branch_id?: number | null;
  is_active: boolean;
  permissions?: {
    can_edit_routes?: boolean;
    can_add_customers?: boolean;
    require_gps_on_visit?: boolean;
    can_give_discount?: boolean;
    // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the invoice-discount
    // channel permission (both discounts, or per-line only).
    can_give_invoice_discount?: boolean;
    max_discount_percent?: number;
    can_sell_over_credit_limit?: boolean;
    can_collect_cash?: boolean;
    [key: string]: any;
  };
  metadata?: Record<string, any>;
}

export interface UpsertDeliveryRepPayload {
  name: string;
  phone?: string;
  fullName?: string;
  nationalId?: string;
  address?: string;
  vehiclePlate?: string;
  pinCode?: string;
  repType?: 'delivery' | 'van' | 'both';
  isVanRep?: boolean;
  isActive?: boolean;
  branchId?: number | null;
  permissions?: {
    can_edit_routes?: boolean;
    can_add_customers?: boolean;
    require_gps_on_visit?: boolean;
    can_give_discount?: boolean;
    // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the invoice-discount
    // channel permission (both discounts, or per-line only).
    can_give_invoice_discount?: boolean;
    max_discount_percent?: number;
    can_sell_over_credit_limit?: boolean;
    can_collect_cash?: boolean;
    [key: string]: any;
  };
  metadata?: Record<string, any>;
}

export interface SettleOrderPayload {
  signatureDataUrl?: string;
  proofPhotoUrl?: string;
  gpsLat?: number;
  gpsLng?: number;
  notes?: string;
  /** Cash the rep actually handed over, counted by the cashier. When omitted the book cash due is settled, as before. */
  countedCashAmount?: number;
}

export interface DeliveryOrder {
  id: number;
  docNo: string;
  total: number;
  /** Remaining cash due for this order (deliverySettlementBasis net of
   * prior returns), attached by listOrders / driverListOrders.
   * Optional: other endpoints sharing this type do not attach it.
   * The pending badge sums this field, never the raw invoice total. */
  remainingAmount?: number;
  deliveryFee?: number;
  deliveryFeeMode?: string | null;
  customerName: string;
  customerPhone?: string | null;
  customerAddress?: string | null;
  orderType: string;
  deliveryRepId: number | null;
  deliveryRepName?: string;
  deliveryStatus: string | null;
  deliverySignature?: string | null;
  deliveryPhotoUrl?: string | null;
  deliveryGpsLat?: number | null;
  deliveryGpsLng?: number | null;
  deliveryNotes?: string | null;
  collectionStatus: string | null;
  settledAt: string | null;
  settledByName?: string;
  createdByName?: string;
  createdAt: string;
}

export interface DeliveryRepSummary {
  totalOrders: number;
  totalAmount: number;
  collectedAmount: number;
  pendingAmount: number;
}

export interface RepLifetimeReport {
  rep: { id: number; name: string };
  lifetime: {
    salesCount: number; salesTotal: number; invoiceDiscountsTotal: number; lineDiscountsTotal: number;
    discountsTotal: number; taxTotal: number; paidTotal: number; collectionsCount: number; collectionsTotal: number;
    returnsCount: number; returnsTotal: number; discountedInvoicesCount: number; discountedInvoicesTotal: number;
  };
  today: { businessDay: string; salesCount: number; salesTotal: number; collectionsTotal: number; returnsTotal: number };
  currentTarget: { periodMonth: string; targetAmount: number; collectionTarget: number | null; visitsTarget: number | null; actualSalesMtd: number; actualCollectionsMtd: number } | null;
  targetsHistory: Array<{ periodMonth: string; targetAmount: number; collectionTarget: number | null; visitsTarget: number | null }>;
  dueByDay: Array<{ businessDay: string; cashSales: number; collections: number; refunds: number; due: number }>;
  totalDue: number;
}

function unwrapArray<T>(raw: unknown, key: string): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === 'object' && key in raw) return (raw as Record<string, unknown>)[key] as T[];
  return [];
}

export const deliveryRepsApi = {
  list: async (): Promise<DeliveryRep[]> =>
    unwrapArray<DeliveryRep>(await http<DeliveryRep[] | { deliveryReps: DeliveryRep[] }>('/api/delivery-reps'), 'deliveryReps'),

  // F12: the id of the rep row linked to the signed-in user (by phone
  // match), or null when the user is not a linked rep. The POS uses
  // it to hide the product editor from a rep.
  linkedMe: async (): Promise<{ linkedRepId: number | null }> =>
    http<{ linkedRepId: number | null }>('/api/delivery-reps/linked-me'),

  create: async (data: UpsertDeliveryRepPayload): Promise<DeliveryRep> =>
    http<DeliveryRep>('/api/delivery-reps', { method: 'POST', body: JSON.stringify(data) }),

  update: async (id: number, data: UpsertDeliveryRepPayload): Promise<DeliveryRep> =>
    http<DeliveryRep>(`/api/delivery-reps/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  remove: async (id: number): Promise<unknown> =>
    http(`/api/delivery-reps/${id}`, { method: 'DELETE' }),

  listOrders: async (repId: number, params?: { dateFrom?: string; dateTo?: string; status?: string; discountedOnly?: boolean }): Promise<DeliveryOrder[]> => {
    const searchParams = new URLSearchParams();
    if (params?.dateFrom) searchParams.set('dateFrom', params.dateFrom);
    if (params?.dateTo) searchParams.set('dateTo', params.dateTo);
    if (params?.status) searchParams.set('status', params.status);
    // INV-VAN-PROFIT-REP-REPORTING: discounted-invoices-only.
    if (params?.discountedOnly) searchParams.set('discountedOnly', 'true');
    const qs = searchParams.toString();
    return unwrapArray<DeliveryOrder>(await http<DeliveryOrder[] | { orders: DeliveryOrder[] }>(`/api/delivery-reps/${repId}/orders${qs ? `?${qs}` : ''}`), 'orders');
  },

  settleOrder: async (saleId: number, payload?: SettleOrderPayload, idempotencyKey?: string): Promise<unknown> =>
    http(`/api/delivery-reps/settle/${saleId}`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
      headers: buildIdempotencyHeaders(idempotencyKey),
    }),

  settleAllOrders: async (repId: number, expectedAmount: number, idempotencyKey?: string): Promise<unknown> =>
    http(`/api/delivery-reps/${repId}/settle-all`, {
      method: 'POST',
      body: JSON.stringify({ expectedAmount }),
      headers: buildIdempotencyHeaders(idempotencyKey),
    }),

  listSettlements: async (repId: number, params?: { dateFrom?: string; dateTo?: string }): Promise<any[]> => {
    const searchParams = new URLSearchParams();
    if (params?.dateFrom) searchParams.set('dateFrom', params.dateFrom);
    if (params?.dateTo) searchParams.set('dateTo', params.dateTo);
    const qs = searchParams.toString();
    return unwrapArray<any>(await http<any[] | { settlements: any[] }>(`/api/delivery-reps/${repId}/settlements${qs ? `?${qs}` : ''}`), 'settlements');
  },

  getKPIs: async (repId: number): Promise<{ totalOrders: number; successfulOrders: number; returnedOrders: number; successRate: number; averageDelayHours: number; averageDelayMins?: number; rating: number }> => {
    const res = await http<{ kpis: any }>(`/api/delivery-reps/${repId}/kpi`);
    return res.kpis;
  },

  getSummary: async (repId: number): Promise<DeliveryRepSummary> => {
    const res = await http<{ summary: DeliveryRepSummary }>(`/api/delivery-reps/${repId}/summary`);
    return res.summary;
  },

  // INV-VAN-PROFIT-REP-REPORTING: unified rep lifetime report.
  getLifetimeReport: async (repId: number): Promise<RepLifetimeReport> => {
    const res = await http<{ ok: boolean } & RepLifetimeReport>(`/api/delivery-reps/${repId}/lifetime-report`);
    return res as RepLifetimeReport;
  },

  listVehicles: async (): Promise<Array<{ id: number; plateNumber: string; modelName?: string }>> => {
    try {
      const res = await http<{ ok: boolean; vehicles: Array<{ id: number; plateNumber: string; modelName?: string }> }>('/api/van-sales/admin/vehicles');
      return res?.vehicles || [];
    } catch {
      return [];
    }
  },

  dispatchOrders: (payload: { repId: number; saleIds?: number[]; onlineOrderIds?: number[]; notes?: string }) =>
    http<{
      success: boolean;
      repId: number;
      repName: string;
      dispatchedCount: number;
      notifications: Array<{ recipientPhone: string; orderNumber: string; text: string }>;
      message: string;
    }>('/api/delivery-reps/dispatch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  setCustomerRouteSchedule: async (
    customerId: number,
    payload: CustomerRouteSchedulePayload,
  ) => {
    // INV-VAN-DTO-CALLER-PAYLOAD: the route-schedule edit modal passes
    // its whole form object (including customerId) as the body, but the
    // id is a URL param and SetCustomerRouteScheduleDto rejects a
    // customerId body field — strip it here so every caller is fixed at
    // the boundary instead of one call site.
    const { customerId: _ignoredCustomerId, ...body } = payload as typeof payload & { customerId?: number };
    void _ignoredCustomerId;
    return http(`/api/van-sales/admin/customers/${customerId}/route-schedule`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
};

export interface CustomerRouteSchedulePayload {
  route?: string;
  routeSequence?: number;
  visitDays?: string[];
  customerCode?: string;
  locationUrl?: string;
  assignedRepId?: number | null;
  assignedRepIds?: number[];
  assignedRepName?: string;
  repSchedules?: Array<{ repId: number; repName?: string; days: string[] }>;
}

export interface DriverPortalUser {
  id: number;
  name: string;
  fullName?: string | null;
  phone?: string | null;
  vehiclePlate?: string | null;
  tenantId: string;
  tenantName?: string;
  isVanRep?: boolean;
  vanLocationId?: number | null;
  // INV-VAN-GPS-FLAG-OFF-VISIT: the backend login response already sends
  // the rep's permissions object; the portal type dropped it, so the
  // customer-pick GPS gate never saw the admin's require_gps_on_visit
  // toggle. INV-VAN-CHECKOUT-DISCOUNT-PERMISSION: can_give_discount is
  // surfaced the same way — the checkout modal must hide its discount
  // section when the flag is off (the server refuses the submit anyway).
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: can_give_invoice_discount
  // is surfaced the same way — the checkout modal must hide its
  // invoice-discount section when the flag is off.
  permissions?: {
    require_gps_on_visit?: boolean;
    can_give_discount?: boolean;
    can_give_invoice_discount?: boolean;
  };
}

// Legacy supervisor-PIN purge on every successful driver login (and
// PIN change): an older build may have stored a supervisor PIN in
// the offline outbox/localStorage. Dynamic import keeps the offline
// module out of this shared API's static graph.
function purgeLegacySupervisorPinsOnLogin(): void {
  void import('@/features/delivery-reps/offline/van-offline-outbox')
    .then((m) => m.purgeLegacySupervisorPins())
    .catch(() => undefined);
}

export const driverPortalApi = {
  // INV-DRIVER-PIN-FIRST-LOGIN-CHANGE: whether the stored session is still
  // on the default PIN. Persisted beside the token (localStorage, via
  // driver-session-storage) so a rep who closes the page on the
  // forced-change screen is forced again on return, instead of walking
  // straight into the portal from the stored session.
  getStoredMustChangePin: (): boolean => getStoredDriverMustChangePin(),

  // The PIN is never stored on the device in any form, so there is no
  // offline PIN login: a login always verifies against the server, and
  // the returned session (token + rep + must-change flag) is persisted
  // on the device through driver-session-storage (owner decision
  // 2026-12-23: close + reopen offline stays logged in). Any legacy
  // plaintext-PIN auth cache is purged before the attempt.
  login: async (
    phone: string,
    pinCode: string,
    companyCode?: string,
  ): Promise<{
    token: string;
    rep: DriverPortalUser;
    mustChangePin?: boolean;
    // Device-clock skew check fields from the server.
    serverTime?: string;
    timezone?: string;
    clockSkewMinutes?: number | null;
  }> => {
    const cleanPhone = phone.trim();
    const cleanPin = pinCode.trim();
    purgeLegacyDriverLocalStorage();

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new Error('أنت غير متصل بالإنترنت حالياً. تسجيل الدخول يتطلب اتصالاً بالخادم للتحقق من رمز الدخول.');
    }

    const res = await http<{
      token: string;
      rep: DriverPortalUser;
      mustChangePin?: boolean;
      serverTime?: string;
      timezone?: string;
      clockSkewMinutes?: number | null;
    }>('/api/driver-portal/login', {
      method: 'POST',
      // deviceTime lets the server measure phone-clock skew and
      // return the offset anchor (warn + radar, never a refusal).
      body: JSON.stringify({
        phone: cleanPhone,
        pinCode: cleanPin,
        deviceTime: new Date().toISOString(),
        ...(companyCode ? { companyCode } : {}),
      }),
    });
    if (res?.token) {
      storeDriverSession({ token: res.token, rep: res.rep, mustChangePin: res.mustChangePin === true });
    }
    purgeLegacySupervisorPinsOnLogin();
    return res;
  },

  // INV-DRIVER-PIN-FIRST-LOGIN-CHANGE: the only portal call allowed while
  // the rep still uses the default PIN. Owner decision 2026-12-23: a PIN
  // change wipes the persisted session exactly like a manual logout —
  // the rotated token in the response is NOT stored, and the rep logs
  // in again with the new PIN. Neither PIN is written to any storage.
  changePin: async (payload: { currentPin: string; newPin: string }): Promise<{ token: string; rep: DriverPortalUser; mustChangePin: boolean }> => {
    const token = getStoredDriverToken();
    const res = await http<{ token: string; rep: DriverPortalUser; mustChangePin: boolean }>('/api/driver-portal/change-pin', {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    clearDriverSessionStorage();
    purgeLegacySupervisorPinsOnLogin();
    return res;
  },

  getStoredSession: (): { token: string; rep: DriverPortalUser } | null => {
    return getStoredDriverSession() as { token: string; rep: DriverPortalUser } | null;
  },

  // INV-VAN-REP-PERMISSIONS-RELOAD: the stored rep snapshot (including
  // rep.permissions) is written once at login, so a permission granted
  // afterwards — the per-line discount flag, the invoice-discount flag,
  // or the visit GPS flag — stays invisible in the portal until the rep
  // logs out and back in, and the checkout hides the discount field even
  // though the server would accept the discount. The reload asks
  // GET /api/driver-portal/profile with the CURRENT session token (the
  // PIN is never stored, so it can never be replayed) and stores the
  // server's current rep snapshot in the persisted session. The reload is
  // silent and never throws: offline, a missing stored session, a 401,
  // or any other failure returns null and leaves the stored session
  // untouched — the portal stays usable and the next open retries.
  refreshStoredSession: async (): Promise<{ token: string; rep: DriverPortalUser } | null> => {
    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return null;
      const stored = driverPortalApi.getStoredSession();
      if (!stored) return null;
      const res = await http<{ ok: boolean; rep?: DriverPortalUser; token?: string }>('/api/driver-portal/profile', {
        headers: { Authorization: `Bearer ${stored.token}` },
      });
      if (!res?.rep || res.rep.id !== stored.rep.id) return null;
      // Sliding session renewal: when the server issues a fresh 24h token
      // alongside the live profile (active rep, PIN unchanged, tenant active),
      // persist it so daily reps are never unexpectedly logged out mid-shift.
      if (typeof res.token === 'string' && res.token.trim().length > 0) {
        storeDriverSession({
          token: res.token,
          rep: res.rep,
          mustChangePin: getStoredDriverMustChangePin(),
        });
        return { token: res.token, rep: res.rep };
      }
      updateStoredDriverRep(res.rep);
      return { token: stored.token, rep: res.rep };
    } catch {
      return null;
    }
  },

  // Logout wipes every zs_driver_portal_* key from local+session
  // storage and the rep's session data (active visit, last phone,
  // last company) immediately. Deliberate exception: unsynced offline
  // money queues (van outbox, driver settlement queues) are preserved
  // scope-keyed — deleting unposted sales/settlements would be silent
  // money loss. The legacy purge also strips any token/PIN copies an
  // older build left in IndexedDB meta rows.
  logout: () => {
    clearDriverSessionStorage();
    purgeLegacySupervisorPinsOnLogin();
  },

  getOrders: async (status?: string): Promise<DeliveryOrder[]> => {
    const token = getStoredDriverToken();
    const query = status ? `?status=${status}` : '';
    const res = await http<{ ok: boolean; orders: DeliveryOrder[] }>(`/api/driver-portal/orders${query}`, {
      headers: { Authorization: `Bearer ${token || ''}` },
    });
    return res.orders || [];
  },

  settleOrder: async (saleId: number, payload?: SettleOrderPayload, idempotencyKey?: string): Promise<{ ok: boolean }> => {
    const token = getStoredDriverToken();
    return http<{ ok: boolean }>(`/api/driver-portal/orders/${saleId}/settle`, {
      method: 'POST',
      headers: buildIdempotencyHeaders(idempotencyKey, { Authorization: `Bearer ${token || ''}` }),
      body: JSON.stringify(payload || {}),
    });
  },
};

