import * as crypto from 'crypto';
import { escapeHtml } from '../../common/utils/escape-html';

export type SystemErrorSource =
  | 'online_backend'
  | 'online_frontend'
  | 'online_process'
  | 'electron_renderer'
  | 'electron_main'
  | 'electron_backend'
  | 'electron_db'
  | 'electron_updater'
  | 'electron_print_code';

export type SystemErrorSeverity = 'critical' | 'error' | 'warning';

export type ClientPlatform = 'web' | 'pwa' | 'android' | 'electron' | 'unknown';

export type DesktopRuntimeMode = 'standalone' | 'lan_server' | 'lan_client' | 'unknown';

export interface ErrorClassificationDecision {
  report: boolean;
  reason: string;
  category: string;
  severity: SystemErrorSeverity;
  /** Only alert when occurrences reach this count inside the sliding window (e.g. DB deadlocks). */
  requiresRepeatThreshold?: number;
}

export interface BackendClassificationInput {
  status: number;
  code?: string | null;
  message?: string | null;
  rawErrorName?: string | null;
  rawErrorMessage?: string | null;
  pgCode?: string | null;
  pgTable?: string | null;
  pgColumn?: string | null;
  pgConstraint?: string | null;
  method?: string | null;
  path?: string | null;
  isMaintenancePayload?: boolean;
}

export interface FrontendClassificationInput {
  type?: string | null;
  message?: string | null;
  stack?: string | null;
  componentStack?: string | null;
  route?: string | null;
  url?: string | null;
  userAgent?: string | null;
  buildId?: string | null;
  currentServerBuildId?: string | null;
  apiStatus?: number | null;
  apiCode?: string | null;
  chunkUrl?: string | null;
  isOffline?: boolean;
  platform?: ClientPlatform | string | null;
  source?: 'online_frontend' | 'electron_renderer';
}

export interface DesktopClassificationInput {
  source: Exclude<SystemErrorSource, 'online_backend' | 'online_frontend' | 'online_process'>;
  type?: string | null;
  message?: string | null;
  stack?: string | null;
  componentStack?: string | null;
  route?: string | null;
  url?: string | null;
  code?: string | null;
  status?: number | null;
  pgCode?: string | null;
  pgTable?: string | null;
  pgColumn?: string | null;
  pgConstraint?: string | null;
  method?: string | null;
  path?: string | null;
  apiStatus?: number | null;
  apiCode?: string | null;
  appVersion?: string | null;
  runtimeMode?: DesktopRuntimeMode | string | null;
}

export interface ErrorBreadcrumb {
  kind: 'route' | 'api' | 'action';
  label: string;
  status?: number;
  at?: string;
}

export interface NormalizedErrorIncident {
  fingerprint: string;
  source: SystemErrorSource;
  channelLabel: string;
  category: string;
  severity: SystemErrorSeverity;
  title: string;
  errorCode?: string | null;
  message: string;
  stack?: string | null;
  topFrames: string[];
  componentFrames: string[];
  route?: string | null;
  method?: string | null;
  buildId?: string | null;
  platform?: ClientPlatform;
  runtimeMode?: DesktopRuntimeMode;
  tenantId?: string | null;
  tenantName?: string | null;
  activityType?: string | null;
  machineId?: string | null;
  userSummary?: string | null;
  requestId?: string | null;
  dbInfo?: {
    pgCode?: string;
    table?: string;
    column?: string;
    constraint?: string;
  };
  breadcrumbs?: ErrorBreadcrumb[];
  occurredAtIso: string;
  requiresRepeatThreshold?: number;
}

const INTERNAL_FK_KEYWORDS = [
  'location_id',
  'default_stock_location_id',
  'account_id',
  'branch_id',
  'shift_id',
  'treasury_id',
  'bom_id',
  'stock_locations',
  'chart_of_accounts',
  'cashier_shifts',
];

const ACCOUNTING_BUG_CODES = new Set([
  'LEDGER_POSTING_MISSING',
  'FINAL_ISSUE_JOURNAL_MISSING',
  'TRANSFER_SHRINKAGE_JOURNAL_MISSING',
  'OPENING_STOCK_LEDGER_UNAVAILABLE',
]);

const ALWAYS_REPORT_HIDDEN_DB_CODES = new Set([
  'DB_QUERY_ERROR',
  'DB_INVALID_TEXT_REPRESENTATION',
  'DB_NOT_NULL_VIOLATION',
  'DB_CHECK_VIOLATION',
  'DB_UNDEFINED_COLUMN',
  'DB_UNDEFINED_TABLE',
  'DB_UNDEFINED_FILE',
  'DB_LIBRARY_BLOCKED_BY_OS_POLICY',
]);

const BOT_UA_PATTERN =
  /\b(bot|crawler|spider|headlesschrome|lighthouse|pingdom|uptimerobot|googlebot|bingbot|yandex|ahrefs|semrush|facebookexternalhit|whatsapp|slurp)\b/i;

const EXTENSION_URL_PATTERN =
  /(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension|edge|webkit-masked-url):\/\//i;

const NETWORK_ERROR_MESSAGE_PATTERN =
  /^(?:TypeError:\s*)?(?:Failed to fetch\.?$|Load failed\.?$|NetworkError when attempting to fetch resource\.?$|The Internet connection appears to be offline\.?$|net::ERR_|cancelled$|Request aborted$)/i;

const CHUNK_LOAD_PATTERN =
  /(?:ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS)/i;

const ABORT_PATTERN = /\bAbortError\b|the user aborted a request|signal is aborted|operation was aborted/i;

const RESIZE_OBSERVER_PATTERN = /ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/i;

const STORAGE_RESTRICTION_PATTERN = /\b(QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED)\b/i;

const PRINT_HARDWARE_NOISE_PATTERN =
  /(?:connection timeout|timed out|econnrefused|ehostunreach|enetunreach|etimedout|printer not found|no default printer|print failed|spooler service is not running|offline|out of paper|drawer printer must be a lan address|the rpc server is unavailable)/i;

const PRINT_CODE_BUG_PATTERN =
  /(?:invalid print document|typeerror|referenceerror|syntaxerror|cannot read propert|enoent.*kick-drawer|cannot find module|powershell.*parse|print document failed to load)/i;

const ACTIVITY_LABELS_AR: Record<string, string> = {
  fashion: 'ملابس وأحذية',
  clothing: 'ملابس وأحذية',
  apparel: 'ملابس وأحذية',
  restaurant: 'مطعم / كافيه',
  cafe: 'مطعم / كافيه',
  van: 'توزيع وفان',
  distribution: 'توزيع وفان',
  wholesale: 'جملة وتوزيع',
  warehouse: 'إدارة مخازن',
  pharmacy: 'صيدلية',
  supermarket: 'سوبرماركت',
  grocery: 'سوبرماركت',
  electronics: 'إلكترونيات وصيانة',
  mobile: 'موبايلات وصيانة',
  retail: 'تجزئة عام',
  general: 'تجاري عام',
  contracting: 'مقاولات',
  import: 'استيراد',
  manufacturing: 'تصنيع',
  services: 'خدمات',
};

export function formatActivityLabelAr(activityType?: string | null): string {
  const key = String(activityType || '')
    .trim()
    .toLowerCase();
  if (!key) return '';
  return ACTIVITY_LABELS_AR[key] || String(activityType || '').trim();
}

export function sanitizeTelemetryText(raw: unknown, maxLen = 320): string {
  return String(raw ?? '')
    .split('\0')
    .join('')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_BOT_TOKEN]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, 'postgresql://[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2')
    .replace(
      /([?&](?:token|password|passwd|pin|managerPin|secret|session_id|sessionId|csrf|key|apikey|api_key)=)[^&\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|apikey|api_key|authorization|cookie|session_id|managerpin|(^|_)pin)[A-Za-z0-9_-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function sanitizeMultilineTelemetry(raw: unknown, maxLen = 1200): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => sanitizeTelemetryText(line, 260))
    .filter(Boolean);
  return lines.join('\n').slice(0, maxLen);
}

export function normalizeRoutePath(rawUrlOrPath: unknown): string {
  const raw = String(rawUrlOrPath || '').trim();
  if (!raw) return '/';

  let candidate = raw;
  // Electron file://.../index.html#/pos/123 -> #/pos/123
  const hashIdx = candidate.indexOf('#/');
  if (hashIdx >= 0) {
    candidate = candidate.slice(hashIdx + 1);
  } else {
    try {
      if (/^https?:\/\//i.test(candidate)) {
        const parsed = new URL(candidate);
        candidate = parsed.hash && parsed.hash.startsWith('#/') ? parsed.hash.slice(1) : parsed.pathname;
      }
    } catch {
      // fall through to manual strip
    }
  }

  candidate = candidate.split('?')[0].split('#')[0].trim() || '/';
  if (!candidate.startsWith('/')) candidate = `/${candidate}`;

  return candidate
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 200);
}

export function extractTopCodeFrames(stack: unknown, maxFrames = 3): string[] {
  if (typeof stack !== 'string' || !stack.trim()) return [];
  const rawLines = stack
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at ') || /@https?:\/\/|@file:\/\//.test(l));

  const cleaned = rawLines
    .map((line) =>
      sanitizeTelemetryText(
        line
          .replace(/file:\/\/\/[A-Za-z]:\/[^)\s]+?\/(frontend|backend|dist|electron)\//gi, '$1/')
          .replace(/[A-Za-z]:\\[^)\s]+?\\(frontend|backend|dist|electron)\\/gi, '$1/')
          .replace(/\/var\/www\/zsystems\/app\//gi, '')
          .replace(/https?:\/\/[^/\s]+\//gi, '/'),
        180,
      ),
    )
    .filter(Boolean);

  const appFrames = cleaned.filter(
    (line) => !line.includes('node_modules/') && !line.includes('node:internal/') && !line.includes('vendor-'),
  );
  const chosen = appFrames.length > 0 ? appFrames : cleaned;
  return chosen.slice(0, maxFrames);
}

export function extractTopComponentFrames(componentStack: unknown, maxFrames = 3): string[] {
  if (typeof componentStack !== 'string' || !componentStack.trim()) return [];
  return componentStack
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at ') || l.startsWith('in '))
    .map((l) =>
      l
        .replace(/^(?:at|in)\s+/, '')
        .split(/\s+\(/)[0]
        .trim(),
    )
    .filter((name) => name && !['div', 'span', 'main', 'section', 'Suspense', 'Fragment'].includes(name))
    .slice(0, maxFrames);
}

function normalizeMessageForFingerprint(message: string): string {
  return sanitizeTelemetryText(message, 160)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?\b/g, ':ts')
    .replace(/\b[A-Z]{2,5}-\d{6}-\d{3,6}\b/g, ':doc')
    .replace(/#?\b\d+\b/g, ':n')
    .toLowerCase();
}

export function buildErrorFingerprint(parts: {
  source: SystemErrorSource;
  category: string;
  route?: string | null;
  errorCode?: string | null;
  message: string;
  topFrames?: string[];
  componentFrames?: string[];
}): string {
  const normalizedRoute = normalizeRoutePath(parts.route || '/');
  const normalizedCode = String(parts.errorCode || '')
    .trim()
    .toUpperCase();
  const normalizedMsg = normalizeMessageForFingerprint(parts.message);
  const primaryFrame =
    (parts.componentFrames && parts.componentFrames[0]) || (parts.topFrames && parts.topFrames[0]) || '';
  const canonical = [
    parts.source,
    parts.category,
    normalizedRoute,
    normalizedCode,
    normalizedMsg,
    primaryFrame.replace(/:\d+:\d+/g, '').toLowerCase(),
  ].join('|');

  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return `${parts.source}:${parts.category}:${digest}`;
}

export function resolveChannelLabel(
  source: SystemErrorSource,
  platform?: ClientPlatform | string | null,
  route?: string | null,
): string {
  const p = String(platform || '').toLowerCase();
  const r = String(route || '').toLowerCase();
  switch (source) {
    case 'online_backend':
      return 'أونلاين — خطأ سيرفر';
    case 'online_process':
      return 'أونلاين — عطل عملية خلفية';
    case 'online_frontend':
      if (p === 'android') {
        return r.includes('/van') || r.includes('/driver') ? 'فان أندرويد — خطأ شاشة' : 'أندرويد — خطأ شاشة';
      }
      if (r.includes('/van') || r.includes('/driver')) return 'أونلاين (فان) — خطأ شاشة';
      return 'أونلاين — خطأ شاشة';
    case 'electron_renderer':
      return 'إلكترون أوفلاين — خطأ واجهة';
    case 'electron_main':
      return 'إلكترون أوفلاين — خطأ عملية رئيسية';
    case 'electron_backend':
      return 'إلكترون أوفلاين — خطأ باك محلي';
    case 'electron_db':
      return 'إلكترون أوفلاين — خطأ قاعدة بيانات محلية';
    case 'electron_updater':
      return 'إلكترون أوفلاين — فشل تحديث';
    case 'electron_print_code':
      return 'إلكترون أوفلاين — خطأ كود طباعة';
    default:
      return 'تنبيه خطأ نظام';
  }
}

export function classifyBackendException(input: BackendClassificationInput): ErrorClassificationDecision {
  const path = String(input.path || '')
    .split('?')[0]
    .toLowerCase();
  if (/^\/api\/(?:v1\/)?logs(?:\/|$)/.test(path)) {
    return { report: false, reason: 'self_telemetry_route', category: 'ignored', severity: 'warning' };
  }

  const status = Number(input.status || 500);
  const code = String(input.code || '')
    .trim()
    .toUpperCase();
  const pgCode = String(input.pgCode || '')
    .trim()
    .toUpperCase();
  const combinedMessage = `${input.rawErrorMessage || ''} ${input.message || ''}`.trim();

  // Deploy maintenance write-block 503 is planned, NOT a bug.
  if (
    status === 503 &&
    (input.isMaintenancePayload || code === 'MAINTENANCE' || /deploy in progress/i.test(combinedMessage))
  ) {
    return { report: false, reason: 'planned_deploy_maintenance_503', category: 'maintenance', severity: 'warning' };
  }

  // Explicitly detect DB library blocked by Windows policy (58P01 -> 503).
  if (code === 'DB_LIBRARY_BLOCKED_BY_OS_POLICY' || pgCode === '58P01') {
    return { report: true, reason: 'db_os_policy_58p01', category: 'db_os_policy', severity: 'critical' };
  }

  if (status >= 500) {
    const isSchemaMismatch =
      code === 'DB_UNDEFINED_COLUMN' || code === 'DB_UNDEFINED_TABLE' || pgCode === '42703' || pgCode === '42P01';
    return {
      report: true,
      reason: isSchemaMismatch ? 'db_schema_mismatch_5xx' : 'server_5xx',
      category: isSchemaMismatch ? 'db_schema_mismatch' : 'server_5xx',
      severity: 'critical',
    };
  }

  // Hidden code bugs disguised as HTTP 400 / 409 / 422.
  if (ALWAYS_REPORT_HIDDEN_DB_CODES.has(code) || ['22P02', '23502', '23514'].includes(pgCode)) {
    return {
      report: true,
      reason: `hidden_db_code_bug:${code || pgCode}`,
      category: 'db_code_bug',
      severity: code === 'DB_QUERY_ERROR' ? 'critical' : 'error',
    };
  }

  // Internal FK target missing (e.g. location_id = 0, missing shift/account/branch) vs normal delete conflict.
  if (code === 'DB_FOREIGN_KEY_NOT_FOUND') {
    const fkContext =
      `${input.pgColumn || ''} ${input.pgConstraint || ''} ${input.pgTable || ''} ${combinedMessage}`.toLowerCase();
    if (INTERNAL_FK_KEYWORDS.some((kw) => fkContext.includes(kw))) {
      return {
        report: true,
        reason: 'internal_fk_target_missing',
        category: 'db_fk_code_bug',
        severity: 'error',
      };
    }
    return { report: false, reason: 'user_entity_fk_not_found', category: 'business_refusal', severity: 'warning' };
  }

  // Accounting ledger posting failures (must always reach developer).
  if (ACCOUNTING_BUG_CODES.has(code)) {
    return {
      report: true,
      reason: `accounting_posting_bug:${code}`,
      category: 'accounting_posting_bug',
      severity: 'critical',
    };
  }

  // Frontend/backend DTO contract drift (`forbidNonWhitelisted`).
  if (
    code === 'VALIDATION_ERROR' &&
    (/(?:property\s+\S+\s+should not exist)/i.test(combinedMessage) || /غير مسموح إرساله/.test(combinedMessage))
  ) {
    return {
      report: true,
      reason: 'dto_contract_non_whitelisted_field',
      category: 'dto_contract',
      severity: 'error',
    };
  }

  // Repeated Postgres deadlocks (40P01) signal lock-ordering bugs.
  if (pgCode === '40P01') {
    return {
      report: true,
      reason: 'repeated_pg_deadlock_40p01',
      category: 'db_deadlock',
      severity: 'error',
      requiresRepeatThreshold: 3,
    };
  }

  // All normal 400 validation, 401 auth, 403 permissions, 404, 409 business rules, 422, 429 are NOT bugs.
  return {
    report: false,
    reason: `business_or_auth_http_${status}`,
    category: 'business_refusal',
    severity: 'warning',
  };
}

export function classifyFrontendError(input: FrontendClassificationInput): ErrorClassificationDecision {
  const type = String(input.type || 'frontend-error')
    .trim()
    .toLowerCase();
  const message = String(input.message || '').trim();
  const stack = String(input.stack || '').trim();
  const componentStack = String(input.componentStack || '').trim();
  const route = normalizeRoutePath(input.route || input.url || '/');
  const ua = String(input.userAgent || '').trim();
  const source = input.source || 'online_frontend';
  const apiStatus = typeof input.apiStatus === 'number' && Number.isFinite(input.apiStatus) ? input.apiStatus : null;
  const apiCode = String(input.apiCode || '')
    .trim()
    .toLowerCase();

  // 1. Bots/crawlers on public routes.
  if (
    source === 'online_frontend' &&
    BOT_UA_PATTERN.test(ua) &&
    (route === '/' || route.startsWith('/store') || route.startsWith('/login') || route.startsWith('/trial'))
  ) {
    return { report: false, reason: 'bot_user_agent_public_route', category: 'noise', severity: 'warning' };
  }

  // 2. Classic browser noise.
  if (/^script error\.?$/i.test(message) && !stack) {
    return { report: false, reason: 'cross_origin_script_error', category: 'noise', severity: 'warning' };
  }
  if (RESIZE_OBSERVER_PATTERN.test(message)) {
    return { report: false, reason: 'resize_observer_noise', category: 'noise', severity: 'warning' };
  }
  if (ABORT_PATTERN.test(message)) {
    return { report: false, reason: 'abort_error_noise', category: 'noise', severity: 'warning' };
  }
  if (
    EXTENSION_URL_PATTERN.test(stack) ||
    EXTENSION_URL_PATTERN.test(message) ||
    EXTENSION_URL_PATTERN.test(String(input.url || ''))
  ) {
    return { report: false, reason: 'browser_extension_error', category: 'noise', severity: 'warning' };
  }
  if (STORAGE_RESTRICTION_PATTERN.test(message)) {
    return { report: false, reason: 'browser_storage_restriction', category: 'noise', severity: 'warning' };
  }

  // 3. Google Translate / external DOM mutation errors with no app bundle frame.
  if (
    /failed to execute '(?:removechild|insertbefore)' on 'node'/i.test(message) &&
    !componentStack &&
    extractTopCodeFrames(stack, 3).length === 0
  ) {
    return { report: false, reason: 'external_dom_mutation_noise', category: 'noise', severity: 'warning' };
  }

  // 4. API refusals, auth, network offline, and online 500 de-duplication.
  if (apiCode === 'network_error' || apiCode === 'timeout' || apiCode === 'maintenance') {
    return { report: false, reason: `api_${apiCode}`, category: 'network_or_maintenance', severity: 'warning' };
  }
  if (apiStatus !== null) {
    if (apiStatus === 0 || apiStatus === 408) {
      return { report: false, reason: 'client_network_or_timeout', category: 'network', severity: 'warning' };
    }
    if ([400, 401, 403, 404, 409, 422, 429].includes(apiStatus)) {
      return {
        report: false,
        reason: `api_business_or_auth_${apiStatus}`,
        category: 'business_refusal',
        severity: 'warning',
      };
    }
    // Online backend 500/503 already alerted directly from GlobalExceptionFilter with full server stack + requestId.
    // Keep 502/504 gateway failures because nginx returned them before NestJS ran.
    if (source === 'online_frontend' && apiStatus >= 500 && apiStatus !== 502 && apiStatus !== 504) {
      return {
        report: false,
        reason: 'already_alerted_by_backend_filter',
        category: 'duplicate_backend_5xx',
        severity: 'warning',
      };
    }
    if (source === 'electron_renderer' && apiStatus >= 500) {
      return {
        report: false,
        reason: 'already_captured_by_local_backend',
        category: 'duplicate_backend_5xx',
        severity: 'warning',
      };
    }
  }

  // 5. Lazy chunk load failure: check BEFORE raw network noise because Chrome says
  // "Failed to fetch dynamically imported module". Exclude offline or stale open tab after a deploy.
  if (type === 'lazy-route-load' || CHUNK_LOAD_PATTERN.test(message)) {
    if (input.isOffline) {
      return { report: false, reason: 'lazy_chunk_while_offline', category: 'network', severity: 'warning' };
    }
    const clientBuild = String(input.buildId || '').trim();
    const serverBuild = String(input.currentServerBuildId || '').trim();
    if (
      source === 'online_frontend' &&
      clientBuild &&
      serverBuild &&
      clientBuild !== 'dev' &&
      serverBuild !== 'dev' &&
      clientBuild !== serverBuild
    ) {
      return { report: false, reason: 'stale_open_tab_after_deploy', category: 'stale_deploy', severity: 'warning' };
    }
    return {
      report: true,
      reason: 'lazy_chunk_failure_current_build',
      category: 'lazy_chunk',
      severity: 'error',
    };
  }

  // 6. Raw browser network failure messages.
  if (
    NETWORK_ERROR_MESSAGE_PATTERN.test(message) &&
    type !== 'app-error-boundary' &&
    type !== 'silent-error-boundary'
  ) {
    return { report: false, reason: 'browser_network_failure', category: 'network', severity: 'warning' };
  }

  // 7. Empty / non-error rejections with no stack.
  if (
    (!message || /^(?:unhandled rejection|undefined|null|true|false|\[object [a-z]+\])$/i.test(message)) &&
    !stack &&
    !componentStack
  ) {
    return { report: false, reason: 'empty_non_error_rejection', category: 'noise', severity: 'warning' };
  }

  // 8. Genuine React boundaries & Service Worker registration.
  if (type === 'app-error-boundary' || type === 'silent-error-boundary' || type === 'settings-section-error-boundary') {
    return { report: true, reason: `react_boundary:${type}`, category: 'react_crash', severity: 'critical' };
  }

  if (type === 'service-worker-register') {
    return { report: true, reason: 'service_worker_registration_failed', category: 'sw_register', severity: 'error' };
  }

  if (apiStatus === 502 || apiStatus === 504) {
    return { report: true, reason: `gateway_http_${apiStatus}`, category: 'gateway_error', severity: 'critical' };
  }

  return {
    report: true,
    reason: `frontend_runtime:${type}`,
    category: 'js_runtime',
    severity: 'error',
  };
}

export function classifyDesktopError(input: DesktopClassificationInput): ErrorClassificationDecision {
  const message = String(input.message || '').trim();
  const stack = String(input.stack || '').trim();
  const type = String(input.type || '')
    .trim()
    .toLowerCase();

  if (input.source === 'electron_renderer') {
    if (type === 'render-process-gone') {
      if (/clean-exit|killed/i.test(message)) {
        return { report: false, reason: 'clean_renderer_exit', category: 'lifecycle', severity: 'warning' };
      }
      return { report: true, reason: 'electron_renderer_crashed', category: 'renderer_crash', severity: 'critical' };
    }
    if (type === 'did-fail-load') {
      // -3 is ERR_ABORTED (normal navigation cancellation)
      if (/code=-3\b|ERR_ABORTED/i.test(message)) {
        return { report: false, reason: 'navigation_aborted', category: 'noise', severity: 'warning' };
      }
      return { report: true, reason: 'electron_did_fail_load', category: 'renderer_load_error', severity: 'error' };
    }
    return classifyFrontendError({
      type: input.type,
      message: input.message,
      stack: input.stack,
      componentStack: input.componentStack,
      route: input.route,
      url: input.url,
      buildId: input.appVersion,
      apiStatus: input.apiStatus,
      apiCode: input.apiCode,
      platform: 'electron',
      source: 'electron_renderer',
    });
  }

  if (input.source === 'electron_backend') {
    if (typeof input.status === 'number') {
      return classifyBackendException({
        status: input.status,
        code: input.code,
        message: input.message,
        rawErrorMessage: input.message,
        pgCode: input.pgCode,
        pgTable: input.pgTable,
        pgColumn: input.pgColumn,
        pgConstraint: input.pgConstraint,
        method: input.method,
        path: input.path,
      });
    }
    return { report: true, reason: 'electron_backend_crash', category: 'backend_crash', severity: 'critical' };
  }

  if (input.source === 'electron_main') {
    return { report: true, reason: 'electron_main_exception', category: 'main_crash', severity: 'critical' };
  }

  if (input.source === 'electron_db') {
    return { report: true, reason: 'electron_local_db_error', category: 'local_db_error', severity: 'critical' };
  }

  if (input.source === 'electron_updater') {
    // Offline/no-internet check failure is normal; actual apply/checksum/migration failures are real bugs.
    if (
      /network|enotfound|etimedout|econnreset|offline|internet/i.test(message) &&
      !/checksum|sha256|migrate|rollback|apply/i.test(message)
    ) {
      return { report: false, reason: 'updater_offline_network', category: 'network', severity: 'warning' };
    }
    return { report: true, reason: 'electron_updater_failure', category: 'updater_failure', severity: 'error' };
  }

  if (input.source === 'electron_print_code') {
    const combined = `${message} ${stack}`;
    if (PRINT_CODE_BUG_PATTERN.test(combined) && !PRINT_HARDWARE_NOISE_PATTERN.test(message)) {
      return { report: true, reason: 'electron_print_code_bug', category: 'print_code_bug', severity: 'error' };
    }
    return {
      report: false,
      reason: 'printer_hardware_or_spooler_noise',
      category: 'hardware_noise',
      severity: 'warning',
    };
  }

  return { report: false, reason: 'unknown_desktop_source', category: 'ignored', severity: 'warning' };
}

function formatCairoTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' });
  } catch {
    return iso;
  }
}

export function formatSystemErrorTelegramHtml(params: {
  incident: NormalizedErrorIncident;
  occurrenceCount: number;
  affectedTenantsCount: number;
  escalationReason?: string | null;
  suppressedBefore?: number;
}): string {
  const { incident, occurrenceCount, affectedTenantsCount, escalationReason, suppressedBefore } = params;
  const severityTag = incident.severity === 'critical' ? '[حرج]' : incident.severity === 'error' ? '[عطل]' : '[تنبيه]';
  const headerBadge = escalationReason ? `تصعيد فوري ${severityTag}` : `تنبيه صامت ${severityTag}`;

  const tenantDisplay = incident.tenantName
    ? incident.tenantId && incident.tenantId !== incident.tenantName
      ? `${incident.tenantName} (${incident.tenantId})`
      : incident.tenantName
    : incident.tenantId || 'غير معروف (قبل تسجيل الدخول)';

  const activityAr = formatActivityLabelAr(incident.activityType);
  const modeMap: Record<string, string> = {
    standalone: 'مستقل (Standalone)',
    lan_server: 'سيرفر شبكة محلية (LAN Server)',
    lan_client: 'جهاز شبكة محلية (LAN Client)',
  };

  const lines: string[] = [
    `<b>${escapeHtml(incident.channelLabel)}</b> — <code>${escapeHtml(headerBadge)}</code>`,
    '━━━━━━━━━━━━━━━━━',
    `<b>العميل:</b> ${escapeHtml(tenantDisplay)}${activityAr ? ` — <i>${escapeHtml(activityAr)}</i>` : ''}`,
  ];

  if (incident.userSummary) {
    lines.push(`<b>المستخدم:</b> ${escapeHtml(incident.userSummary)}`);
  }
  if (incident.runtimeMode && incident.runtimeMode !== 'unknown') {
    lines.push(`<b>وضع التشغيل:</b> ${escapeHtml(modeMap[incident.runtimeMode] || incident.runtimeMode)}`);
  }
  if (incident.machineId) {
    lines.push(`<b>معرف الجهاز:</b> <code>${escapeHtml(incident.machineId)}</code>`);
  }

  const routeDisplay = incident.method ? `${incident.method} ${incident.route || '/'}` : incident.route || '/';
  lines.push(`<b>الشاشة / المسار:</b> <code>${escapeHtml(routeDisplay)}</code>`);
  lines.push(`<b>النسخة:</b> <code>${escapeHtml(incident.buildId || 'unknown')}</code>`);
  lines.push(`<b>الوقت:</b> ${escapeHtml(formatCairoTime(incident.occurredAtIso))}`);
  lines.push(
    `<b>التكرار:</b> <b>${occurrenceCount}</b> مرة${affectedTenantsCount > 1 ? ` عند <b>${affectedTenantsCount}</b> عملاء` : ''}`,
  );
  if (escalationReason) {
    lines.push(`<b>سبب التصعيد:</b> ${escapeHtml(escalationReason)}`);
  } else if (suppressedBefore && suppressedBefore > 0) {
    lines.push(`<b>ملخص سابق:</b> تم تجميع <b>${suppressedBefore}</b> تكرار(ات) منذ آخر إشعار.`);
  }
  lines.push(`<b>الخطأ:</b> <code>${escapeHtml(sanitizeTelemetryText(incident.message, 280))}</code>`);

  // Compact AI-ready diagnostic copy block (<pre> in Telegram copies in one tap).
  const aiLines: string[] = [
    `[Z-ERP BUG TICKET]`,
    `fingerprint: ${incident.fingerprint}`,
    `source: ${incident.source} | category: ${incident.category}${incident.platform ? ` | platform: ${incident.platform}` : ''}`,
    `tenant: ${tenantDisplay}${activityAr ? ` (${activityAr})` : ''}`,
  ];
  if (incident.userSummary) aiLines.push(`user: ${incident.userSummary}`);
  if (incident.runtimeMode && incident.runtimeMode !== 'unknown') aiLines.push(`runtimeMode: ${incident.runtimeMode}`);
  aiLines.push(`build: ${incident.buildId || 'unknown'}`);
  aiLines.push(`target: ${routeDisplay}`);
  if (incident.errorCode) aiLines.push(`code: ${incident.errorCode}`);
  if (incident.requestId) aiLines.push(`requestId: ${incident.requestId}`);
  if (
    incident.dbInfo &&
    (incident.dbInfo.pgCode || incident.dbInfo.table || incident.dbInfo.column || incident.dbInfo.constraint)
  ) {
    const dbParts = [
      incident.dbInfo.pgCode ? `pg=${incident.dbInfo.pgCode}` : '',
      incident.dbInfo.table ? `table=${incident.dbInfo.table}` : '',
      incident.dbInfo.column ? `col=${incident.dbInfo.column}` : '',
      incident.dbInfo.constraint ? `constraint=${incident.dbInfo.constraint}` : '',
    ].filter(Boolean);
    aiLines.push(`db: ${dbParts.join(' | ')}`);
  }
  aiLines.push(`message: ${sanitizeTelemetryText(incident.message, 280)}`);
  if (incident.componentFrames.length > 0) {
    aiLines.push(`component: ${incident.componentFrames.join(' -> ')}`);
  }
  if (incident.topFrames.length > 0) {
    aiLines.push(`frames:\n  ${incident.topFrames.join('\n  ')}`);
  }
  if (incident.breadcrumbs && incident.breadcrumbs.length > 0) {
    const crumbs = incident.breadcrumbs
      .slice(-4)
      .map((b) => `${b.kind}:${b.label}${b.status ? `(${b.status})` : ''}`)
      .join(' -> ');
    aiLines.push(`breadcrumbs: ${sanitizeTelemetryText(crumbs, 240)}`);
  }

  const aiBlock = aiLines.join('\n').slice(0, 1600);
  lines.push('');
  lines.push('<b>تذكرة النسخ المباشر للـ AI:</b>');
  lines.push(`<pre>${escapeHtml(aiBlock)}</pre>`);

  return lines.join('\n').slice(0, 3950);
}

export function formatSystemErrorDigestHtml(
  items: Array<{
    channelLabel: string;
    route: string | null;
    errorCode: string | null;
    sampleMessage: string;
    suppressedCount: number;
    totalCount: number;
    affectedTenantsCount: number;
    lastTenantName: string | null;
    fingerprint: string;
    buildId?: string | null;
    sampleStack?: string | null;
  }>,
): string {
  const lines: string[] = [
    '<b>ملخص أخطاء السيستم المجمّعة (آخر 4 ساعات)</b>',
    '━━━━━━━━━━━━━━━━━',
    `إجمالي البصمات المتكررة: <b>${items.length}</b>`,
    '',
  ];

  for (const [idx, item] of items.slice(0, 15).entries()) {
    lines.push(`${idx + 1}. <b>${escapeHtml(item.channelLabel)}</b> — <code>${escapeHtml(item.route || '/')}</code>`);
    lines.push(
      `   تكرار جديد: <b>+${item.suppressedCount}</b> (الإجمالي ${item.totalCount}) | عملاء: <b>${Math.max(1, item.affectedTenantsCount)}</b>${item.lastTenantName ? ` (${escapeHtml(item.lastTenantName)})` : ''}`,
    );
    lines.push(
      `   <code>${escapeHtml(sanitizeTelemetryText(item.errorCode ? `[${item.errorCode}] ${item.sampleMessage}` : item.sampleMessage, 160))}</code>`,
    );
    // INV-ERROR-ALERT-VERSION: digest names the client build (and
    // first stack frame) so old-version repeats are known instantly.
    const firstFrame = String(item.sampleStack || '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('at '));
    lines.push(
      `   النسخة: <code>${escapeHtml(item.buildId || 'unknown')}</code>${firstFrame ? ` | <code>${escapeHtml(sanitizeTelemetryText(firstFrame, 120))}</code>` : ''}`,
    );
  }

  if (items.length > 15) {
    lines.push(`\n... و<b>${items.length - 15}</b> بصمة إضافية محفوظة في جدول <code>system_error_issues</code>.`);
  }

  return lines.join('\n').slice(0, 3950);
}
