import { ArgumentsHost, Catch, ExceptionFilter, Optional } from '@nestjs/common';
import type { Request, Response } from 'express';
import { mapToHttpException } from '../mappers/error.mapper';
import { escapeHtml } from '../utils/escape-html';
import { TelegramAlertsService } from '../../core/alerts/telegram-alerts.service';
import { SystemErrorIncidentService } from '../../core/alerts/system-error-incident.service';
import { classifyBackendException } from '../../core/alerts/system-error-classifier.engine';
import { appendDesktopTelemetrySpool } from '../../core/alerts/desktop-telemetry-spool';
import { isDesktopRuntimeMode } from '../../config/app-mode';
import { LoggerService } from '../../core/logging/logger.service';
import * as Sentry from '@sentry/node';
import { safeFetch } from '../utils/safe-fetch.util';

interface ThrottleEntry {
  lastSentAt: number;
  suppressedCount: number;
}

type RequestWithOptionalIdentity = Request & {
  authContext?: {
    tenantId?: unknown;
    userId?: unknown;
    username?: unknown;
    role?: unknown;
    activityType?: unknown;
    impersonatedBy?: unknown;
  };
  driver?: {
    tenantId?: unknown;
    id?: unknown;
    name?: unknown;
    username?: unknown;
  };
};

interface ExtractedIdentity {
  tenantId?: string;
  activityType?: string;
  userSummary?: string;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  static readonly TELEGRAM_THROTTLE_WINDOW_MS = 5 * 60 * 1000;
  private static readonly MAX_THROTTLE_ENTRIES = 1000;
  private readonly telegramThrottle = new Map<string, ThrottleEntry>();

  constructor(
    private readonly logger: LoggerService,
    @Optional() private readonly telegramAlerts?: TelegramAlertsService,
    @Optional() private readonly nowFn?: () => number,
    @Optional() private readonly incidentService?: SystemErrorIncidentService,
  ) {}

  private extractNestedPgMeta(
    exception: unknown,
    depth = 0,
  ): {
    code?: string;
    constraint?: string;
    table?: string;
    column?: string;
  } {
    if (!exception || typeof exception !== 'object' || depth > 4) return {};
    const candidate = exception as Record<string, unknown>;
    const hasPgField =
      typeof candidate.code === 'string' ||
      typeof candidate.constraint === 'string' ||
      typeof candidate.table === 'string' ||
      typeof candidate.column === 'string';
    if (hasPgField) {
      return {
        code: typeof candidate.code === 'string' ? candidate.code : undefined,
        constraint: typeof candidate.constraint === 'string' ? candidate.constraint : undefined,
        table: typeof candidate.table === 'string' ? candidate.table : undefined,
        column: typeof candidate.column === 'string' ? candidate.column : undefined,
      };
    }
    for (const next of [candidate.cause, candidate.originalError, candidate.error]) {
      const nested = this.extractNestedPgMeta(next, depth + 1);
      if (nested.code || nested.constraint || nested.table || nested.column) return nested;
    }
    return {};
  }

  private sanitizeError(exception: unknown): Record<string, unknown> {
    const candidate = (exception ?? {}) as Record<string, unknown>;
    const stack = typeof candidate.stack === 'string' ? candidate.stack : '';
    const stackFirstLine = stack ? stack.split('\n')[0]?.trim() : undefined;
    const pgMeta = this.extractNestedPgMeta(exception);

    return {
      name: typeof candidate.name === 'string' ? candidate.name : 'Error',
      message: typeof candidate.message === 'string' ? candidate.message : 'Unknown error',
      code: pgMeta.code,
      constraint: pgMeta.constraint,
      table: pgMeta.table,
      column: pgMeta.column,
      stackFirstLine,
      stack: stack || undefined,
    };
  }

  private sanitizeUrl(rawUrl: string): string {
    if (!rawUrl) return '';
    return rawUrl.replace(/([?&](?:token|password|pin|managerPin|secret)=)[^&]+/gi, '$1[REDACTED]');
  }

  private normalizePathForSignature(safePath: string): string {
    const pathname = (safePath || '/').split('?')[0] || '/';
    return pathname
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
      .replace(/\/\d+(?=\/|$)/g, '/:id');
  }

  private sanitizeAlertText(raw: string, maxLen = 240): string {
    return String(raw || '')
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_TOKEN]')
      .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, 'postgresql://[REDACTED]')
      .replace(
        /\b(password|passwd|secret|token|apikey|api_key|authorization|managerpin|pin)\s*[:=]\s*[^\s,;]+/gi,
        '$1=[REDACTED]',
      )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  private extractIdentity(request: Request): ExtractedIdentity {
    const typed = request as RequestWithOptionalIdentity;
    if (typed.authContext) {
      const tenantId =
        typeof typed.authContext.tenantId === 'string' && typed.authContext.tenantId.trim().length > 0
          ? typed.authContext.tenantId.trim()
          : undefined;
      const activityType =
        typeof typed.authContext.activityType === 'string' && typed.authContext.activityType.trim().length > 0
          ? typed.authContext.activityType.trim()
          : undefined;
      const username = typeof typed.authContext.username === 'string' ? typed.authContext.username.trim() : '';
      const role = typeof typed.authContext.role === 'string' ? typed.authContext.role.trim() : '';
      const userId = typed.authContext.userId != null ? String(typed.authContext.userId) : '';
      const imp =
        typed.authContext.impersonatedBy != null ? ` [impersonatedBy:#${typed.authContext.impersonatedBy}]` : '';
      const userParts = [username || (userId ? `#${userId}` : ''), role ? `(${role})` : ''].filter(Boolean).join(' ');
      return {
        tenantId,
        activityType,
        userSummary: userParts ? `${userParts}${imp}` : undefined,
      };
    }

    if (typed.driver) {
      const tenantId =
        typeof typed.driver.tenantId === 'string' && typed.driver.tenantId.trim().length > 0
          ? typed.driver.tenantId.trim()
          : undefined;
      const name =
        typeof typed.driver.name === 'string' && typed.driver.name.trim()
          ? typed.driver.name.trim()
          : typeof typed.driver.username === 'string' && typed.driver.username.trim()
            ? typed.driver.username.trim()
            : typed.driver.id != null
              ? `rep#${typed.driver.id}`
              : '';
      return {
        tenantId,
        userSummary: name ? `${name} (مندوب/فان)` : undefined,
      };
    }

    return {};
  }

  private pruneThrottleMap(now: number): void {
    if (this.telegramThrottle.size < GlobalExceptionFilter.MAX_THROTTLE_ENTRIES) {
      return;
    }
    for (const [key, entry] of this.telegramThrottle.entries()) {
      if (now - entry.lastSentAt >= GlobalExceptionFilter.TELEGRAM_THROTTLE_WINDOW_MS) {
        this.telegramThrottle.delete(key);
      }
    }
    if (this.telegramThrottle.size >= GlobalExceptionFilter.MAX_THROTTLE_ENTRIES) {
      const oldestKey = this.telegramThrottle.keys().next().value;
      if (oldestKey !== undefined) {
        this.telegramThrottle.delete(oldestKey);
      }
    }
  }

  private notifyTelegramServerErrorFallback(
    request: Request,
    safePath: string,
    status: number,
    requestId: unknown,
    sanitizedError: Record<string, unknown>,
  ): void {
    if (!this.telegramAlerts) return;
    try {
      const now = (this.nowFn ?? Date.now)();
      const method = String(request.method || 'UNKNOWN').toUpperCase();
      const normalizedPath = this.normalizePathForSignature(safePath);
      const errorName = this.sanitizeAlertText(String(sanitizedError.name || 'Error'), 80) || 'Error';
      const signature = `${method}::${normalizedPath}::${status}::${errorName}`;

      const existing = this.telegramThrottle.get(signature);
      if (existing && now - existing.lastSentAt < GlobalExceptionFilter.TELEGRAM_THROTTLE_WINDOW_MS) {
        existing.suppressedCount += 1;
        return;
      }

      const suppressedCount = existing?.suppressedCount ?? 0;
      this.pruneThrottleMap(now);
      this.telegramThrottle.set(signature, { lastSentAt: now, suppressedCount: 0 });

      const identity = this.extractIdentity(request);
      const cleanPath = this.sanitizeAlertText(safePath || '/', 200);
      const cleanMessage = this.sanitizeAlertText(String(sanitizedError.message || 'Unknown error'), 240);
      const cleanRequestId =
        typeof requestId === 'string' && requestId.trim().length > 0
          ? this.sanitizeAlertText(requestId, 80)
          : undefined;

      const title = `Server Error ${status} (${escapeHtml(method)} ${escapeHtml(normalizedPath)})`;
      const lines = [`المسار: <code>${escapeHtml(method)} ${escapeHtml(cleanPath)}</code>`, `الحالة: <b>${status}</b>`];
      if (identity.tenantId) {
        lines.push(`المنشأة: <code>${escapeHtml(identity.tenantId)}</code>`);
      }
      if (identity.userSummary) {
        lines.push(`المستخدم: <code>${escapeHtml(identity.userSummary)}</code>`);
      }
      lines.push(`الخطأ: <code>${escapeHtml(errorName)}: ${escapeHtml(cleanMessage)}</code>`);
      if (suppressedCount > 0) {
        lines.push(`ملاحظة: تم كبت <b>${suppressedCount}</b> تكرار(ات) مطابقة خلال نافذة الـ 5 دقائق السابقة.`);
      }

      const metadata: Record<string, string | number> = {
        method: escapeHtml(method),
        path: escapeHtml(normalizedPath),
        status,
        errorName: escapeHtml(errorName),
      };
      if (identity.tenantId) metadata.tenantId = escapeHtml(identity.tenantId);
      if (identity.userSummary) metadata.user = escapeHtml(identity.userSummary);
      if (cleanRequestId) metadata.requestId = escapeHtml(cleanRequestId);
      if (suppressedCount > 0) metadata.suppressedCount = suppressedCount;

      const pending = this.telegramAlerts.sendIncidentAlert(title, lines.join('\n'), 'critical', metadata);
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // non-blocking
    }
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    const mapped = mapToHttpException(exception);
    const status = mapped.getStatus();
    const body = mapped.getResponse();
    const requestId = request.headers['x-request-id'] ?? null;
    const sanitizedError = this.sanitizeError(exception);
    const safePath = this.sanitizeUrl(request.url);
    const bodyRecord =
      body && typeof body === 'object' ? (body as { message?: unknown; code?: unknown; error?: unknown }) : null;
    const mappedCode = typeof bodyRecord?.code === 'string' ? bodyRecord.code : undefined;
    const mappedMessage = typeof bodyRecord?.message === 'string' ? bodyRecord.message : undefined;
    const isMaintenancePayload =
      status === 503 && (bodyRecord?.error === 'maintenance' || bodyRecord?.code === 'maintenance');
    const identity = this.extractIdentity(request);

    if (status >= 500) {
      console.error(
        '[global-exception]',
        JSON.stringify({
          method: request.method,
          path: safePath,
          status,
          requestId,
          error: sanitizedError,
        }),
      );

      this.logger.error(
        {
          method: request.method,
          path: safePath,
          status,
          requestId,
          error: sanitizedError,
        },
        `Unhandled server error ${status}`,
      );

      if (process.env.ERROR_TRACKING_ENABLED === 'true') {
        Sentry.withScope((scope) => {
          scope.setExtra('requestId', requestId);
          scope.setExtra('path', safePath);
          Sentry.captureException(exception);
        });
      }

      const alertWebhookUrl = process.env.CRITICAL_ALERT_WEBHOOK_URL || process.env.ALERT_WEBHOOK_URL;
      if (alertWebhookUrl) {
        try {
          // Same redaction as the Telegram path: never send the raw
          // exception message to an external alert webhook.
          const alertMsg = this.sanitizeAlertText(String(sanitizedError.message || 'Unknown error'), 240);
          const alertRequestId =
            typeof requestId === 'string' && requestId.trim().length > 0
              ? this.sanitizeAlertText(requestId, 80)
              : requestId;
          safeFetch(alertWebhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: `🚨 **Critical Server Error (${status})**\n**Path:** \`${request.method} ${safePath}\`\n**Error:** \`${alertMsg}\`\n**RequestId:** \`${alertRequestId}\`\n**Timestamp:** ${new Date().toISOString()}`,
              path: safePath,
              method: request.method,
              requestId: alertRequestId,
              error: alertMsg,
            }),
          }).catch(() => undefined);
        } catch {
          // non-blocking
        }
      }
    } else {
      this.logger.warn(exception instanceof Error ? exception.message : 'Client error', {
        method: request.method,
        path: safePath,
        status,
        requestId,
        error: sanitizedError,
      });
    }

    // Silent telemetry dispatch (Cloud SaaS -> IncidentService; Electron Desktop -> local NDJSON spool).
    try {
      const desktopMode = isDesktopRuntimeMode(process.env.APP_MODE);
      if (desktopMode) {
        const decision = classifyBackendException({
          status,
          code: mappedCode,
          message: mappedMessage,
          rawErrorName: String(sanitizedError.name || 'Error'),
          rawErrorMessage: String(sanitizedError.message || ''),
          pgCode: typeof sanitizedError.code === 'string' ? sanitizedError.code : undefined,
          pgTable: typeof sanitizedError.table === 'string' ? sanitizedError.table : undefined,
          pgColumn: typeof sanitizedError.column === 'string' ? sanitizedError.column : undefined,
          pgConstraint: typeof sanitizedError.constraint === 'string' ? sanitizedError.constraint : undefined,
          method: request.method,
          path: safePath,
          isMaintenancePayload,
        });
        if (decision.report) {
          appendDesktopTelemetrySpool({
            source: 'electron_backend',
            type: decision.category,
            message: String(sanitizedError.message || mappedMessage || 'Desktop backend error'),
            stack: typeof sanitizedError.stack === 'string' ? sanitizedError.stack : undefined,
            route: safePath,
            method: request.method,
            code: mappedCode,
            status,
            pgCode: typeof sanitizedError.code === 'string' ? sanitizedError.code : undefined,
            pgTable: typeof sanitizedError.table === 'string' ? sanitizedError.table : undefined,
            pgColumn: typeof sanitizedError.column === 'string' ? sanitizedError.column : undefined,
            pgConstraint: typeof sanitizedError.constraint === 'string' ? sanitizedError.constraint : undefined,
            userSummary: identity.userSummary,
            activityType: identity.activityType,
            requestId: typeof requestId === 'string' ? requestId : undefined,
          });
        }
      } else if (this.incidentService) {
        void this.incidentService
          .recordBackendError({
            status,
            code: mappedCode,
            message: mappedMessage || String(sanitizedError.message || 'Server error'),
            rawErrorName: String(sanitizedError.name || 'Error'),
            rawErrorMessage: String(sanitizedError.message || ''),
            stack: typeof sanitizedError.stack === 'string' ? sanitizedError.stack : undefined,
            pgCode: typeof sanitizedError.code === 'string' ? sanitizedError.code : undefined,
            pgTable: typeof sanitizedError.table === 'string' ? sanitizedError.table : undefined,
            pgColumn: typeof sanitizedError.column === 'string' ? sanitizedError.column : undefined,
            pgConstraint: typeof sanitizedError.constraint === 'string' ? sanitizedError.constraint : undefined,
            method: request.method,
            path: safePath,
            isMaintenancePayload,
            tenantId: identity.tenantId,
            activityType: identity.activityType,
            userSummary: identity.userSummary,
            requestId: typeof requestId === 'string' ? requestId : undefined,
          })
          .catch(() => undefined);
      } else if (status >= 500) {
        this.notifyTelegramServerErrorFallback(request, safePath, status, requestId, sanitizedError);
      }
    } catch {
      // telemetry must never interfere with HTTP error response
    }

    /* INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: the wire
     * payload carries message + code at the top level as well as
     * nested under `error`, so every error resolver — including a
     * stale tab whose resolver reads only payload.message/code —
     * names the specific refusal instead of the generic sentence
     * (live bafc4d22 follow-up: box still generic). */
    response.status(status).json({
      statusCode: status,
      message: mappedMessage,
      code: mappedCode,
      error: body,
      timestamp: new Date().toISOString(),
      path: request.url,
      requestId,
    });
  }
}
