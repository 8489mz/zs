import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../database/kysely';
import { KYSELY_DB } from '../../database/database.constants';
import { Database } from '../../database/database.types';
import { runWithoutTenantScope } from '../tenant/tenant-scope.storage';
import { isDesktopRuntimeMode } from '../../config/app-mode';
import { TelegramAlertsService } from './telegram-alerts.service';
import {
  buildErrorFingerprint,
  classifyBackendException,
  classifyDesktopError,
  classifyFrontendError,
  extractTopCodeFrames,
  extractTopComponentFrames,
  formatSystemErrorDigestHtml,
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
import { escapeHtml } from '../../common/utils/escape-html';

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

const COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes per fingerprint
const ESCALATION_COOLDOWN_MS = 60 * 60 * 1000; // 60 minutes per escalation
const BURST_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const BURST_THRESHOLD = 25;
const BLAST_RADIUS_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const BLAST_RADIUS_TENANTS = 3;
const TENANT_DAILY_IMMEDIATE_CAP = 10;
const GLOBAL_HOURLY_IMMEDIATE_CAP = 20;
const GLOBAL_DAILY_IMMEDIATE_CAP = 50;
const GLOBAL_STORM_PAUSE_MS = 60 * 60 * 1000;
const DB_WRITE_TIMEOUT_MS = 1500;
const DB_CIRCUIT_OPEN_MS = 60 * 1000;
const DB_FAILURE_TRIP_COUNT = 3;
const MAX_TRACKED_FINGERPRINTS = 1500;
const MAX_AFFECTED_TENANTS_LIST = 50;
const TENANT_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_DESKTOP_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ISSUE_RETENTION_DAYS = 90;
const RECEIPT_RETENTION_DAYS = 14;

@Injectable()
export class SystemErrorIncidentService {
  private readonly logger = new Logger(SystemErrorIncidentService.name);
  private readonly windows = new Map<string, SlidingWindowState>();
  private readonly tenantDailyCounts = new Map<string, { dayKey: string; count: number }>();
  private readonly tenantMetaCache = new Map<string, TenantDisplayMeta>();
  private globalHourlyTimestamps: number[] = [];
  private globalDailyBucket = { dayKey: '', count: 0 };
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

  private dayKey(nowMs: number): string {
    return new Date(nowMs).toISOString().slice(0, 10);
  }

  private currentServerBuildId(): string | null {
    const candidate =
      process.env.APP_BUILD_ID || process.env.BUILD_ID || process.env.APP_VERSION || process.env.GIT_COMMIT_SHA || '';
    const trimmed = candidate.trim();
    return trimmed && trimmed !== 'dev' ? trimmed : null;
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
      const row = await this.withDbTimeout(() =>
        runWithoutTenantScope('system-error-telemetry:tenant-meta', () =>
          this.db!.selectFrom('tenants')
            .select(['business_name', 'activity_type'])
            .where((eb) => eb.or([eb('id', '=', cleanId), eb('slug', '=', cleanId)]))
            .limit(1)
            .executeTakeFirst(),
        ),
      );
      const businessName = row?.business_name ? String(row.business_name).trim() : cleanId;
      const activityType = row?.activity_type ? String(row.activity_type).trim() : null;
      if (this.tenantMetaCache.size > 500) {
        this.tenantMetaCache.clear();
      }
      this.tenantMetaCache.set(cleanId, {
        businessName,
        activityType,
        expiresAt: nowMs + TENANT_CACHE_TTL_MS,
      });
      return { name: businessName, activityType };
    } catch {
      return { name: null, activityType: null };
    }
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

  private evaluateImmediatePolicy(
    incident: NormalizedErrorIncident,
    nowMs: number,
  ): {
    sendNow: boolean;
    escalationReason: string | null;
    suppressedBefore: number;
    occurrenceCount: number;
    affectedTenantsCount: number;
    stormTripped: boolean;
  } {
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

    // Deadlocks or repeat-gated errors stay silent until threshold is hit inside the window.
    if (incident.requiresRepeatThreshold && burstCount < incident.requiresRepeatThreshold) {
      win.suppressedCount += 1;
      return {
        sendNow: false,
        escalationReason: null,
        suppressedBefore: 0,
        occurrenceCount: win.totalSeen,
        affectedTenantsCount: recentTenantCount,
        stormTripped: false,
      };
    }

    const isFirstEver = win.lastNotifiedAt === 0;
    const cooldownElapsed = !isFirstEver && nowMs - win.lastNotifiedAt >= COOLDOWN_MS;

    let escalationReason: string | null = null;
    const canEscalate = !isFirstEver && nowMs - win.lastEscalatedAt >= ESCALATION_COOLDOWN_MS;
    if (canEscalate && recentTenantCount >= BLAST_RADIUS_TENANTS) {
      escalationReason = `ظهر العطل عند ${recentTenantCount} عملاء مختلفين خلال 15 دقيقة`;
    } else if (canEscalate && burstCount >= BURST_THRESHOLD) {
      escalationReason = `تكرر العطل ${burstCount} مرة خلال 10 دقائق`;
    }

    const wantsNotify = isFirstEver || cooldownElapsed || Boolean(escalationReason);
    if (!wantsNotify) {
      win.suppressedCount += 1;
      return {
        sendNow: false,
        escalationReason: null,
        suppressedBefore: 0,
        occurrenceCount: win.totalSeen,
        affectedTenantsCount: recentTenantCount,
        stormTripped: false,
      };
    }

    // Per-tenant daily cap (escalations bypass per-tenant cap so real outages still alert).
    const today = this.dayKey(nowMs);
    const tenantBucket = this.tenantDailyCounts.get(tenantKey);
    const tenantCountToday = tenantBucket && tenantBucket.dayKey === today ? tenantBucket.count : 0;
    if (!escalationReason && tenantCountToday >= TENANT_DAILY_IMMEDIATE_CAP) {
      win.suppressedCount += 1;
      return {
        sendNow: false,
        escalationReason: null,
        suppressedBefore: 0,
        occurrenceCount: win.totalSeen,
        affectedTenantsCount: recentTenantCount,
        stormTripped: false,
      };
    }

    // Global storm circuit breaker (20/hr, 50/day).
    if (nowMs < this.globalStormPausedUntil) {
      win.suppressedCount += 1;
      return {
        sendNow: false,
        escalationReason: null,
        suppressedBefore: 0,
        occurrenceCount: win.totalSeen,
        affectedTenantsCount: recentTenantCount,
        stormTripped: false,
      };
    }

    const oneHourAgo = nowMs - 60 * 60 * 1000;
    this.globalHourlyTimestamps = this.globalHourlyTimestamps.filter((ts) => ts >= oneHourAgo);
    if (this.globalDailyBucket.dayKey !== today) {
      this.globalDailyBucket = { dayKey: today, count: 0 };
    }

    if (
      this.globalHourlyTimestamps.length >= GLOBAL_HOURLY_IMMEDIATE_CAP ||
      this.globalDailyBucket.count >= GLOBAL_DAILY_IMMEDIATE_CAP
    ) {
      this.globalStormPausedUntil = nowMs + GLOBAL_STORM_PAUSE_MS;
      win.suppressedCount += 1;
      return {
        sendNow: false,
        escalationReason: null,
        suppressedBefore: 0,
        occurrenceCount: win.totalSeen,
        affectedTenantsCount: recentTenantCount,
        stormTripped: true,
      };
    }

    // Approved to send immediately.
    const suppressedBefore = win.suppressedCount;
    win.suppressedCount = 0;
    win.lastNotifiedAt = nowMs;
    if (escalationReason) {
      win.lastEscalatedAt = nowMs;
    }
    this.tenantDailyCounts.set(tenantKey, { dayKey: today, count: tenantCountToday + 1 });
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

  private async persistUpsert(
    incident: NormalizedErrorIncident,
    opts: {
      sendNow: boolean;
      notifiedOk: boolean;
      notifyError?: string | null;
      escalated: boolean;
      nowMs: number;
    },
  ): Promise<{ occurrenceCount: number; affectedTenantsCount: number } | null> {
    if (!this.db || !this.isCloudRuntime()) return null;
    if (opts.nowMs < this.dbCircuitOpenUntil) return null;

    const tenantKey = incident.machineId || incident.tenantId || null;
    const nowIso = new Date(opts.nowMs).toISOString();
    const contextJson = JSON.stringify({
      method: incident.method || null,
      route: incident.route || null,
      platform: incident.platform || null,
      runtimeMode: incident.runtimeMode || null,
      machineId: incident.machineId || null,
      topFrames: incident.topFrames,
      componentFrames: incident.componentFrames,
      dbInfo: incident.dbInfo || null,
      breadcrumbs: incident.breadcrumbs || null,
    });

    try {
      const result = await this.withDbTimeout(() =>
        runWithoutTenantScope('system-error-telemetry:upsert', async () => {
          const existing = await this.db!.selectFrom('system_error_issues')
            .select(['id', 'occurrence_count', 'affected_tenants_json', 'suppressed_since_notify', 'status'])
            .where('fingerprint', '=', incident.fingerprint)
            .limit(1)
            .executeTakeFirst();

          if (!existing) {
            const tenantsList = tenantKey ? [tenantKey] : [];
            await this.db!.insertInto('system_error_issues')
              .values({
                fingerprint: incident.fingerprint,
                source: incident.source,
                channel_label: incident.channelLabel,
                category: incident.category,
                severity: incident.severity,
                status: 'open',
                title: incident.title.slice(0, 260),
                error_code: incident.errorCode ? incident.errorCode.slice(0, 80) : null,
                sample_message: incident.message,
                sample_stack: incident.stack || null,
                sample_context_json: sql`${contextJson}::jsonb`,
                route: incident.route ? incident.route.slice(0, 240) : null,
                first_build_id: incident.buildId ? incident.buildId.slice(0, 100) : null,
                last_build_id: incident.buildId ? incident.buildId.slice(0, 100) : null,
                occurrence_count: 1,
                affected_tenants_json: sql`${JSON.stringify(tenantsList)}::jsonb`,
                affected_tenants_count: tenantsList.length,
                last_tenant_id: incident.tenantId ? incident.tenantId.slice(0, 120) : null,
                last_tenant_name: incident.tenantName ? incident.tenantName.slice(0, 200) : null,
                last_activity_type: incident.activityType ? incident.activityType.slice(0, 80) : null,
                last_user_summary: incident.userSummary ? incident.userSummary.slice(0, 200) : null,
                last_request_id: incident.requestId ? incident.requestId.slice(0, 120) : null,
                last_notified_at: opts.sendNow && opts.notifiedOk ? new Date(opts.nowMs) : null,
                last_escalated_at: opts.escalated && opts.notifiedOk ? new Date(opts.nowMs) : null,
                suppressed_since_notify: opts.sendNow ? 0 : 1,
                pending_notify: opts.sendNow && !opts.notifiedOk,
                notify_attempts: opts.sendNow ? 1 : 0,
                last_notify_error: opts.notifyError ? opts.notifyError.slice(0, 500) : null,
              })
              .onConflict((oc) => oc.column('fingerprint').doNothing())
              .execute();
            return { occurrenceCount: 1, affectedTenantsCount: tenantsList.length };
          }

          const prevTenants = Array.isArray(existing.affected_tenants_json)
            ? (existing.affected_tenants_json as string[])
            : [];
          const nextTenants =
            tenantKey && !prevTenants.includes(tenantKey) && prevTenants.length < MAX_AFFECTED_TENANTS_LIST
              ? [...prevTenants, tenantKey]
              : prevTenants;
          const nextOccurrence = Number(existing.occurrence_count || 0) + 1;
          const nextSuppressed =
            opts.sendNow && opts.notifiedOk ? 0 : Number(existing.suppressed_since_notify || 0) + 1;

          await this.db!.updateTable('system_error_issues')
            .set({
              last_seen_at: new Date(nowIso),
              updated_at: new Date(nowIso),
              status: existing.status === 'resolved' ? 'open' : existing.status,
              severity: incident.severity,
              sample_message: incident.message,
              sample_stack: incident.stack || null,
              sample_context_json: sql`${contextJson}::jsonb`,
              last_build_id: incident.buildId ? incident.buildId.slice(0, 100) : null,
              occurrence_count: nextOccurrence,
              affected_tenants_json: sql`${JSON.stringify(nextTenants)}::jsonb`,
              affected_tenants_count: nextTenants.length,
              last_tenant_id: incident.tenantId ? incident.tenantId.slice(0, 120) : null,
              last_tenant_name: incident.tenantName ? incident.tenantName.slice(0, 200) : null,
              last_activity_type: incident.activityType ? incident.activityType.slice(0, 80) : null,
              last_user_summary: incident.userSummary ? incident.userSummary.slice(0, 200) : null,
              last_request_id: incident.requestId ? incident.requestId.slice(0, 120) : null,
              suppressed_since_notify: nextSuppressed,
              ...(opts.sendNow && opts.notifiedOk
                ? { last_notified_at: new Date(opts.nowMs), pending_notify: false }
                : {}),
              ...(opts.sendNow && !opts.notifiedOk
                ? {
                    pending_notify: true,
                    notify_attempts: sql`notify_attempts + 1`,
                    last_notify_error: opts.notifyError ? opts.notifyError.slice(0, 500) : 'telegram_send_failed',
                  }
                : {}),
              ...(opts.escalated && opts.notifiedOk ? { last_escalated_at: new Date(opts.nowMs) } : {}),
            })
            .where('id', '=', existing.id)
            .execute();

          return { occurrenceCount: nextOccurrence, affectedTenantsCount: nextTenants.length };
        }),
      );
      this.markDbSuccess();
      return result;
    } catch (err) {
      this.markDbFailure();
      this.logger.warn(`Failed to persist system_error_issues row: ${(err as Error)?.message || err}`);
      return null;
    }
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
        if (!notifiedOk) {
          notifyError = sendRes?.message || 'telegram_send_failed';
        }
      }

      await this.persistUpsert(incident, {
        sendNow: policy.sendNow,
        notifiedOk,
        notifyError,
        escalated: Boolean(policy.escalationReason),
        nowMs,
      });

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
    const decision = classifyBackendException({
      status: input.status,
      code: input.code,
      message: input.message,
      rawErrorName: input.rawErrorName,
      rawErrorMessage: input.rawErrorMessage,
      pgCode: input.pgCode,
      pgTable: input.pgTable,
      pgColumn: input.pgColumn,
      pgConstraint: input.pgConstraint,
      method: input.method,
      path: input.path,
      isMaintenancePayload: input.isMaintenancePayload,
    });

    if (!decision.report) {
      return { accepted: false, reason: decision.reason };
    }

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

    const incident: NormalizedErrorIncident = {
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
    };

    return this.dispatchIncident(incident);
  }

  async recordFrontendError(input: RecordFrontendErrorInput): Promise<IncidentRecordResult> {
    const decision = classifyFrontendError({
      type: input.type,
      message: input.message,
      stack: input.stack,
      componentStack: input.componentStack,
      route: input.route,
      url: input.url,
      userAgent: input.userAgent,
      buildId: input.buildId,
      currentServerBuildId: this.currentServerBuildId(),
      apiStatus: input.apiStatus,
      apiCode: input.apiCode,
      chunkUrl: input.chunkUrl,
      isOffline: input.isOffline,
      platform: input.platform,
      source: 'online_frontend',
    });

    if (!decision.report) {
      return { accepted: false, reason: decision.reason };
    }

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

    const incident: NormalizedErrorIncident = {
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
      buildId: sanitizeTelemetryText(input.buildId || 'unknown', 80),
      platform,
      tenantId: input.tenantId || null,
      tenantName: tenantMeta.name,
      activityType: input.activityType || tenantMeta.activityType,
      userSummary: input.userSummary ? sanitizeTelemetryText(input.userSummary, 160) : null,
      requestId: input.requestId ? sanitizeTelemetryText(input.requestId, 80) : null,
      breadcrumbs: sanitizedBreadcrumbs,
      occurredAtIso: new Date(nowMs).toISOString(),
    };

    return this.dispatchIncident(incident);
  }

  async recordDesktopError(input: RecordDesktopErrorInput): Promise<IncidentRecordResult> {
    const nowMs = this.now();

    // Reject stale offline queue replays older than 7 days.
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

    // Deduplicate eventId replays via system_error_receipts.
    const cleanEventId = sanitizeTelemetryText(input.eventId || '', 80);
    if (cleanEventId && this.db && this.isCloudRuntime() && nowMs >= this.dbCircuitOpenUntil) {
      try {
        const inserted = await this.withDbTimeout(() =>
          runWithoutTenantScope('system-error-telemetry:receipt', async () => {
            const res = await this.db!.insertInto('system_error_receipts')
              .values({
                event_id: cleanEventId,
                machine_id: input.machineId.slice(0, 80),
              })
              .onConflict((oc) => oc.column('event_id').doNothing())
              .returning('event_id')
              .execute();
            return res.length > 0;
          }),
        );
        if (!inserted) {
          return { accepted: false, reason: 'duplicate_event_id', deduped: true };
        }
      } catch {
        // Non-blocking: continue even if receipt check times out.
      }
    }

    const decision = classifyDesktopError({
      source: input.source,
      type: input.type,
      message: input.message,
      stack: input.stack,
      componentStack: input.componentStack,
      route: input.route,
      url: input.url,
      code: input.code,
      status: input.status,
      pgCode: input.pgCode,
      pgTable: input.pgTable,
      pgColumn: input.pgColumn,
      pgConstraint: input.pgConstraint,
      method: input.method,
      path: input.path,
      apiStatus: input.apiStatus,
      apiCode: input.apiCode,
      appVersion: input.appVersion,
      runtimeMode: input.runtimeMode,
    });

    if (!decision.report) {
      return { accepted: false, reason: decision.reason };
    }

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

    const incident: NormalizedErrorIncident = {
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
    };

    return this.dispatchIncident(incident);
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

  /**
   * Retries up to 10 issues that failed Telegram delivery when Telegram was down.
   */
  async processPendingRetries(): Promise<{ retried: number; sent: number }> {
    if (!this.db || !this.telegramAlerts || !this.isCloudRuntime()) return { retried: 0, sent: 0 };
    const nowMs = this.now();
    if (nowMs < this.dbCircuitOpenUntil || nowMs < this.globalStormPausedUntil) return { retried: 0, sent: 0 };

    try {
      const rows = await runWithoutTenantScope('system-error-telemetry:retry-select', () =>
        this.db!.selectFrom('system_error_issues')
          .selectAll()
          .where('pending_notify', '=', true)
          .where('notify_attempts', '<', 5)
          .orderBy('last_seen_at', 'asc')
          .limit(10)
          .execute(),
      );

      let sent = 0;
      for (const row of rows) {
        const ctx = (
          row.sample_context_json && typeof row.sample_context_json === 'object' ? row.sample_context_json : {}
        ) as Record<string, any>;
        const html = formatSystemErrorTelegramHtml({
          incident: {
            fingerprint: row.fingerprint,
            source: row.source as SystemErrorSource,
            channelLabel: row.channel_label,
            category: row.category,
            severity: (row.severity as 'critical' | 'error' | 'warning') || 'error',
            title: row.title,
            errorCode: row.error_code,
            message: row.sample_message,
            stack: row.sample_stack,
            topFrames: Array.isArray(ctx.topFrames) ? ctx.topFrames : [],
            componentFrames: Array.isArray(ctx.componentFrames) ? ctx.componentFrames : [],
            route: row.route,
            method: typeof ctx.method === 'string' ? ctx.method : null,
            buildId: row.last_build_id,
            platform: ctx.platform,
            runtimeMode: ctx.runtimeMode,
            tenantId: row.last_tenant_id,
            tenantName: row.last_tenant_name,
            activityType: row.last_activity_type,
            machineId: typeof ctx.machineId === 'string' ? ctx.machineId : null,
            userSummary: row.last_user_summary,
            requestId: row.last_request_id,
            dbInfo: ctx.dbInfo || undefined,
            breadcrumbs: Array.isArray(ctx.breadcrumbs) ? ctx.breadcrumbs : undefined,
            occurredAtIso: new Date(row.last_seen_at).toISOString(),
          },
          occurrenceCount: Number(row.occurrence_count || 1),
          affectedTenantsCount: Number(row.affected_tenants_count || 1),
          suppressedBefore: Number(row.suppressed_since_notify || 0),
        });

        const res = await this.telegramAlerts.sendRawHtmlMessage(html).catch((err) => ({
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }));

        await runWithoutTenantScope('system-error-telemetry:retry-update', () =>
          this.db!.updateTable('system_error_issues')
            .set(
              res.ok
                ? {
                    pending_notify: false,
                    last_notified_at: new Date(),
                    suppressed_since_notify: 0,
                    last_notify_error: null,
                    updated_at: new Date(),
                  }
                : {
                    notify_attempts: Number(row.notify_attempts || 0) + 1,
                    last_notify_error: String(res.message || 'retry_failed').slice(0, 500),
                    updated_at: new Date(),
                  },
            )
            .where('id', '=', row.id)
            .execute(),
        );
        if (res.ok) sent += 1;
      }

      return { retried: rows.length, sent };
    } catch (err) {
      this.logger.warn(`Pending retry sweep skipped: ${(err as Error)?.message || err}`);
      return { retried: 0, sent: 0 };
    }
  }

  /**
   * Sends a single consolidated digest for suppressed occurrences over the last 4 hours.
   * Completely silent (0 Telegram messages) when nothing new was suppressed.
   */
  async sendSuppressedDigest(): Promise<{ sent: boolean; count: number }> {
    if (!this.db || !this.telegramAlerts || !this.isCloudRuntime()) return { sent: false, count: 0 };
    if (this.now() < this.dbCircuitOpenUntil) return { sent: false, count: 0 };

    try {
      const rows = await runWithoutTenantScope('system-error-telemetry:digest-select', () =>
        this.db!.selectFrom('system_error_issues')
          .select([
            'id',
            'fingerprint',
            'channel_label',
            'route',
            'error_code',
            'sample_message',
            'suppressed_since_notify',
            'occurrence_count',
            'affected_tenants_count',
            'last_tenant_name',
          ])
          .where('suppressed_since_notify', '>', 0)
          .where('pending_notify', '=', false)
          .orderBy('suppressed_since_notify', 'desc')
          .limit(30)
          .execute(),
      );

      if (rows.length === 0) return { sent: false, count: 0 };

      const html = formatSystemErrorDigestHtml(
        rows.map((r) => ({
          channelLabel: r.channel_label,
          route: r.route,
          errorCode: r.error_code,
          sampleMessage: r.sample_message,
          suppressedCount: Number(r.suppressed_since_notify || 0),
          totalCount: Number(r.occurrence_count || 0),
          affectedTenantsCount: Number(r.affected_tenants_count || 0),
          lastTenantName: r.last_tenant_name,
          fingerprint: r.fingerprint,
        })),
      );

      const res = await this.telegramAlerts.sendRawHtmlMessage(html);
      if (!res.ok) return { sent: false, count: rows.length };

      const ids = rows.map((r) => r.id);
      await runWithoutTenantScope('system-error-telemetry:digest-reset', () =>
        this.db!.updateTable('system_error_issues')
          .set({
            suppressed_since_notify: 0,
            last_notified_at: new Date(),
            updated_at: new Date(),
          })
          .where('id', 'in', ids)
          .execute(),
      );

      return { sent: true, count: rows.length };
    } catch (err) {
      this.logger.warn(`Digest sweep skipped: ${(err as Error)?.message || err}`);
      return { sent: false, count: 0 };
    }
  }

  /**
   * 90-day retention for idle system_error_issues + 14-day retention for system_error_receipts.
   */
  async pruneOldRecords(): Promise<void> {
    if (!this.db || !this.isCloudRuntime()) return;
    const issueCutoff = new Date(this.now() - ISSUE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const receiptCutoff = new Date(this.now() - RECEIPT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    try {
      await runWithoutTenantScope('system-error-telemetry:prune', async () => {
        await this.db!.deleteFrom('system_error_issues').where('last_seen_at', '<', issueCutoff).execute();
        await this.db!.deleteFrom('system_error_receipts').where('received_at', '<', receiptCutoff).execute();
      });
    } catch (err) {
      this.logger.warn(`Prune system error telemetry failed: ${(err as Error)?.message || err}`);
    }
  }
}
