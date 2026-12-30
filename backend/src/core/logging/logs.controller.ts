import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Optional,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerService } from './logger.service';
import { InMemoryRateLimitService } from '../../common/security/in-memory-rate-limit.service';
import { resolveClientIp } from '../../common/middleware/storefront-public-rate-limit.middleware';
import { SessionService } from '../auth/services/session.service';
import { runWithoutTenantScope } from '../tenant/tenant-scope.storage';
import { isDesktopRuntimeMode } from '../../config/app-mode';
import { SystemErrorIncidentService } from '../alerts/system-error-incident.service';
import {
  classifyFrontendError,
  type DesktopRuntimeMode,
  type ErrorBreadcrumb,
  type SystemErrorSource,
} from '../alerts/system-error-classifier.engine';
import { verifyDesktopLicenseHeader } from '../alerts/desktop-telemetry-auth.engine';
import { appendDesktopTelemetrySpool } from '../alerts/desktop-telemetry-spool';
import { DesktopTelemetryBatchDto } from './dto/desktop-telemetry.dto';

const MAX_FRONTEND_ERROR_BYTES = 10 * 1024;
const MAX_DESKTOP_TELEMETRY_BYTES = 32 * 1024;
const MAX_DESKTOP_BATCH_EVENTS = 15;

type MinimalReq = {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
};

interface LocalMemoryBucket {
  count: number;
  resetAt: number;
}

const VALID_DESKTOP_SOURCES = new Set<string>([
  'electron_renderer',
  'electron_main',
  'electron_backend',
  'electron_db',
  'electron_updater',
  'electron_print_code',
]);

function parseCookieHeader(cookieHeader: string | string[] | undefined, name: string): string {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (typeof raw !== 'string' || !raw) return '';
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) {
      try {
        return decodeURIComponent(trimmed.slice(name.length + 1));
      } catch {
        return '';
      }
    }
  }
  return '';
}

function readSingleHeader(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return '';
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = String(ip || '')
    .trim()
    .replace(/^::ffff:/i, '');
  if (!clean || clean === '::1' || clean === '127.0.0.1' || clean === 'localhost') return true;
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return (
    parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168)
  );
}

function isLoopbackIp(ip: string): boolean {
  const clean = String(ip || '')
    .trim()
    .replace(/^::ffff:/i, '');
  return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost';
}

function sanitizeBreadcrumbs(raw: unknown): ErrorBreadcrumb[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .slice(-5)
    .map((item): ErrorBreadcrumb => {
      const kind: ErrorBreadcrumb['kind'] = item.kind === 'api' ? 'api' : item.kind === 'action' ? 'action' : 'route';
      return {
        kind,
        label: typeof item.label === 'string' ? item.label.slice(0, 120) : '',
        ...(typeof item.status === 'number' && Number.isFinite(item.status) ? { status: item.status } : {}),
      };
    })
    .filter((b) => Boolean(b.label));
}

@Controller(['api/logs', 'api/v1/logs'])
export class LogsController {
  private readonly fallbackBuckets = new Map<string, LocalMemoryBucket>();

  constructor(
    private readonly logger: LoggerService,
    private readonly rateLimit: InMemoryRateLimitService,
    @Optional() private readonly sessionService?: SessionService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly incidentService?: SystemErrorIncidentService,
  ) {}

  private hitMemoryBucket(key: string, limit: number, windowSeconds: number): boolean {
    const now = Date.now();
    if (this.fallbackBuckets.size > 2000) {
      for (const [k, b] of this.fallbackBuckets.entries()) {
        if (b.resetAt <= now) this.fallbackBuckets.delete(k);
      }
      if (this.fallbackBuckets.size > 2000) this.fallbackBuckets.clear();
    }
    const existing = this.fallbackBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      this.fallbackBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
      return true;
    }
    existing.count += 1;
    return existing.count <= limit;
  }

  /**
   * Read-only optional session identity lookup for error attribution.
   * NEVER clears cookies, NEVER enforces CSRF, and NEVER throws 401/403 so
   * reporting a UI error can never log out an active cashier or user.
   */
  private async resolveOptionalSession(
    req: MinimalReq,
    desktopMode: boolean,
  ): Promise<{ tenantId?: string; activityType?: string; userSummary?: string }> {
    if (!this.sessionService || !req?.headers) return {};
    try {
      const cookieName = this.configService?.get<string>('SESSION_COOKIE_NAME')?.trim() || 'session_id';
      let sessionId = parseCookieHeader(req.headers['cookie'], cookieName);
      if (!sessionId && desktopMode) {
        sessionId = readSingleHeader(req.headers['x-session-id']);
      }
      if (!sessionId) return {};

      const auth = await runWithoutTenantScope('logs:optional-session-resolve', () =>
        this.sessionService!.resolveAuthContext(sessionId),
      );
      if (!auth) return {};

      const imp = auth.impersonatedBy != null ? ` [impersonatedBy:#${auth.impersonatedBy}]` : '';
      const userParts = [auth.username || `#${auth.userId}`, auth.role ? `(${auth.role})` : '']
        .filter(Boolean)
        .join(' ');
      return {
        tenantId: auth.tenantId,
        activityType: auth.activityType,
        userSummary: userParts ? `${userParts}${imp}` : undefined,
      };
    } catch {
      return {};
    }
  }

  @Post('frontend-error')
  async logFrontendError(@Body() payload: unknown, @Req() req: MinimalReq): Promise<{ ok: true }> {
    // Raw `req.ip` behind nginx is the proxy address: one shared
    // 10/min bucket for every browser. Resolve the real client IP
    // the same way the login/storefront limiters do.
    const clientIp = resolveClientIp(req?.ip || req?.socket?.remoteAddress, req?.headers?.['x-real-ip']);
    let allowed = true;
    try {
      const rate = await this.rateLimit.hit(`frontend-error:${clientIp}`, 10, 60);
      allowed = rate.allowed;
    } catch {
      // Never turn a DB outage into a recursive 500 error storm on the error sink.
      allowed = this.hitMemoryBucket(`frontend-error:${clientIp}`, 10, 60);
    }
    if (!allowed) {
      throw new HttpException('Too many frontend error reports', HttpStatus.TOO_MANY_REQUESTS);
    }
    const serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_FRONTEND_ERROR_BYTES) {
      throw new BadRequestException('Frontend error payload is too large or invalid');
    }

    this.logger.error({ source: 'frontend', ip: clientIp, payload }, 'Frontend Error Logged');

    const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    if (!record) return { ok: true };

    const desktopMode = isDesktopRuntimeMode(this.configService?.get<string>('APP_MODE') || process.env.APP_MODE);
    const identity = await this.resolveOptionalSession(req, desktopMode);
    const requestId = readSingleHeader(req?.headers?.['x-request-id']) || undefined;
    const breadcrumbs = sanitizeBreadcrumbs(record.breadcrumbs);
    const apiStatus =
      typeof record.apiStatus === 'number' && Number.isFinite(record.apiStatus) ? record.apiStatus : undefined;
    const apiCode = typeof record.apiCode === 'string' ? record.apiCode : undefined;

    if (desktopMode) {
      const decision = classifyFrontendError({
        type: typeof record.type === 'string' ? record.type : undefined,
        message: typeof record.message === 'string' ? record.message : undefined,
        stack: typeof record.stack === 'string' ? record.stack : undefined,
        componentStack: typeof record.componentStack === 'string' ? record.componentStack : undefined,
        route: typeof record.route === 'string' ? record.route : undefined,
        url: typeof record.url === 'string' ? record.url : undefined,
        userAgent: typeof record.userAgent === 'string' ? record.userAgent : undefined,
        buildId: typeof record.buildId === 'string' ? record.buildId : undefined,
        chunkUrl: typeof record.chunkUrl === 'string' ? record.chunkUrl : undefined,
        apiStatus,
        apiCode,
        isOffline: record.isOffline === true,
        platform: 'electron',
        source: 'electron_renderer',
      });
      if (decision.report) {
        const runtimeMode: DesktopRuntimeMode = !isLoopbackIp(clientIp)
          ? 'lan_client'
          : (process.env.ELECTRON_RUNTIME_MODE as DesktopRuntimeMode) || 'standalone';
        appendDesktopTelemetrySpool({
          source: 'electron_renderer',
          type: typeof record.type === 'string' ? record.type : decision.category,
          message: typeof record.message === 'string' ? record.message : 'Renderer error',
          stack: typeof record.stack === 'string' ? record.stack : undefined,
          componentStack: typeof record.componentStack === 'string' ? record.componentStack : undefined,
          route:
            typeof record.route === 'string' ? record.route : typeof record.url === 'string' ? record.url : undefined,
          apiStatus,
          apiCode,
          userSummary: identity.userSummary,
          activityType: identity.activityType,
          requestId,
          appVersion: typeof record.buildId === 'string' ? record.buildId : undefined,
          runtimeMode,
          clientNodeId: !isLoopbackIp(clientIp) ? clientIp : undefined,
          breadcrumbs,
        });
      }
      return { ok: true };
    }

    if (this.incidentService) {
      void this.incidentService
        .recordFrontendError({
          type: typeof record.type === 'string' ? record.type : undefined,
          message: typeof record.message === 'string' ? record.message : undefined,
          stack: typeof record.stack === 'string' ? record.stack : undefined,
          componentStack: typeof record.componentStack === 'string' ? record.componentStack : undefined,
          route: typeof record.route === 'string' ? record.route : undefined,
          url: typeof record.url === 'string' ? record.url : undefined,
          userAgent:
            typeof record.userAgent === 'string'
              ? record.userAgent
              : readSingleHeader(req?.headers?.['user-agent']) || undefined,
          buildId: typeof record.buildId === 'string' ? record.buildId : undefined,
          appVersion: typeof record.appVersion === 'string' ? record.appVersion : undefined,
          chunkUrl: typeof record.chunkUrl === 'string' ? record.chunkUrl : undefined,
          apiStatus,
          apiCode,
          isOffline: record.isOffline === true,
          platform: typeof record.platform === 'string' ? record.platform : undefined,
          breadcrumbs,
          tenantId: identity.tenantId,
          activityType: identity.activityType,
          userSummary: identity.userSummary,
          requestId,
        })
        .catch(() => undefined);
    }

    return { ok: true };
  }

  /**
   * Cloud SaaS ingestion endpoint for Electron offline desktop error reports.
   * Authenticated exclusively via Ed25519-signed license header `X-ZS-License`
   * (zero Telegram bot tokens ever live in Electron).
   */
  @Post('desktop-errors')
  async ingestDesktopErrors(
    @Body() payload: DesktopTelemetryBatchDto,
    @Req() req: MinimalReq,
  ): Promise<{ ok: true; acceptedIds: string[]; acceptedCount: number; skippedCount: number }> {
    const desktopMode = isDesktopRuntimeMode(this.configService?.get<string>('APP_MODE') || process.env.APP_MODE);
    if (desktopMode) {
      throw new BadRequestException('Desktop telemetry ingestion is Cloud SaaS only');
    }

    const clientIp = resolveClientIp(req?.ip || req?.socket?.remoteAddress, req?.headers?.['x-real-ip']);
    if (!this.hitMemoryBucket(`desktop-errors:ip:${clientIp}`, 30, 60)) {
      throw new HttpException('Too many desktop telemetry requests', HttpStatus.TOO_MANY_REQUESTS);
    }

    const auth = verifyDesktopLicenseHeader(req?.headers?.['x-zs-license']);
    if (!auth.ok) {
      if (auth.reason === 'blocked') {
        throw new ForbiddenException('Desktop telemetry license is blocked');
      }
      throw new UnauthorizedException('Valid signed Electron license header is required');
    }

    if (!this.hitMemoryBucket(`desktop-errors:machine:${auth.machineId}`, 20, 60)) {
      throw new HttpException('Desktop telemetry rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }

    const serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_DESKTOP_TELEMETRY_BYTES) {
      throw new BadRequestException('Desktop telemetry payload is too large or invalid');
    }

    const rawBody = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const rawEvents = Array.isArray(rawBody?.events)
      ? rawBody.events.slice(0, MAX_DESKTOP_BATCH_EVENTS)
      : rawBody
        ? [rawBody]
        : [];

    const acceptedIds: string[] = [];
    let acceptedCount = 0;
    let skippedCount = 0;

    for (const item of rawEvents) {
      if (!item || typeof item !== 'object') {
        skippedCount += 1;
        continue;
      }
      const ev = item as Record<string, unknown>;
      const eventId = typeof ev.eventId === 'string' ? ev.eventId.trim().slice(0, 80) : '';
      const sourceRaw = typeof ev.source === 'string' ? ev.source.trim() : '';
      if (!VALID_DESKTOP_SOURCES.has(sourceRaw)) {
        skippedCount += 1;
        if (eventId) acceptedIds.push(eventId);
        continue;
      }

      if (this.incidentService) {
        const res = await this.incidentService.recordDesktopError({
          eventId: eventId || undefined,
          source: sourceRaw as Exclude<SystemErrorSource, 'online_backend' | 'online_frontend' | 'online_process'>,
          type: typeof ev.type === 'string' ? ev.type : undefined,
          message: typeof ev.message === 'string' ? ev.message : undefined,
          stack: typeof ev.stack === 'string' ? ev.stack : undefined,
          componentStack: typeof ev.componentStack === 'string' ? ev.componentStack : undefined,
          route: typeof ev.route === 'string' ? ev.route : undefined,
          url: typeof ev.url === 'string' ? ev.url : undefined,
          method: typeof ev.method === 'string' ? ev.method : undefined,
          path: typeof ev.path === 'string' ? ev.path : undefined,
          code: typeof ev.code === 'string' ? ev.code : undefined,
          status: typeof ev.status === 'number' ? ev.status : undefined,
          pgCode: typeof ev.pgCode === 'string' ? ev.pgCode : undefined,
          pgTable: typeof ev.pgTable === 'string' ? ev.pgTable : undefined,
          pgColumn: typeof ev.pgColumn === 'string' ? ev.pgColumn : undefined,
          pgConstraint: typeof ev.pgConstraint === 'string' ? ev.pgConstraint : undefined,
          apiStatus: typeof ev.apiStatus === 'number' ? ev.apiStatus : undefined,
          apiCode: typeof ev.apiCode === 'string' ? ev.apiCode : undefined,
          appVersion: typeof ev.appVersion === 'string' ? ev.appVersion : undefined,
          runtimeMode: typeof ev.runtimeMode === 'string' ? ev.runtimeMode : undefined,
          machineId: auth.machineId,
          customerName: auth.customerName,
          activityType: typeof ev.activityType === 'string' ? ev.activityType : undefined,
          userSummary: typeof ev.userSummary === 'string' ? ev.userSummary : undefined,
          requestId: typeof ev.requestId === 'string' ? ev.requestId : undefined,
          breadcrumbs: sanitizeBreadcrumbs(ev.breadcrumbs),
          occurredAt: typeof ev.occurredAt === 'string' ? ev.occurredAt : undefined,
        });
        if (res.accepted) acceptedCount += 1;
        else skippedCount += 1;
      }

      if (eventId) acceptedIds.push(eventId);
    }

    return { ok: true, acceptedIds, acceptedCount, skippedCount };
  }

  /**
   * Local LAN relay (active ONLY on Electron `lan_server` installations).
   * Receives Electron main-process / crash reports from `lan_client` cashiers
   * on the shop LAN and appends them to the server's NDJSON queue for signed upload.
   */
  @Post('desktop-lan-relay')
  async relayLanDesktopErrors(
    @Body() payload: DesktopTelemetryBatchDto,
    @Req() req: MinimalReq,
  ): Promise<{ ok: true; acceptedIds: string[] }> {
    const desktopMode = isDesktopRuntimeMode(this.configService?.get<string>('APP_MODE') || process.env.APP_MODE);
    if (!desktopMode || process.env.ELECTRON_RUNTIME_MODE !== 'lan_server') {
      throw new ForbiddenException('LAN telemetry relay is enabled on desktop LAN server only');
    }

    const clientIp = req?.socket?.remoteAddress || req?.ip || '';
    if (!isPrivateOrLoopbackIp(clientIp)) {
      throw new ForbiddenException('LAN telemetry relay accepts private LAN addresses only');
    }
    if (!this.hitMemoryBucket(`desktop-lan-relay:${clientIp}`, 20, 60)) {
      throw new HttpException('Too many LAN telemetry relay requests', HttpStatus.TOO_MANY_REQUESTS);
    }

    const serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_DESKTOP_TELEMETRY_BYTES) {
      throw new BadRequestException('LAN telemetry payload is too large');
    }

    const rawBody = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const rawEvents = Array.isArray(rawBody?.events)
      ? rawBody.events.slice(0, MAX_DESKTOP_BATCH_EVENTS)
      : rawBody
        ? [rawBody]
        : [];

    const acceptedIds: string[] = [];
    for (const item of rawEvents) {
      if (!item || typeof item !== 'object') continue;
      const ev = item as Record<string, unknown>;
      const eventId = typeof ev.eventId === 'string' ? ev.eventId.trim().slice(0, 80) : '';
      const sourceRaw = typeof ev.source === 'string' ? ev.source.trim() : '';
      if (!VALID_DESKTOP_SOURCES.has(sourceRaw)) continue;

      appendDesktopTelemetrySpool({
        source: sourceRaw as
          | 'electron_renderer'
          | 'electron_main'
          | 'electron_backend'
          | 'electron_db'
          | 'electron_updater'
          | 'electron_print_code',
        type: typeof ev.type === 'string' ? ev.type : undefined,
        message: typeof ev.message === 'string' ? ev.message : 'LAN client error',
        stack: typeof ev.stack === 'string' ? ev.stack : undefined,
        componentStack: typeof ev.componentStack === 'string' ? ev.componentStack : undefined,
        route: typeof ev.route === 'string' ? ev.route : undefined,
        code: typeof ev.code === 'string' ? ev.code : undefined,
        appVersion: typeof ev.appVersion === 'string' ? ev.appVersion : undefined,
        runtimeMode: 'lan_client',
        clientNodeId: clientIp.replace(/^::ffff:/i, ''),
        occurredAt: typeof ev.occurredAt === 'string' ? ev.occurredAt : undefined,
      });
      if (eventId) acceptedIds.push(eventId);
    }

    return { ok: true, acceptedIds };
  }
}
