import { ArgumentsHost, Catch, ExceptionFilter, Optional } from '@nestjs/common';
import type { Request, Response } from 'express';
import { mapToHttpException } from '../mappers/error.mapper';
import { escapeHtml } from '../utils/escape-html';
import { TelegramAlertsService } from '../../core/alerts/telegram-alerts.service';
import { LoggerService } from '../../core/logging/logger.service';
import * as Sentry from '@sentry/node';
import { safeFetch } from '../utils/safe-fetch.util';

interface ThrottleEntry {
  lastSentAt: number;
  suppressedCount: number;
}

type RequestWithOptionalIdentity = Request & {
  authContext?: { tenantId?: unknown };
  driver?: { tenantId?: unknown };
};

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  static readonly TELEGRAM_THROTTLE_WINDOW_MS = 5 * 60 * 1000;
  private static readonly MAX_THROTTLE_ENTRIES = 1000;
  private readonly telegramThrottle = new Map<string, ThrottleEntry>();

  constructor(
    private readonly logger: LoggerService,
    @Optional() private readonly telegramAlerts?: TelegramAlertsService,
    @Optional() private readonly nowFn?: () => number,
  ) {}

  private sanitizeError(exception: unknown): Record<string, unknown> {
    const candidate = (exception ?? {}) as Record<string, unknown>;
    const stack = typeof candidate.stack === 'string' ? candidate.stack : '';
    const stackFirstLine = stack ? stack.split('\n')[0]?.trim() : undefined;

    return {
      name: typeof candidate.name === 'string' ? candidate.name : 'Error',
      message: typeof candidate.message === 'string' ? candidate.message : 'Unknown error',
      code: typeof candidate.code === 'string' ? candidate.code : undefined,
      constraint: typeof candidate.constraint === 'string' ? candidate.constraint : undefined,
      table: typeof candidate.table === 'string' ? candidate.table : undefined,
      column: typeof candidate.column === 'string' ? candidate.column : undefined,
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

  private extractTenantId(request: Request): string | undefined {
    const typed = request as RequestWithOptionalIdentity;
    const authTenant = typed.authContext?.tenantId;
    if (typeof authTenant === 'string' && authTenant.trim().length > 0) {
      return authTenant.trim();
    }
    const driverTenant = typed.driver?.tenantId;
    if (typeof driverTenant === 'string' && driverTenant.trim().length > 0) {
      return driverTenant.trim();
    }
    return undefined;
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

  private notifyTelegramServerError(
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

      const tenantId = this.extractTenantId(request);
      const cleanPath = this.sanitizeAlertText(safePath || '/', 200);
      const cleanMessage = this.sanitizeAlertText(String(sanitizedError.message || 'Unknown error'), 240);
      const cleanRequestId =
        typeof requestId === 'string' && requestId.trim().length > 0
          ? this.sanitizeAlertText(requestId, 80)
          : undefined;

      const title = `Server Error ${status} (${escapeHtml(method)} ${escapeHtml(normalizedPath)})`;
      const lines = [`المسار: <code>${escapeHtml(method)} ${escapeHtml(cleanPath)}</code>`, `الحالة: <b>${status}</b>`];
      if (tenantId) {
        lines.push(`المنشأة: <code>${escapeHtml(tenantId)}</code>`);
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
      if (tenantId) metadata.tenantId = escapeHtml(tenantId);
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

      this.notifyTelegramServerError(request, safePath, status, requestId, sanitizedError);
    } else {
      this.logger.warn(exception instanceof Error ? exception.message : 'Client error', {
        method: request.method,
        path: safePath,
        status,
        requestId,
        error: sanitizedError,
      });
    }

    /* INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: the wire
     * payload carries message + code at the top level as well as
     * nested under `error`, so every error resolver — including a
     * stale tab whose resolver reads only payload.message/code —
     * names the specific refusal instead of the generic sentence
     * (live bafc4d22 follow-up: box still generic). */
    const bodyRecord = body && typeof body === 'object' ? (body as { message?: unknown; code?: unknown }) : null;
    response.status(status).json({
      statusCode: status,
      message: typeof bodyRecord?.message === 'string' ? bodyRecord.message : undefined,
      code: typeof bodyRecord?.code === 'string' ? bodyRecord.code : undefined,
      error: body,
      timestamp: new Date().toISOString(),
      path: request.url,
      requestId,
    });
  }
}
