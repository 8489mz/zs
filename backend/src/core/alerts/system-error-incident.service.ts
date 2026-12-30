import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Kysely } from '../../database/kysely';
import { KYSELY_DB } from '../../database/database.constants';
import { Database } from '../../database/database.types';
import { isDesktopRuntimeMode } from '../../config/app-mode';
import { escapeHtml } from '../../common/utils/escape-html';
import { TelegramAlertsService } from './telegram-alerts.service';
import {
  buildErrorFingerprint,
  classifyBackendException,
  classifyDesktopError,
  classifyFrontendError,
  extractTopCodeFrames,
  extractTopComponentFrames,
  formatSystemErrorTelegramHtml,
  normalizeRoutePath,
  resolveChannelLabel,
  sanitizeMultilineTelemetry,
  sanitizeTelemetryText,
  type ClientPlatform,
  type DesktopRuntimeMode,
  type ErrorBreadcrumb,
  type NormalizedErrorIncident,
  type SystemErrorSource,
} from './system-error-classifier.engine';
import {
  claimDesktopReceiptEventId,
  lookupTenantDisplayMeta,
  pruneOldSystemErrorRecords,
  runPendingIssueRetries,
  runSuppressedIssuesDigest,
  upsertSystemErrorIssue,
} from './system-error-store.helper';

interface SlidingWindowState {
  timestamps: number[];
  tenantHits: Map<string, number>;
  lastNotifiedAt: number;
  lastEscalatedAt: number;
  suppressedCount: number;
  totalSeen: number;
}

interface TenantDisplayMeta {
  businessName: string;
  activityType: string | null;
  expiresAt: number;
}

export interface RecordBackendErrorInput {
  status: number;
  code?: string | null;
  message: string;
  rawErrorName?: string | null;
  rawErrorMessage?: string | null;
  stack?: string | null;
  pgCode?: string | null;
  pgTable?: string | null;
  pgColumn?: string | null;
  pgConstraint?: string | null;
  method?: string | null;
  path?: string | null;
  isMaintenancePayload?: boolean;
  tenantId?: string | null;
  activityType?: string | null;
  userSummary?: string | null;
  requestId?: string | null;
  buildId?: string | null;
}

export interface RecordFrontendErrorInput {
  type?: string | null;
  message?: string | null;
  stack?: string | null;
  componentStack?: string | null;
  route?: string | null;
  url?: string | null;
  userAgent?: string | null;
  buildId?: string | null;
  appVersion?: string | null;
  chunkUrl?: string | null;
  apiStatus?: number | null;
  apiCode?: string | null;
  isOffline?: boolean;
  platform?: ClientPlatform | string | null;
  breadcrumbs?: ErrorBreadcrumb[];
  tenantId?: string | null;
  activityType?: string | null;
  userSummary?: string | null;
  requestId?: string | null;
}

export interface RecordDesktopErrorInput {
  eventId?: string | null;
  source: Exclude<SystemErrorSource, 'online_backend' | 'online_frontend' | 'online_process'>;
  type?: string | null;
  message?: string | null;
  stack?: string | null;
  componentStack?: string | null;
  route?: string | null;
  url?: string | null;
  method?: string | null;
  path?: string | null;
  code?: string | null;
  status?: number | null;
  pgCode?: string | null;
  pgTable?: string | null;
  pgColumn?: string | null;
  pgConstraint?: string | null;
  apiStatus?: number | null;
  apiCode?: string | null;
  appVersion?: string | null;
  runtimeMode?: DesktopRuntimeMode | string | null;
  machineId: string;
  customerName: string;
  activityType?: string | null;
  userSummary?: string | null;
  requestId?: string | null;
  breadcrumbs?: ErrorBreadcrumb[];
  occurredAt?: string | null;
}

export interface IncidentRecordResult {
  accepted: boolean;
  reason: string;
  fingerprint?: string;
  notified?: boolean;
  deduped?: boolean;
}

const COOLDOWN_MS = 30 * 60 * 1000;
const ESCALATION_COOLDOWN_MS = 60 * 60 * 1000;
const BURST_WINDOW_MS = 10 * 60 * 1000;
const BURST_THRESHOLD = 25;
const BLAST_RADIUS_WINDOW_MS = 15 * 60 * 1000;
const BLAST_RADIUS_TENANTS = 3;
const TENANT_DAILY_IMMEDIATE_CAP = 10;
const GLOBAL_HOURLY_IMMEDIATE_CAP = 20;
const GLOBAL_DAILY_IMMEDIATE_CAP = 50;
const GLOBAL_STORM_PAUSE_MS = 60 * 60 * 1000;
const DB_WRITE_TIMEOUT_MS = 1500;
const DB_CIRCUIT_OPEN_MS = 60 * 1000;
const DB_FAILURE_TRIP_COUNT = 3;
const MAX_TRACKED_FINGERPRINTS = 1500;
const TENANT_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_DESKTOP_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class SystemErrorIncidentService {
  private readonly logger = new Logger(SystemErrorIncidentService.name);
  private readonly windows = new Map<string, SlidingWindowState>();
  private readonly tenantDailyCounts = new Map<string, { dayBucket: number; count: number }>();
  private readonly tenantMetaCache = new Map<string, TenantDisplayMeta>();
  private globalHourlyTimestamps: number[] = [];
  private globalDailyBucket = { dayBucket: -1, count: 0 };
  private globalStormPausedUntil = 0;
  private consecutiveDbFailures = 0;
  private dbCircuitOpenUntil = 0;
  private isInternalDispatching = false;

  constructor(
    @Optional() @Inject(KYSELY_DB) private readonly db?: Kysely<Database>,
    @Optional() private readonly telegramAlerts?: TelegramAlertsService,
    @Optional() private readonly nowFn?: () => number,
  ) {}

  private now(): number {
    return (this.nowFn ?? Date.now)();
  }

  private isCloudRuntime(): boolean {
    return !isDesktopRuntimeMode(process.env.APP_MODE);
  }

  private dayBucket(nowMs: number): number {
    return Math.floor(nowMs / DAY_MS);
  }

  private currentServerBuildId(): string | null {
    const candidate =
      process.env.APP_BUILD_ID || process.env.BUILD_ID || process.env.APP_VERSION || process.env.GIT_COMMIT_SHA || '';
    const trimmed = candidate.trim();
    return trimmed && trimmed !== 'dev' ? trimmed : null;
  }

  private async withDbTimeout<T>(fn: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('system_error_db_timeout')), DB_WRITE_TIMEOUT_MS);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private markDbSuccess(): void {
    this.consecutiveDbFailures = 0;
  }

  private markDbFailure(): void {
    this.consecutiveDbFailures += 1;
    if (this.consecutiveDbFailures >= DB_FAILURE_TRIP_COUNT) {
      this.dbCircuitOpenUntil = this.now() + DB_CIRCUIT_OPEN_MS;
    }
  }

  private async resolveTenantMeta(
    tenantId?: string | null,
  ): Promise<{ name: string | null; activityType: string | null }> {
    const cleanId = String(tenantId || '').trim();
    if (!cleanId) return { name: null, activityType: null };

    const nowMs = this.now();
    const cached = this.tenantMetaCache.get(cleanId);
    if (cached && cached.expiresAt > nowMs) {
      return { name: cached.businessName, activityType: cached.activityType };
    }
    if (!this.db || nowMs < this.dbCircuitOpenUntil) {
      return { name: null, activityType: null };
    }

    try {
      const meta = await this.withDbTimeout(() => lookupTenantDisplayMeta(this.db!, cleanId));
      if (this.tenantMetaCache.size > 500) this.tenantMetaCache.clear();
      this.tenantMetaCache.set(cleanId, { ...meta, expiresAt: nowMs + TENANT_CACHE_TTL_MS });
      return { name: meta.businessName, activityType: meta.activityType };
    } catch {
      return { name: null, activityType: null };
    }
  }

  private getOrCreateWindow(fingerprint: string): SlidingWindowState {
    let entry = this.windows.get(fingerprint);
    if (!entry) {
      if (this.windows.size >= MAX_TRACKED_FINGERPRINTS) {
        const oldestKey = this.windows.keys().next().value;
        if (oldestKey !== undefined) this.windows.delete(oldestKey);
      }
      entry = {
        timestamps: [],
        tenantHits: new Map(),
        lastNotifiedAt: 0,
        lastEscalatedAt: 0,
        suppressedCount: 0,
        totalSeen: 0,
      };
      this.windows.set(fingerprint, entry);
    }
    return entry;
  }

  private evaluateImmediatePolicy(incident: NormalizedErrorIncident, nowMs: number) {
    const win = this.getOrCreateWindow(incident.fingerprint);
    win.totalSeen += 1;
    win.timestamps.push(nowMs);
    const cutoffBurst = nowMs - BURST_WINDOW_MS;
    while (win.timestamps.length > 0 && win.timestamps[0] < cutoffBurst) {
      win.timestamps.shift();
    }

    const tenantKey = incident.machineId || incident.tenantId || 'anonymous';
    win.tenantHits.set(tenantKey, nowMs);
    const cutoffBlast = nowMs - BLAST_RADIUS_WINDOW_MS;
    for (const [k, ts] of win.tenantHits.entries()) {
      if (ts < cutoffBlast) win.tenantHits.delete(k);
    }

    const burstCount = win.timestamps.length;
    const recentTenantCount = win.tenantHits.size;
    const suppressed = (stormTripped = false) => {
      win.suppressedCount += 1;
      return {
        sendNow: false,
        escalationReason: null as string | null,
        suppressedBefore: 0,
        occurrenceCount: win.totalSeen,
        affectedTenantsCount: recentTenantCount,
        stormTripped,
      };
    };

    if (incident.requiresRepeatThreshold && burstCount < incident.requiresRepeatThreshold) {
      return suppressed();
    }

    const isFirstEver = win.lastNotifiedAt === 0;
    const cooldownElapsed = !isFirstEver && nowMs - win.lastNotifiedAt >= COOLDOWN_MS;
    const canEscalate = !isFirstEver && nowMs - win.lastEscalatedAt >= ESCALATION_COOLDOWN_MS;

    let escalationReason: string | null = null;
    if (canEscalate && recentTenantCount >= BLAST_RADIUS_TENANTS) {
      escalationReason = `ظهر العطل عند ${recentTenantCount} عملاء مختلفين خلال 15 دقيقة`;
    } else if (canEscalate && burstCount >= BURST_THRESHOLD) {
      escalationReason = `تكرر العطل ${burstCount} مرة خلال 10 دقائق`;
    }

    if (!isFirstEver && !cooldownElapsed && !escalationReason) {
      return suppressed();
    }

    const today = this.dayBucket(nowMs);
    const tenantBucket = this.tenantDailyCounts.get(tenantKey);
    const tenantCountToday = tenantBucket && tenantBucket.dayBucket === today ? tenantBucket.count : 0;
    if (!escalationReason && tenantCountToday >= TENANT_DAILY_IMMEDIATE_CAP) {
      return suppressed();
    }
    if (nowMs < this.globalStormPausedUntil) {
      return suppressed();
    }

    const oneHourAgo = nowMs - 60 * 60 * 1000;
    this.globalHourlyTimestamps = this.globalHourlyTimestamps.filter((ts) => ts >= oneHourAgo);
    if (this.globalDailyBucket.dayBucket !== today) {
      this.globalDailyBucket = { dayBucket: today, count: 0 };
    }
    if (
      this.globalHourlyTimestamps.length >= GLOBAL_HOURLY_IMMEDIATE_CAP ||
      this.globalDailyBucket.count >= GLOBAL_DAILY_IMMEDIATE_CAP
    ) {
      this.globalStormPausedUntil = nowMs + GLOBAL_STORM_PAUSE_MS;
      return suppressed(true);
    }

    const suppressedBefore = win.suppressedCount;
    win.suppressedCount = 0;
    win.lastNotifiedAt = nowMs;
    if (escalationReason) win.lastEscalatedAt = nowMs;
    this.tenantDailyCounts.set(tenantKey, { dayBucket: today, count: tenantCountToday + 1 });
    this.globalHourlyTimestamps.push(nowMs);
    this.globalDailyBucket.count += 1;

    return {
      sendNow: true,
      escalationReason,
      suppressedBefore,
      occurrenceCount: win.totalSeen,
      affectedTenantsCount: recentTenantCount,
      stormTripped: false,
    };
  }

  private async dispatchIncident(incident: NormalizedErrorIncident): Promise<IncidentRecordResult> {
    if (this.isInternalDispatching) {
      return { accepted: false, reason: 'recursive_dispatch_blocked' };
    }

    this.isInternalDispatching = true;
    try {
      const nowMs = this.now();
      const policy = this.evaluateImmediatePolicy(incident, nowMs);

      let notifiedOk = false;
      let notifyError: string | null = null;

      if (policy.stormTripped && this.telegramAlerts && this.isCloudRuntime()) {
        const stormHtml = [
          '<b>تحذير عاصفة أخطاء — تعليق مؤقت للتنبيهات الفورية</b>',
          '━━━━━━━━━━━━━━━━━',
          `وصل عدد التنبيهات للحد الأقصى (${GLOBAL_HOURLY_IMMEDIATE_CAP}/ساعة أو ${GLOBAL_DAILY_IMMEDIATE_CAP}/يوم).`,
          'تم تعليق التنبيهات الفورية لأخطاء الشاشات والكود لمدة <b>ساعة واحدة</b> لمنع الإغراق.',
          `أبرز بصمة حالية: <b>${escapeHtml(incident.channelLabel)}</b> — <code>${escapeHtml(incident.route || '/')}</code>`,
          'جميع الأعطال ما زالت تُحفظ في جدول <code>system_error_issues</code>، وتنبيهات البنية التحتية الحرجة تظل شغالة.',
        ].join('\n');
        await this.telegramAlerts.sendRawHtmlMessage(stormHtml).catch(() => undefined);
      }

      if (policy.sendNow && this.telegramAlerts && this.isCloudRuntime()) {
        const html = formatSystemErrorTelegramHtml({
          incident,
          occurrenceCount: policy.occurrenceCount,
          affectedTenantsCount: policy.affectedTenantsCount,
          escalationReason: policy.escalationReason,
          suppressedBefore: policy.suppressedBefore,
        });
        const sendRes = await this.telegramAlerts.sendRawHtmlMessage(html).catch((err) => ({
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }));
        notifiedOk = Boolean(sendRes?.ok);
        if (!notifiedOk) notifyError = sendRes?.message || 'telegram_send_failed';
      }

      if (this.db && this.isCloudRuntime() && nowMs >= this.dbCircuitOpenUntil) {
        try {
          await this.withDbTimeout(() =>
            upsertSystemErrorIssue(this.db!, incident, {
              sendNow: policy.sendNow,
              notifiedOk,
              notifyError,
              escalated: Boolean(policy.escalationReason),
              nowMs,
            }),
          );
          this.markDbSuccess();
        } catch (err) {
          this.markDbFailure();
          this.logger.warn(`Failed to persist system_error_issues row: ${(err as Error)?.message || err}`);
        }
      }

      return {
        accepted: true,
        reason: policy.sendNow ? (notifiedOk ? 'notified' : 'queued_pending_retry') : 'suppressed_aggregated',
        fingerprint: incident.fingerprint,
        notified: notifiedOk,
      };
    } catch (err) {
      this.logger.warn(`dispatchIncident failed safely: ${(err as Error)?.message || err}`);
      return { accepted: false, reason: 'internal_dispatch_error' };
    } finally {
      this.isInternalDispatching = false;
    }
  }

  async recordBackendError(input: RecordBackendErrorInput): Promise<IncidentRecordResult> {
    const decision = classifyBackendException(input);
    if (!decision.report) return { accepted: false, reason: decision.reason };

    const nowMs = this.now();
    const method = String(input.method || 'HTTP').toUpperCase();
    const normalizedRoute = normalizeRoutePath(input.path || '/');
    const cleanMessage = sanitizeTelemetryText(input.rawErrorMessage || input.message || 'Server error', 400);
    const cleanStack = sanitizeMultilineTelemetry(input.stack, 1800) || null;
    const topFrames = extractTopCodeFrames(cleanStack, 3);
    const errorCode = sanitizeTelemetryText(input.code || input.pgCode || `HTTP_${input.status}`, 80);
    const tenantMeta = await this.resolveTenantMeta(input.tenantId);

    const fingerprint = buildErrorFingerprint({
      source: 'online_backend',
      category: decision.category,
      route: `${method} ${normalizedRoute}`,
      errorCode,
      message: cleanMessage,
      topFrames,
    });

    return this.dispatchIncident({
      fingerprint,
      source: 'online_backend',
      channelLabel: resolveChannelLabel('online_backend'),
      category: decision.category,
      severity: decision.severity,
      title: `${method} ${normalizedRoute} (${input.status} ${errorCode})`,
      errorCode,
      message: cleanMessage,
      stack: cleanStack,
      topFrames,
      componentFrames: [],
      route: normalizedRoute,
      method,
      buildId: input.buildId || this.currentServerBuildId() || 'server',
      tenantId: input.tenantId || null,
      tenantName: tenantMeta.name,
      activityType: input.activityType || tenantMeta.activityType,
      userSummary: input.userSummary ? sanitizeTelemetryText(input.userSummary, 160) : null,
      requestId: input.requestId ? sanitizeTelemetryText(input.requestId, 80) : null,
      dbInfo:
        input.pgCode || input.pgTable || input.pgColumn || input.pgConstraint
          ? {
              pgCode: input.pgCode ? sanitizeTelemetryText(input.pgCode, 20) : undefined,
              table: input.pgTable ? sanitizeTelemetryText(input.pgTable, 80) : undefined,
              column: input.pgColumn ? sanitizeTelemetryText(input.pgColumn, 80) : undefined,
              constraint: input.pgConstraint ? sanitizeTelemetryText(input.pgConstraint, 120) : undefined,
            }
          : undefined,
      occurredAtIso: new Date(nowMs).toISOString(),
      requiresRepeatThreshold: decision.requiresRepeatThreshold,
    });
  }

  async recordFrontendError(input: RecordFrontendErrorInput): Promise<IncidentRecordResult> {
    const decision = classifyFrontendError({
      ...input,
      currentServerBuildId: this.currentServerBuildId(),
      source: 'online_frontend',
    });
    if (!decision.report) return { accepted: false, reason: decision.reason };

    const nowMs = this.now();
    const normalizedRoute = normalizeRoutePath(input.route || input.url || '/');
    const cleanMessage = sanitizeTelemetryText(input.message || 'Frontend runtime error', 400);
    const cleanStack = sanitizeMultilineTelemetry(input.stack, 1800) || null;
    const topFrames = extractTopCodeFrames(cleanStack, 3);
    const componentFrames = extractTopComponentFrames(input.componentStack, 3);
    const platform = (
      ['web', 'pwa', 'android', 'electron'].includes(String(input.platform || '').toLowerCase())
        ? String(input.platform).toLowerCase()
        : 'web'
    ) as ClientPlatform;
    const tenantMeta = await this.resolveTenantMeta(input.tenantId);
    const errorCode = sanitizeTelemetryText(input.apiCode || input.type || 'UI_ERROR', 80);

    const fingerprint = buildErrorFingerprint({
      source: 'online_frontend',
      category: decision.category,
      route: normalizedRoute,
      errorCode,
      message: cleanMessage,
      topFrames,
      componentFrames,
    });

    const sanitizedBreadcrumbs: ErrorBreadcrumb[] | undefined = Array.isArray(input.breadcrumbs)
      ? input.breadcrumbs.slice(-5).map((b) => ({
          kind: b.kind === 'api' || b.kind === 'action' ? b.kind : 'route',
          label: sanitizeTelemetryText(b.label, 120),
          ...(typeof b.status === 'number' ? { status: b.status } : {}),
        }))
      : undefined;

    return this.dispatchIncident({
      fingerprint,
      source: 'online_frontend',
      channelLabel: resolveChannelLabel('online_frontend', platform, normalizedRoute),
      category: decision.category,
      severity: decision.severity,
      title: `${componentFrames[0] || input.type || 'UI'} @ ${normalizedRoute}`,
      errorCode,
      message: cleanMessage,
      stack: cleanStack,
      topFrames,
      componentFrames,
      route: normalizedRoute,
      // INV-ERROR-ALERT-VERSION: version + build together, so the
      // instant alert and the 4h digest both name the client's build.
      buildId: sanitizeTelemetryText(
        input.appVersion ? `v${input.appVersion} (${input.buildId || 'unknown'})` : input.buildId || 'unknown',
        80,
      ),
      platform,
      tenantId: input.tenantId || null,
      tenantName: tenantMeta.name,
      activityType: input.activityType || tenantMeta.activityType,
      userSummary: input.userSummary ? sanitizeTelemetryText(input.userSummary, 160) : null,
      requestId: input.requestId ? sanitizeTelemetryText(input.requestId, 80) : null,
      breadcrumbs: sanitizedBreadcrumbs,
      occurredAtIso: new Date(nowMs).toISOString(),
    });
  }

  async recordDesktopError(input: RecordDesktopErrorInput): Promise<IncidentRecordResult> {
    const nowMs = this.now();
    let occurredAtIso = new Date(nowMs).toISOString();
    if (input.occurredAt) {
      const parsedMs = Date.parse(input.occurredAt);
      if (Number.isFinite(parsedMs)) {
        if (nowMs - parsedMs > MAX_DESKTOP_EVENT_AGE_MS) {
          return { accepted: false, reason: 'stale_desktop_event_over_7d' };
        }
        occurredAtIso = new Date(Math.min(parsedMs, nowMs)).toISOString();
      }
    }

    const cleanEventId = sanitizeTelemetryText(input.eventId || '', 80);
    if (cleanEventId && this.db && this.isCloudRuntime() && nowMs >= this.dbCircuitOpenUntil) {
      try {
        const claimed = await this.withDbTimeout(() =>
          claimDesktopReceiptEventId(this.db!, cleanEventId, input.machineId),
        );
        if (!claimed) return { accepted: false, reason: 'duplicate_event_id', deduped: true };
      } catch {
        // Non-blocking receipt dedupe
      }
    }

    const decision = classifyDesktopError(input);
    if (!decision.report) return { accepted: false, reason: decision.reason };

    const normalizedRoute = normalizeRoutePath(input.route || input.path || input.url || '/');
    const cleanMessage = sanitizeTelemetryText(input.message || 'Electron desktop error', 400);
    const cleanStack = sanitizeMultilineTelemetry(input.stack, 1800) || null;
    const topFrames = extractTopCodeFrames(cleanStack, 3);
    const componentFrames = extractTopComponentFrames(input.componentStack, 3);
    const errorCode = sanitizeTelemetryText(
      input.code || input.pgCode || input.apiCode || input.type || input.source,
      80,
    );
    const runtimeMode = (
      ['standalone', 'lan_server', 'lan_client'].includes(String(input.runtimeMode || '').toLowerCase())
        ? String(input.runtimeMode).toLowerCase()
        : 'standalone'
    ) as DesktopRuntimeMode;

    const fingerprint = buildErrorFingerprint({
      source: input.source,
      category: decision.category,
      route: input.method ? `${input.method} ${normalizedRoute}` : normalizedRoute,
      errorCode,
      message: cleanMessage,
      topFrames,
      componentFrames,
    });

    const sanitizedBreadcrumbs: ErrorBreadcrumb[] | undefined = Array.isArray(input.breadcrumbs)
      ? input.breadcrumbs.slice(-5).map((b) => ({
          kind: b.kind === 'api' || b.kind === 'action' ? b.kind : 'route',
          label: sanitizeTelemetryText(b.label, 120),
          ...(typeof b.status === 'number' ? { status: b.status } : {}),
        }))
      : undefined;

    return this.dispatchIncident({
      fingerprint,
      source: input.source,
      channelLabel: resolveChannelLabel(input.source, 'electron', normalizedRoute),
      category: decision.category,
      severity: decision.severity,
      title: `${input.source}: ${normalizedRoute}`,
      errorCode,
      message: cleanMessage,
      stack: cleanStack,
      topFrames,
      componentFrames,
      route: normalizedRoute,
      method: input.method ? sanitizeTelemetryText(input.method, 16).toUpperCase() : null,
      buildId: sanitizeTelemetryText(input.appVersion || 'electron', 80),
      platform: 'electron',
      runtimeMode,
      tenantId: `electron:${input.machineId}`,
      tenantName: sanitizeTelemetryText(input.customerName, 160),
      activityType: input.activityType ? sanitizeTelemetryText(input.activityType, 64) : null,
      machineId: input.machineId,
      userSummary: input.userSummary ? sanitizeTelemetryText(input.userSummary, 160) : null,
      requestId: input.requestId ? sanitizeTelemetryText(input.requestId, 80) : null,
      dbInfo:
        input.pgCode || input.pgTable || input.pgColumn || input.pgConstraint
          ? {
              pgCode: input.pgCode ? sanitizeTelemetryText(input.pgCode, 20) : undefined,
              table: input.pgTable ? sanitizeTelemetryText(input.pgTable, 80) : undefined,
              column: input.pgColumn ? sanitizeTelemetryText(input.pgColumn, 80) : undefined,
              constraint: input.pgConstraint ? sanitizeTelemetryText(input.pgConstraint, 120) : undefined,
            }
          : undefined,
      breadcrumbs: sanitizedBreadcrumbs,
      occurredAtIso,
      requiresRepeatThreshold: decision.requiresRepeatThreshold,
    });
  }

  async recordProcessError(kind: 'uncaughtException' | 'unhandledRejection', error: unknown): Promise<void> {
    if (!this.isCloudRuntime()) return;
    const err = error instanceof Error ? error : new Error(String(error ?? 'Unknown process error'));
    const nowMs = this.now();
    const cleanMessage = sanitizeTelemetryText(err.message || String(error), 400);
    const cleanStack = sanitizeMultilineTelemetry(err.stack, 1800) || null;
    const topFrames = extractTopCodeFrames(cleanStack, 3);
    const fingerprint = buildErrorFingerprint({
      source: 'online_process',
      category: kind,
      route: `process:${kind}`,
      errorCode: err.name || kind,
      message: cleanMessage,
      topFrames,
    });

    await this.dispatchIncident({
      fingerprint,
      source: 'online_process',
      channelLabel: resolveChannelLabel('online_process'),
      category: kind,
      severity: 'critical',
      title: `Process ${kind}: ${err.name || 'Error'}`,
      errorCode: err.name || kind,
      message: cleanMessage,
      stack: cleanStack,
      topFrames,
      componentFrames: [],
      route: `process:${kind}`,
      buildId: this.currentServerBuildId() || 'server',
      tenantId: 'platform',
      tenantName: 'سيرفر الإنتاج (Oracle Cloud)',
      occurredAtIso: new Date(nowMs).toISOString(),
    });
  }

  async processPendingRetries(): Promise<{ retried: number; sent: number }> {
    if (!this.db || !this.telegramAlerts || !this.isCloudRuntime()) return { retried: 0, sent: 0 };
    const nowMs = this.now();
    if (nowMs < this.dbCircuitOpenUntil || nowMs < this.globalStormPausedUntil) return { retried: 0, sent: 0 };
    try {
      return await runPendingIssueRetries(this.db, this.telegramAlerts);
    } catch (err) {
      this.logger.warn(`Pending retry sweep skipped: ${(err as Error)?.message || err}`);
      return { retried: 0, sent: 0 };
    }
  }

  async sendSuppressedDigest(): Promise<{ sent: boolean; count: number }> {
    if (!this.db || !this.telegramAlerts || !this.isCloudRuntime()) return { sent: false, count: 0 };
    if (this.now() < this.dbCircuitOpenUntil) return { sent: false, count: 0 };
    try {
      return await runSuppressedIssuesDigest(this.db, this.telegramAlerts);
    } catch (err) {
      this.logger.warn(`Digest sweep skipped: ${(err as Error)?.message || err}`);
      return { sent: false, count: 0 };
    }
  }

  async pruneOldRecords(): Promise<void> {
    if (!this.db || !this.isCloudRuntime()) return;
    try {
      await pruneOldSystemErrorRecords(this.db, this.now());
    } catch (err) {
      this.logger.warn(`Prune system error telemetry failed: ${(err as Error)?.message || err}`);
    }
  }
}
