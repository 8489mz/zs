import { ApiError, getElectronSessionFallback, http, resolveRequestUrl } from '@/lib/http';
import type { TenantImportReport, TenantPackagePreviewReport } from '@/shared/api/settings.api';
import type { RemoteSeasonalThemeValue, SeasonalThemeRemoteConfig } from '@/lib/seasonal-theme';

// Long-running tenant lifecycle mutations (deleteTenant / wipeTenantData / seedTenantDemo)
// match the backend transaction-scoped statement_timeout of 180s so large tenants never trip
// the default 30s browser fetch abort (HTTP 499) while the server is still committing cleanly.
const TENANT_LIFECYCLE_TIMEOUT_MS = 180_000;

export interface SaasDiagnosticRow {
  id: number;
  clientName: string;
  clientIdentifier: string;
  appVersion: string;
  logPeriod: string;
  errorCount500: number;
  errorSummary?: {
    totalDetected?: number;
    samples?: string[];
  };
  fileSizeBytes: number;
  uploadedAt: string;
}

export interface SaasDiagnosticsListResponse {
  data: SaasDiagnosticRow[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export type SaasTenantStatus = 'trial' | 'active' | 'expired' | 'suspended' | string;

// P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): one super-admin per-tenant
// feature override as returned by getTenantById (granted true = grant,
// false = hide). No row for a feature means the profile default applies.
export type TenantFeatureOverride = {
  featureCode: string;
  granted: boolean;
  reason?: string | null;
};

export type SaasTenantRow = {
  id: string;
  slug: string;
  businessName: string;
  ownerName: string;
  ownerPhone: string;
  ownerEmail: string;
  activityType: string;
  status: SaasTenantStatus;
  trialStartsAt: string | null;
  trialEndsAt: string | null;
  activatedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  trialDaysRemaining: number | null;
  usersCount: number;
  activeUsersCount: number;
  ownerLocked: boolean;
  ownerIsActive: boolean;
  ownerUsername: string;
  planName: string | null;
  planId: string | null;
  extraFeatures: string[];
  featureOverrides?: TenantFeatureOverride[];
  subscriptionStatus: string | null;
  subscriptionEndDate: string | null;
  graceEndDate: string | null;
  lastLoginAt?: string | null;
  lastSeenAt?: string | null;
  isPlatform?: boolean;
  archived?: boolean;
  archivedAt?: string | null;
  purgeAfter?: string | null;
};

export type TenantTimelineEvent = {
  id: number;
  action: string;
  details: string;
  actorName: string;
  createdAt: string;
};

export interface SaasPlan {
  id: number;
  code: string;
  name: string;
  price: number;
  currency: string;
  billing_period_months: number;
  max_users: number | null;
  max_branches: number | null;
  feature_plan_id: string | null;
  feature_plan_name?: string;
  subscribers_count?: number;
  is_active: boolean;
  features?: string[];
  created_at: string;
  updated_at: string;
};

export type CreateTrialTenantPayload = {
  slug: string;
  businessName: string;
  branchName?: string;
  ownerName: string;
  ownerPhone: string;
  ownerEmail?: string;
  activityType?: string;
  businessIndustry?: string;
  username: string;
  password?: string;
  days?: number;
  source?: string;
  campaign?: string;
  notes?: string;
  featurePlanId?: string;
  saasPlanId?: number;
};

export type RecordPaymentPayload = {
  amount: number;
  currency: string;
  method: string;
  reference?: string;
  notes?: string;
  date?: string;
};

export const saasAdminApi = {
  tenants: (query?: { status?: string; search?: string }) => {
    const search = new URLSearchParams();
    if (query?.status) search.set('status', query.status);
    if (query?.search) search.set('search', query.search);
    const suffix = search.toString();
    return http<{ tenants: SaasTenantRow[] }>(`/api/saas-admin/tenants${suffix ? `?${suffix}` : ''}`);
  },
  createTrialTenant: (payload: CreateTrialTenantPayload) =>
    http<{
      tenant: SaasTenantRow;
      owner: { username: string; temporaryPassword: string; mustChangePassword: boolean };
    }>('/api/saas-admin/tenants/trial', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  activateTenant: (id: string, payload: { durationMonths?: number; planId?: number; paymentAmount?: number; paymentMethod?: string; paymentReference?: string }) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/activate`, { method: 'POST', body: JSON.stringify(payload) }),
  suspendTenant: (id: string, reason?: string) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/suspend`, { method: 'POST', body: JSON.stringify({ reason: reason || '', notes: reason || '' }) }),
  expireTenant: (id: string, notes?: string) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/expire`, { method: 'POST', body: JSON.stringify({ notes: notes || '' }) }),
  updateTenantPlan: (id: string, payload: { planId?: string; extraFeatures?: string[]; activityType?: string; featureOverrides?: Array<{ featureCode: string; granted: boolean | null; reason?: string }> }) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/plan`, { method: 'POST', body: JSON.stringify(payload) }),
  extendTrial: (id: string, days: number) =>
    http<{ ok: boolean; trialEndsAt: string; daysAdded: number }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/extend-trial`, {
      method: 'POST',
      body: JSON.stringify({ days }),
    }),
  unlockOwner: (id: string) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/unlock-owner`, { method: 'POST', body: JSON.stringify({}) }),
  resetOwnerPassword: (id: string, newPassword?: string) =>
    http<{ ok: boolean; owner: { username: string; temporaryPassword: string; mustChangePassword: boolean } }>(
      `/api/saas-admin/tenants/${encodeURIComponent(id)}/reset-owner-password`,
      { method: 'POST', body: JSON.stringify({ newPassword }) },
    ),
  deleteTenant: (id: string, payload: { superAdminPassword: string }) =>
    http<{ ok: boolean; message?: string }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/delete`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS,
    }),
  // Archive replaces hard delete in the UI: the tenant is disabled at once
  // and its data is retained for 30 days before permanent removal.
  archiveTenant: (id: string, payload: { superAdminPassword: string; slugConfirmation: string }) =>
    http<{ ok: boolean; message?: string }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS,
    }),
  // Permanent purge of an ARCHIVED tenant only: slug + «حذف نهائي» + password.
  purgeTenant: (id: string, payload: { superAdminPassword: string; slugConfirmation: string; permanentConfirmation: string }) =>
    http<{ ok: boolean; message?: string }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/purge`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS,
    }),
  updateTenantSlug: (id: string, slug: string) =>
    http<{ success: boolean; oldSlug: string; newSlug: string; message: string }>(
      `/api/saas-admin/tenants/${encodeURIComponent(id)}/slug`,
      { method: 'POST', body: JSON.stringify({ slug }) },
    ),
  
  listPlans: () => http<SaasPlan[]>('/api/saas-admin/plans'),
  getPlans: () => http<SaasPlan[]>('/api/saas-admin/plans'),
  listFeaturePlans: () => http<any[]>('/api/saas-admin/feature-plans'),
  getFeaturePlans: () => http<any[]>('/api/saas-admin/feature-plans'),
  createPlan: (payload: { code: string; name: string; price: number; currency?: string; billingPeriodMonths: number; maxUsers?: number | null; maxBranches?: number | null; featurePlanId?: string | null }) => http<{ ok: boolean }>('/api/saas-admin/plans', { method: 'POST', body: JSON.stringify(payload) }),
  updatePlan: (id: number, payload: { code?: string; name?: string; price?: number; currency?: string; billingPeriodMonths?: number; maxUsers?: number | null; maxBranches?: number | null; isActive?: boolean; featurePlanId?: string | null }) => http<{ ok: boolean }>(`/api/saas-admin/plans/${id}`, { method: 'POST', body: JSON.stringify(payload) }),
  deletePlan: (id: number) => http<{ ok: boolean }>(`/api/saas-admin/plans/${id}`, { method: 'DELETE' }),
  getSubscriptions: (id: string) => http<{ subscriptions: any[]; payments: any[] }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/subscriptions`),
  renewTenant: (id: string, payload: { durationMonths: number; planId: number; paymentAmount?: number; paymentMethod?: string; paymentReference?: string }) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/renew`, { method: 'POST', body: JSON.stringify(payload) }),
  recordPayment: (id: string, payload: RecordPaymentPayload) => http<{ ok: boolean }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/payment`, { method: 'POST', body: JSON.stringify(payload) }),
  getTenantById: (id: string) => http<{ tenant: SaasTenantRow }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}`),
  getTenantTimeline: (id: string) => http<{ events: TenantTimelineEvent[] }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/timeline`),
  impersonateTenant: (id: string) => http<{ ok: boolean; loginPayload: Record<string, unknown> }>(`/api/saas-admin/tenants/${encodeURIComponent(id)}/impersonate`, { method: 'POST' }),
  exitImpersonation: () => http<{ ok: boolean; loginPayload: Record<string, unknown> }>('/api/saas-admin/exit-impersonation', { method: 'POST', body: JSON.stringify({}) }),

  // ─── Seasonal Executive Themes Remote Config ─────────────────────────────
  getSeasonalTheme: () => http<SeasonalThemeRemoteConfig>('/api/saas-admin/seasonal-theme'),
  updateSeasonalTheme: (payload: {
    activeTheme: RemoteSeasonalThemeValue;
    startsAt?: string;
    endsAt?: string;
    customGreetingAr?: string;
    customGreetingEn?: string;
  }) =>
    http<SeasonalThemeRemoteConfig>('/api/saas-admin/seasonal-theme', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // ─── Client Diagnostics ──────────────────────────────────────────────────
  listDiagnostics: (params?: { page?: number; limit?: number; search?: string }) => {
    const sp = new URLSearchParams();
    if (params?.page) sp.set('page', String(params.page));
    if (params?.limit) sp.set('limit', String(params.limit));
    if (params?.search) sp.set('search', params.search);
    const qs = sp.toString();
    return http<SaasDiagnosticsListResponse>(`/api/saas-admin/diagnostics${qs ? `?${qs}` : ''}`);
  },
  downloadDiagnosticUrl: (id: number) => resolveRequestUrl(`/api/saas-admin/diagnostics/${id}/download`),
  deleteDiagnostic: (id: number) =>
    http<{ success: boolean; message: string }>(`/api/saas-admin/diagnostics/${id}`, {
      method: 'DELETE',
    }),

  // ─── Tenant Data Lifecycle ───────────────────────────────────────────────
  seedTenantDemo: (id: string, payload: { activityType: string; wipeExisting?: boolean; seedSales?: boolean; seedOnlineOrders?: boolean }) =>
    http<{ ok: boolean; message: string; activity?: string; productsCount?: number; salesCount?: number; onlineOrdersCount?: number }>(
      `/api/saas-admin/tenants/${encodeURIComponent(id)}/seed-demo`,
      { method: 'POST', body: JSON.stringify(payload), timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS },
    ),
  wipeTenantData: (id: string, payload: { superAdminPassword: string; slugConfirmation: string }) =>
    http<{ ok: boolean; message: string }>(
      `/api/saas-admin/tenants/${encodeURIComponent(id)}/wipe-data`,
      { method: 'POST', body: JSON.stringify(payload), timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS },
    ),

  // ─── Bidirectional Tenant Transfer (.zsbak) ──────────────────────────────
  previewTenantPackage: (
    file: File,
    options?: { targetTenantId?: string; passphrase?: string; pick?: string; strategy?: 'auto' | 'preserve' | 'remap' },
  ) => {
    const formData = new FormData();
    formData.append('file', file);
    if (options?.targetTenantId) formData.append('targetTenantId', options.targetTenantId);
    if (options?.passphrase) formData.append('passphrase', options.passphrase);
    if (options?.pick) formData.append('pick', options.pick);
    if (options?.strategy) formData.append('strategy', options.strategy);
    return http<{ ok: boolean; preview: TenantPackagePreviewReport }>('/api/saas-admin/tenants/preview-package', {
      method: 'POST',
      body: formData,
      timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS,
    });
  },
  importNewTenantPackage: (
    file: File,
    options: {
      slug: string;
      businessName?: string;
      ownerName?: string;
      ownerPhone?: string;
      ownerEmail?: string;
      planId?: string;
      saasPlanId?: number;
      status?: 'trial' | 'active';
      trialDays?: number;
      durationMonths?: number;
      confirmation: string;
      passphrase?: string;
      pick?: string;
      strategy?: 'auto' | 'preserve' | 'remap';
    },
  ) => {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('slug', options.slug);
    formData.append('confirmation', options.confirmation);
    if (options.businessName) formData.append('businessName', options.businessName);
    if (options.ownerName) formData.append('ownerName', options.ownerName);
    if (options.ownerPhone) formData.append('ownerPhone', options.ownerPhone);
    if (options.ownerEmail) formData.append('ownerEmail', options.ownerEmail);
    if (options.planId) formData.append('planId', options.planId);
    if (options.saasPlanId) formData.append('saasPlanId', String(options.saasPlanId));
    if (options.status) formData.append('status', options.status);
    if (options.trialDays) formData.append('trialDays', String(options.trialDays));
    if (options.durationMonths) formData.append('durationMonths', String(options.durationMonths));
    if (options.passphrase) formData.append('passphrase', options.passphrase);
    if (options.pick) formData.append('pick', options.pick);
    if (options.strategy) formData.append('strategy', options.strategy);
    return http<{ ok: boolean; tenant: Record<string, unknown>; report: TenantImportReport }>(
      '/api/saas-admin/tenants/import-package',
      { method: 'POST', body: formData, timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS * 3 },
    );
  },
  importIntoExistingTenantPackage: (
    tenantId: string,
    file: File,
    options: {
      confirmation: string;
      passphrase?: string;
      pick?: string;
      strategy?: 'auto' | 'preserve' | 'remap';
      applyManifestPlan?: boolean;
    },
  ) => {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('confirmation', options.confirmation);
    if (options.passphrase) formData.append('passphrase', options.passphrase);
    if (options.pick) formData.append('pick', options.pick);
    if (options.strategy) formData.append('strategy', options.strategy);
    if (options.applyManifestPlan) formData.append('applyManifestPlan', 'true');
    return http<{ ok: boolean; tenantId: string; report: TenantImportReport }>(
      `/api/saas-admin/tenants/${encodeURIComponent(tenantId)}/import-package`,
      { method: 'POST', body: formData, timeoutMs: TENANT_LIFECYCLE_TIMEOUT_MS * 3 },
    );
  },
  // Export downloads the tenant backup package (.zsbak) as a blob. The
  // shared http() helper reads responses as text, so this uses fetch
  // directly (same pattern as the settings backup download) and triggers
  // the browser download itself. Resolves with the saved file name.
  exportTenantPackage: async (id: string, slug?: string): Promise<{ fileName: string }> => {
    const headers = new Headers();
    const localSessionId = getElectronSessionFallback();
    if (localSessionId) headers.set('x-session-id', localSessionId);

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), TENANT_LIFECYCLE_TIMEOUT_MS * 3);
    let response: Response;
    try {
      response = await fetch(
        resolveRequestUrl(`/api/saas-admin/tenants/${encodeURIComponent(id)}/export-package`),
        { method: 'GET', credentials: 'include', headers, signal: controller.signal },
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new ApiError('انتهت مهلة تصدير النسخة الاحتياطية. حاول مرة أخرى.', 408, { code: 'timeout' });
      }
      throw new ApiError('تعذر الاتصال بالخادم. تحقق من الشبكة ثم أعد المحاولة.', 0, {
        code: 'network_error',
        details: error,
      });
    } finally {
      window.clearTimeout(timer);
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      let message = 'تعذر تصدير النسخة الاحتياطية لهذه النسخة.';
      try {
        const parsed = raw ? JSON.parse(raw) : null;
        const serverMessage = parsed?.message || parsed?.error?.message;
        if (typeof serverMessage === 'string' && serverMessage.trim()) message = serverMessage;
      } catch {
        if (raw.trim()) message = raw.trim();
      }
      throw new ApiError(message, response.status);
    }

    const disposition = response.headers.get('content-disposition') || '';
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
    const fileName =
      (utf8Match ? decodeURIComponent(utf8Match[1]) : plainMatch?.[1]?.trim()) ||
      `${slug || id}.zsbak`;

    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { fileName };
  },
};

