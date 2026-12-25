import { http, ApiError, type HttpRequestInit } from '@/lib/http';
import { generateIdempotencyKey } from '@/lib/idempotency';
import { unwrapArray, unwrapByKey, unwrapEntity } from '@/lib/api/contracts';
import type { AppSettings, Branch, Customer, Location, Product, Sale } from '@/types/domain';
import type { HeldPosDraft } from '@/features/pos/hooks/usePosWorkspace';
import {
  getOfflineQuickCustomers,
  getPosBootSnapshotAsync,
  getPosBootSnapshotSync,
  savePosBootSnapshot,
} from '@/features/pos/lib/pos-offline-vault';
import {
  dispatchPosSecurityAuditEvent,
  flushPosSecurityAuditQueue,
  type PosSecurityAuditPayload,
} from '@/features/pos/lib/pos-security-audit-queue';
import { isFastOfflineMode } from '@/lib/network-circuit-breaker';
import {
  isCloudBrowserWanOffline,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';

const POS_INTERACTIVE_SALE_TIMEOUT_MS = 4_500;
const POS_READ_BOOT_TIMEOUT_MS = 4_000;

function isStrictlyOfflineNow(): boolean {
  if (isElectronOrSelfContainedDesktop()) {
    return false;
  }
  return isCloudBrowserWanOffline() || isFastOfflineMode();
}

function isOfflineReadFallbackError(error: unknown): boolean {
  if (isElectronOrSelfContainedDesktop()) {
    return false;
  }
  if (isStrictlyOfflineNow()) return true;
  const err = error as { status?: number; code?: string } | null;
  if (!err) return false;
  return (
    err.status === 0 ||
    err.status === 408 ||
    err.status === 502 ||
    err.status === 503 ||
    err.status === 504 ||
    err.code === 'network_error' ||
    err.code === 'timeout'
  );
}

type SaleMutationEnvelope = { ok?: boolean; sale?: Sale; saleId?: number };
type PosLookupParams = {
  q?: string;
  barcode?: string;
  branchId?: string;
  locationId?: string;
  limit?: number;
  view?: 'offers' | string;
  fullCatalog?: boolean;
  categoryId?: string | number;
};

export interface PosCustomerSummary {
  customerId: string;
  balance: number;
  creditLimit: number;
  remainingCredit: number | null;
  storeCreditBalance: number;
  loyaltyPoints?: number;
  customerType: string;
  lastSaleAt: string | null;
  totalSalesAmount: number;
  invoiceCount: number;
  averageInvoice: number;
  returnCount: number;
}

export interface PosCustomerDeliveryProfileItem {
  id: number;
  productId: string;
  name: string;
  qty: number;
  unitPrice: number;
  lineTotal: number;
  unitName: string;
  unitMultiplier: number;
  modifiers?: any[];
  notes?: string;
}

export interface PosCustomerDeliveryProfileOrder {
  id: number;
  docNo: string;
  total: number;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  orderType: string;
  customerAddress: string;
  note: string;
  createdAt: string;
  branchName?: string;
  items: PosCustomerDeliveryProfileItem[];
}

export interface PosCustomerDeliveryProfile {
  found: boolean;
  isExactMatch?: boolean;
  isMultipleMatches?: boolean;
  query?: string;
  phone?: string;
  customer?: {
    id: string;
    name: string;
    phone: string;
    address: string;
    customerType: string;
    balance: number;
    creditLimit: number;
    storeCreditBalance: number;
    loyaltyPoints: number;
    companyName: string;
    taxNumber: string;
    notes: string;
    preferences: string;
  };
  matchedCustomers?: Array<{
    id: string;
    name: string;
    phone: string;
    address: string;
    customerType: string;
    balance: number;
    loyaltyPoints: number;
  }>;
  addresses: string[];
  recentOrders: PosCustomerDeliveryProfileOrder[];
  stats?: {
    totalSalesAmount: number;
    invoiceCount: number;
    averageInvoice: number;
    lastSaleAt: string | null;
  };
}

function shouldRetrySaleWithFallback(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  if (error.status !== 400) return false;
  const message = String(error.message || '').trim();
  return !message || message === 'البيانات المرسلة غير صحيحة.' || message === 'تعذر تنفيذ العملية المطلوبة.';
}

async function postSale(
  payload: unknown,
  headers?: Record<string, string>,
  requestOptions?: Pick<HttpRequestInit, 'timeoutMs' | 'treatTimeoutAsOffline'>,
) {
  const isDesktop = isElectronOrSelfContainedDesktop();
  const result = await http<Sale | SaleMutationEnvelope>('/api/sales', {
    method: 'POST',
    body: JSON.stringify(payload),
    headers,
    timeoutMs: requestOptions?.timeoutMs ?? (isDesktop ? undefined : POS_INTERACTIVE_SALE_TIMEOUT_MS),
    treatTimeoutAsOffline: requestOptions?.treatTimeoutAsOffline ?? !isDesktop,
    // The cashier is never held in a deploy retry: a maintenance 503
    // fails fast into the POS offline queue, which replays the sale
    // after the deploy window closes.
    deployRetryBudgetMs: 0,
  });
  if ('saleId' in result && result.saleId && !result.sale) {
    // The idempotency interceptor replays the committed operation reference.
    // Fetch the original posted invoice so retries have the same response shape.
    return unwrapEntity<Sale>(await http<Sale | { sale: Sale }>(`/api/sales/${result.saleId}`), 'sale');
  }
  return unwrapEntity<Sale>(result, 'sale');
}

function buildPosLookupPath(params: PosLookupParams = {}) {
  const searchParams = new URLSearchParams();
  const q = String(params.q || '').trim();
  const barcode = String(params.barcode || '').trim();
  const branchId = String(params.branchId || '').trim();
  const locationId = String(params.locationId || '').trim();
  const limit = Number(params.limit || 0);
  const view = String(params.view || '').trim();
  const categoryId = String(params.categoryId ?? '').trim();

  if (q) searchParams.set('q', q);
  if (barcode) searchParams.set('barcode', barcode);
  if (branchId) searchParams.set('branchId', branchId);
  if (locationId) searchParams.set('locationId', locationId);
  if (limit > 0) searchParams.set('limit', String(limit));
  if (view) searchParams.set('view', view);
  if (params.fullCatalog) searchParams.set('fullCatalog', 'true');
  if (categoryId) searchParams.set('categoryId', categoryId);

  const query = searchParams.toString();
  return `/api/catalog/pos-products${query ? `?${query}` : ''}`;
}

export const posApi = {
  getSaleForExchange: (id: number) => http<{ sale: {
    id: string; docNo?: string; customerId: string; customerName?: string; customerPhone?: string;
    branchId: string; status: string; paymentChannel?: string;
    total: number; paidAmount: number; storeCreditUsed: number;
    items: Array<{ id: string; productId: string; name: string; qty: number;
      total: number; netLineTotal: number | null; allocatedTax: number | null; serials: string[] }>;
  } }>(`/api/sales/${id}`),
  getCatalogVersion: () => http<{ version: string; totalCount: number; lastUpdatedAt: string }>('/api/catalog/pos-products/version'),
  lookupProducts: async (params: PosLookupParams = {}) => {
    const isDesktop = isElectronOrSelfContainedDesktop();
    return unwrapArray<Product>(
      await http<Product[] | { products: Product[] }>(buildPosLookupPath(params), {
        timeoutMs: params.fullCatalog ? 30_000 : (isDesktop ? undefined : POS_READ_BOOT_TIMEOUT_MS),
        treatTimeoutAsOffline: !isDesktop && !params.fullCatalog,
      }),
      'products',
    );
  },
  customers: async (params?: { search?: string; limit?: number; recentIds?: string[] }) => {
    const resolveOfflineCustomers = async () => {
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      const combined = [...getOfflineQuickCustomers(), ...(snapshot?.customers || [])];
      const term = String(params?.search || '').trim().toLowerCase();
      const filtered = term
        ? combined.filter((c) =>
            String(c.name || '').toLowerCase().includes(term) ||
            String((c as { phone?: string }).phone || '').toLowerCase().includes(term),
          )
        : combined;
      return params?.limit ? filtered.slice(0, params.limit) : filtered;
    };
    if (isStrictlyOfflineNow()) {
      return resolveOfflineCustomers();
    }
    const searchParams = new URLSearchParams();
    if (params?.search) searchParams.set('search', params.search);
    if (params?.limit) searchParams.set('limit', String(params.limit));
    if (params?.recentIds?.length) searchParams.set('recentIds', params.recentIds.join(','));
    const query = searchParams.toString();
    const isDesktop = isElectronOrSelfContainedDesktop();
    try {
      const online = unwrapArray<Customer>(
        await http<Customer[] | { customers: Customer[] }>(`/api/customers${query ? `?${query}` : ''}`, {
          timeoutMs: isDesktop ? undefined : POS_READ_BOOT_TIMEOUT_MS,
          treatTimeoutAsOffline: !isDesktop,
        }),
        'customers',
      );
      if (!params?.search && !isDesktop) {
        void savePosBootSnapshot({ customers: online });
      }
      if (isDesktop) {
        return online;
      }
      const localQuick = getOfflineQuickCustomers();
      return localQuick.length > 0 ? [...localQuick, ...online] : online;
    } catch (error) {
      if (!isOfflineReadFallbackError(error)) throw error;
      return resolveOfflineCustomers();
    }
  },
  customerPosSummary: (customerId: string) => http<PosCustomerSummary>(`/api/customers/${customerId}/pos-summary`),
  customerDeliveryLookup: (phone: string) => http<PosCustomerDeliveryProfile>(`/api/customers/delivery-lookup?phone=${encodeURIComponent(phone)}`),
  customerDeliveryProfile: (customerId: string | number) => http<PosCustomerDeliveryProfile>(`/api/customers/${customerId}/delivery-profile`),
  addCustomerAddress: (customerId: string | number, address: string) =>
    http<{ ok: boolean; addresses: string[] }>(`/api/customers/${customerId}/addresses`, {
      method: 'POST',
      body: JSON.stringify({ address }),
    }),
  deleteCustomerAddress: (customerId: string | number, address: string) =>
    http<{ ok: boolean; addresses: string[] }>(`/api/customers/${customerId}/addresses`, {
      method: 'DELETE',
      body: JSON.stringify({ address }),
    }),
  settings: async () => {
    const isDesktop = isElectronOrSelfContainedDesktop();
    if (isStrictlyOfflineNow()) {
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      if (snapshot?.settings) return snapshot.settings;
    }
    try {
      const settings = unwrapByKey<AppSettings>(
        await http<AppSettings | { settings: AppSettings }>('/api/settings', {
          timeoutMs: isDesktop ? undefined : POS_READ_BOOT_TIMEOUT_MS,
          treatTimeoutAsOffline: !isDesktop,
        }),
        'settings',
        {} as AppSettings,
      );
      if (!isDesktop) {
        void savePosBootSnapshot({ settings });
      }
      return settings;
    } catch (error) {
      if (!isOfflineReadFallbackError(error)) throw error;
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      if (snapshot?.settings) return snapshot.settings;
      throw error;
    }
  },
  branches: async () => {
    const isDesktop = isElectronOrSelfContainedDesktop();
    if (isStrictlyOfflineNow()) {
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      if (snapshot && (snapshot.hasBranches || snapshot.branches?.length)) return snapshot.branches;
    }
    try {
      const branches = unwrapArray<Branch>(
        await http<Branch[] | { branches: Branch[] }>('/api/branches', {
          timeoutMs: isDesktop ? undefined : POS_READ_BOOT_TIMEOUT_MS,
          treatTimeoutAsOffline: !isDesktop,
        }),
        'branches',
      );
      if (!isDesktop) {
        void savePosBootSnapshot({ branches });
      }
      return branches;
    } catch (error) {
      if (!isOfflineReadFallbackError(error)) throw error;
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      if (snapshot && (snapshot.hasBranches || snapshot.branches?.length)) return snapshot.branches;
      throw error;
    }
  },
  locations: async () => {
    const isDesktop = isElectronOrSelfContainedDesktop();
    if (isStrictlyOfflineNow()) {
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      if (snapshot && (snapshot.hasLocations || snapshot.locations?.length)) return snapshot.locations;
    }
    try {
      const locations = unwrapArray<Location>(
        await http<Location[] | { locations: Location[] }>('/api/locations', {
          timeoutMs: isDesktop ? undefined : POS_READ_BOOT_TIMEOUT_MS,
          treatTimeoutAsOffline: !isDesktop,
        }),
        'locations',
      );
      if (!isDesktop) {
        void savePosBootSnapshot({ locations });
      }
      return locations;
    } catch (error) {
      if (!isOfflineReadFallbackError(error)) throw error;
      const snapshot = getPosBootSnapshotSync() || (await getPosBootSnapshotAsync());
      if (snapshot && (snapshot.hasLocations || snapshot.locations?.length)) return snapshot.locations;
      throw error;
    }
  },
  authorizeDiscountOverride: async (secret: string) => http('/api/sales/discount-authorization', { method: 'POST', body: JSON.stringify({ secret }) }),
  listPriceLists: async () => {
    const res = await http<{ data: Array<{ id: number; name: string; is_default?: boolean; is_active?: boolean }> }>(
      '/api/sales/price-lists',
      { timeoutMs: POS_READ_BOOT_TIMEOUT_MS, treatTimeoutAsOffline: false },
    );
    return Array.isArray(res?.data) ? res.data : [];
  },
  calculatePriceListPrice: async (payload: {
    customerId?: number | null;
    productId: number;
    quantity: number;
    basePrice: number;
    paymentTerms?: 'cash' | 'credit';
  }) => {
    const res = await http<{
      data: {
        effectivePrice: number;
        discountPercent: number;
        appliedRule: string;
        priceListId: number | null;
        priceListName?: string;
      };
    }>('/api/sales/price-lists/calculate', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: POS_READ_BOOT_TIMEOUT_MS,
      treatTimeoutAsOffline: false,
    });
    return res.data;
  },
  logSecurityEvent: async (payload: PosSecurityAuditPayload) =>
    dispatchPosSecurityAuditEvent(payload, (body) =>
      http('/api/sales/pos-audit-event', { method: 'POST', body: JSON.stringify(body) }),
    ),
  flushSecurityAuditQueue: async () =>
    flushPosSecurityAuditQueue((body) =>
      http('/api/sales/pos-audit-event', { method: 'POST', body: JSON.stringify(body) }),
    ),
  recordReceiptReprint: async (saleId: number | string) =>
    http<{ ok: boolean; saleId: number; docNo: string; reprintCount: number }>(
      `/api/sales/${encodeURIComponent(String(saleId))}/reprint-audit`,
      { method: 'POST' },
    ),
  createSale: async (
    payload: unknown,
    legacyPayload?: unknown,
    headers?: Record<string, string>,
    requestOptions?: Pick<HttpRequestInit, 'timeoutMs' | 'treatTimeoutAsOffline'>,
  ) => {
    const callerKeyed = Boolean(headers?.['x-idempotency-key']);
    const effectiveHeaders = callerKeyed
      ? headers
      : { ...(headers || {}), 'x-idempotency-key': generateIdempotencyKey() };
    try {
      return await postSale(payload, effectiveHeaders, requestOptions);
    } catch (error) {
      // A caller-keyed checkout may already be committed even when the
      // response is lost; changing payload or key would bypass server
      // idempotency. A generated key only falls back on a definite
      // validation refusal, with a fresh key for the changed payload.
      if (callerKeyed) throw error;
      if (!legacyPayload || !shouldRetrySaleWithFallback(error)) throw error;
      return await postSale(
        legacyPayload,
        { ...(headers || {}), 'x-idempotency-key': generateIdempotencyKey() },
        requestOptions,
      );
    }
  },
  // Resolves what actually happened to a previously submitted sale for a given idempotency key.
  // Used by the offline sync recovery path so a stale reservation is never resubmitted blindly.
  getSaleOperationStatus: async (idempotencyKey: string) =>
    http<{ status: string; documentId?: string | null; response?: unknown; errorCode?: string; retryAfterMs?: number }>(
      `/api/operations/${encodeURIComponent('POST:/api/sales')}/${encodeURIComponent(idempotencyKey)}/status`,
    ),
  resetFailedSaleOperation: async (idempotencyKey: string) =>
    http<{ reset: boolean }>(
      `/api/operations/${encodeURIComponent('POST:/api/sales')}/${encodeURIComponent(idempotencyKey)}/reset-failed`,
      { method: 'POST' },
    ),
  // INV-OFFLINE-PROVISIONAL-SHIFT-CONFLICT-IDEMPOTENCY: the
  // provisional-shift open is idempotent under x-idempotency-key:
  // shift.id (operation type POST:/api/cashier-shifts/open). A
  // first attempt that failed records a 'failed' reservation,
  // which replays its stored failure on retry — so the sync
  // checks the status and resets a confirmed-failed row (audited,
  // owned — R3) before retrying, exactly like offline sales.
  getShiftOperationStatus: async (idempotencyKey: string) =>
    http<{ status: string; documentId?: string | null; response?: unknown; errorCode?: string; retryAfterMs?: number }>(
      `/api/operations/${encodeURIComponent('POST:/api/cashier-shifts/open')}/${encodeURIComponent(idempotencyKey)}/status`,
    ),
  resetFailedShiftOperation: async (idempotencyKey: string) =>
    http<{ reset: boolean }>(
      `/api/operations/${encodeURIComponent('POST:/api/cashier-shifts/open')}/${encodeURIComponent(idempotencyKey)}/reset-failed`,
      { method: 'POST' },
    ),
  listHeldDrafts: async () => unwrapArray<HeldPosDraft>(await http<HeldPosDraft[] | { heldSales: HeldPosDraft[] }>('/api/held-sales'), 'heldSales'),
  saveHeldDraft: async (payload: unknown) => unwrapEntity<HeldPosDraft>(await http<HeldPosDraft | { draft: HeldPosDraft }>('/api/held-sales', { method: 'POST', body: JSON.stringify(payload) }), 'draft'),
  deleteHeldDraft: async (input: string | { draftId: string; recalled?: boolean }) => {
    const draftId = typeof input === 'string' ? input : input.draftId;
    const recalled = typeof input === 'object' && input?.recalled === true;
    const suffix = recalled ? '?reason=recalled' : '';
    return http(`/api/held-sales/${encodeURIComponent(String(draftId))}${suffix}`, { method: 'DELETE' });
  },
  clearHeldDrafts: async () => http('/api/held-sales', { method: 'DELETE' }),
  listTerminals: async () => http<{ success: boolean; data: any[] }>('/api/sales/pos/terminals'),
  initiateTerminalCharge: async (payload: { terminalId?: string; amount: number; currency?: string; invoiceReference?: string }) =>
    http<{ success: boolean; data: any }>('/api/sales/pos/terminals/charge', { method: 'POST', body: JSON.stringify(payload) }),
  checkTerminalStatus: async (transactionId: string) =>
    http<{ success: boolean; data: any }>(`/api/sales/pos/terminals/status/${encodeURIComponent(transactionId)}`),
  cancelTerminalCharge: async (transactionId: string) =>
    http<{ success: boolean; data: any }>(`/api/sales/pos/terminals/cancel/${encodeURIComponent(transactionId)}`, { method: 'POST' }),
  testTerminalConnection: async (payload: { ip?: string; port?: number; provider?: string }) =>
    http<{
      success: boolean;
      data: {
        reachable: boolean;
        pingSucceeded: boolean;
        portOpen: boolean;
        ip: string;
        port: number;
        latencyMs?: number;
        message: string;
        details?: string;
        provider?: string;
      };
    }>('/api/sales/pos/terminals/test-connection', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
