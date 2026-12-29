import './boot-trace';
// Enable Node.js 22+ built-in V8 compile cache for accelerated startup
try {
  if (typeof enableCompileCache === 'function') {
    enableCompileCache();
  }
} catch {
  // Gracefully ignored on platforms without compile cache
}

import * as Sentry from '@sentry/node';
import { json, urlencoded, type Request, type Response, type NextFunction } from 'express';
import compression from 'compression';
import { enableCompileCache } from 'node:module';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { RequestContextInterceptor } from './common/interceptors/request-context.interceptor';
import { ResponseMetadataInterceptor } from './common/interceptors/response-metadata.interceptor';
import { requestValidationPipe } from './common/pipes/request-validation.pipe';
import { buildCorsOriginCallback } from './common/utils/cors-options.util';
import { TelegramAlertsService } from './core/alerts/telegram-alerts.service';
import { SystemErrorIncidentService } from './core/alerts/system-error-incident.service';
import { appendDesktopTelemetrySpool } from './core/alerts/desktop-telemetry-spool';
import { LoggerService } from './core/logging/logger.service';
import { isDesktopRuntimeMode } from './config/app-mode';
import { reportDesktopStartupFailure } from './database/desktop-upgrade-errors';
import { assertClusterGuard } from './config/cluster-guard';
import { JSON_BODY_LIMIT, MARKETPLACE_WEBHOOK_BODY_LIMIT } from './config/http-limits';
import { setupSwagger } from './config/swagger';
import { isSpaFallbackPath, resolveFrontendDistDir, shouldServeFrontendDist } from './config/desktop-static-frontend';

function formatErrorDetails(error: unknown): string {
  if (error instanceof Error) {
    return [
      `Failed to bootstrap application: ${error.message}`,
      `stack: ${error.stack ?? 'N/A'}`,
      `cause: ${String(error.cause ?? 'N/A')}`,
    ].join('\n');
  }

  return `Failed to bootstrap application: ${typeof error === 'string' ? error : JSON.stringify(error)}`;
}

import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';

async function bootstrap(): Promise<void> {
  // ADR04: refuse/warn before any state is built when a second instance
  // would split in-process auth cache, login limiter and job queue.
  assertClusterGuard();
  if (process.env.ERROR_TRACKING_ENABLED === 'true' && process.env.SENTRY_DSN) {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.SENTRY_ENVIRONMENT || 'production',
      release: process.env.SENTRY_RELEASE,
      tracesSampleRate: 0,
      profilesSampleRate: 0,
      beforeSend(event) {
        if (event.request?.headers) {
          const headers = event.request.headers;
          const sensitiveHeaders = ['authorization', 'cookie', 'session-id', 'csrf-token'];
          for (const key of Object.keys(headers)) {
            if (sensitiveHeaders.some((h) => key.toLowerCase().includes(h))) {
              headers[key] = '[REDACTED]';
            }
          }
        }

        if (event.request?.cookies) {
          event.request.cookies = { redacted: '[REDACTED]' };
        }

        if (event.request?.data) {
          try {
            const data = typeof event.request.data === 'string' ? JSON.parse(event.request.data) : event.request.data;
            if (data && typeof data === 'object') {
              const sensitiveKeys = ['password', 'token', 'secret', 'connection', 'smtp', 'db'];

              const deepRedact = (obj: any, sensitiveKeys: string[]): any => {
                if (!obj || typeof obj !== 'object') return obj;
                if (Array.isArray(obj)) return obj.map((item) => deepRedact(item, sensitiveKeys));
                const result = { ...obj };
                for (const key of Object.keys(result)) {
                  if (sensitiveKeys.some((sk) => key.toLowerCase().includes(sk))) {
                    result[key] = '[REDACTED]';
                  } else if (typeof result[key] === 'object') {
                    result[key] = deepRedact(result[key], sensitiveKeys);
                  }
                }
                return result;
              };

              const redactedData = deepRedact(data, sensitiveKeys);
              event.request.data = typeof event.request.data === 'string' ? JSON.stringify(redactedData) : redactedData;
            }
          } catch (e) {
            // ignore JSON parse errors
          }
        }
        return event;
      },
    });
  }

  if (process.env.IS_ELECTRON === 'true') {
    process.stdout.write(`[Backend] Modules loaded; initializing NestJS container at ${new Date().toISOString()}\n`);
  }
  // Desktop only: an app older than its database stops before any module starts.
  try {
    const { refuseNewerDesktopDatabase } = await import('./database/migration-runner');
    await refuseNewerDesktopDatabase();
  } catch (error) {
    await reportDesktopStartupFailure(error);
    throw error;
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });
  if (process.env.IS_ELECTRON === 'true') {
    process.stdout.write(`[Backend] NestJS container initialized at ${new Date().toISOString()}\n`);
  }

  const logger = app.get(LoggerService);
  app.useLogger(logger);

  const configService = app.get(ConfigService);

  // Express computes weak ETags for JSON responses and responds 304 to If-None-Match.
  // Authenticated master data must never enter a shared proxy cache.
  app.set('etag', 'weak');
  const revalidatedMasters = new Set([
    '/api/categories',
    '/api/units',
    '/api/payment-methods',
    '/api/settings',
    '/api/settings/locations',
    '/api/branches',
  ]);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' && revalidatedMasters.has(req.path)) {
      res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
      res.vary('Cookie');
      res.vary('Authorization');
      res.vary('X-Session-ID');
    }
    next();
  });

  // Marketplace webhook routes persist the payload before signature
  // verification: cap them at 1mb with a route-scoped parser mounted
  // BEFORE the global 10mb parser (body-parser marks the request
  // parsed, so the global parser then skips it). Oversize is a 413
  // at reception, before any DB storage.
  const marketplaceWebhookJson = json({
    limit: MARKETPLACE_WEBHOOK_BODY_LIMIT,
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (
      req.method === 'POST' &&
      /^\/api\/(v1\/)?storefront\/(webhooks\/marketplace|marketplaces\/webhook)\//.test(req.path)
    ) {
      marketplaceWebhookJson(req, res, next);
      return;
    }
    next();
  });

  app.use(
    json({
      limit: JSON_BODY_LIMIT,
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: '256kb' }));
  // compression@1.8.1 negotiates Brotli/gzip/deflate on Node 22; its default
  // Brotli quality is 4. Fail startup if the dependency is unavailable rather than
  // silently serving every large JSON payload uncompressed.
  app.use(compression({ threshold: 1024 }));

  app.useGlobalPipes(requestValidationPipe);
  let telegramAlerts: TelegramAlertsService | undefined;
  let incidentService: SystemErrorIncidentService | undefined;
  try {
    telegramAlerts = app.get(TelegramAlertsService, { strict: false });
  } catch {
    telegramAlerts = undefined;
  }
  try {
    incidentService = app.get(SystemErrorIncidentService, { strict: false });
  } catch {
    incidentService = undefined;
  }
  app.useGlobalFilters(new GlobalExceptionFilter(logger, telegramAlerts, undefined, incidentService));

  // Global process-level safety nets for errors outside HTTP requests (cron/async crashes).
  const isDesktop = isDesktopRuntimeMode(configService.get<string>('app.mode'));
  let processFatalHandled = false;
  process.on('unhandledRejection', (reason: unknown) => {
    logger.error('Unhandled Promise Rejection in backend process', reason instanceof Error ? reason : String(reason));
    if (isDesktop) {
      const err = reason instanceof Error ? reason : new Error(String(reason ?? 'Unhandled rejection'));
      appendDesktopTelemetrySpool({
        source: 'electron_backend',
        type: 'unhandledRejection',
        message: err.message,
        stack: err.stack,
        route: 'process:unhandledRejection',
      });
    } else if (incidentService) {
      void incidentService.recordProcessError('unhandledRejection', reason).catch(() => undefined);
    }
  });
  process.on('uncaughtException', (error: Error) => {
    logger.error('Uncaught Exception in backend process', error);
    if (processFatalHandled) return;
    processFatalHandled = true;
    if (isDesktop) {
      appendDesktopTelemetrySpool({
        source: 'electron_backend',
        type: 'uncaughtException',
        message: error?.message || String(error),
        stack: error?.stack,
        route: 'process:uncaughtException',
      });
      process.exit(1);
    } else if (incidentService) {
      void Promise.race([
        incidentService.recordProcessError('uncaughtException', error).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]).finally(() => {
        process.exit(1);
      });
    } else {
      process.exit(1);
    }
  });
  // PERF-1 (ARCHITECTURE_INVARIANTS.md §2.6): no global ClassSerializerInterceptor. Every response
  // here is a plain Kysely row/object (no @Exclude/@Expose on any response class), so it only deep-
  // copied each payload through class-transformer — measured ~100ms of blocked event loop per
  // 5,000-row response, on top of JSON.stringify. Hide fields by not selecting them instead.
  app.useGlobalInterceptors(new RequestContextInterceptor(), new ResponseMetadataInterceptor());

  app.enableShutdownHooks();

  const host = configService.getOrThrow<string>('app.host');
  const port = configService.getOrThrow<number>('app.port');

  const corsOrigins = configService
    .getOrThrow<string>('CORS_ORIGINS')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  // CORS policy lives in cors-options.util.ts (buildCorsOriginCallback):
  // public marketing paths allow the marketing origin + CORS_ORIGINS,
  // every other path (including GET /api/updates/*) allows CORS_ORIGINS
  // only. No origin is ever reflected back.
  app.enableCors(buildCorsOriginCallback(corsOrigins));

  const isDev = process.env.NODE_ENV === 'development' || !process.env.NODE_ENV;
  if (isDesktopRuntimeMode(configService.get<string>('app.mode')) || isDev) {
    if (process.env.SKIP_MIGRATIONS === 'true') {
      logger.log('Skipping migrations (SKIP_MIGRATIONS=true).');
    } else {
      logger.log('Running database migrations to ensure schema compatibility...');
      try {
        const { runMigrationCommand } = await import('./database/migration-runner');
        await runMigrationCommand('up');
        logger.log('Database migrations completed successfully.');

        try {
          const { PlanFeatureService } = await import('./core/auth/services/plan-feature.service');
          const planFeatureService = app.get(PlanFeatureService);
          await planFeatureService.refreshCache();
          logger.log('Plan features cache refreshed successfully.');
        } catch (e: any) {
          logger.warn(`Could not refresh plan features cache after migrations: ${e.message}`);
        }
      } catch (error) {
        logger.error('Failed to run database migrations during bootstrap', error);
        await reportDesktopStartupFailure(error);
        process.exit(1);
      }
    }
  }

  // API docs (INV-API-DOCS-SWAGGER, D12): mounted only when the gate allows
  // (API_DOCS_ENABLED=true AND non-production); otherwise the routes do not
  // exist at all. Logged only when mounted.
  if (setupSwagger(app)) {
    logger.log('API docs mounted at /api/docs (API_DOCS_ENABLED=true, non-production).');
  }

  // INV-CORE6-HTTP-KEEPALIVE: behind nginx/Cloudflare the backend
  // keep-alive must outlive the proxy idle timeout (65s) and
  // headersTimeout sit just above it, or reused sockets reset.
  const httpServer = app.getHttpServer();
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  // LAN server: serve the built frontend same-origin (cookies stay Lax/HttpOnly).
  if (shouldServeFrontendDist(configService.get<string>('app.mode'), process.env.ELECTRON_RUNTIME_MODE)) {
    const frontendDist = resolveFrontendDistDir();
    if (frontendDist) {
      app.useStaticAssets(frontendDist, { index: false, maxAge: '1h' });
      app.use((req: Request, res: Response, next: NextFunction) => {
        if (isSpaFallbackPath(req.method, req.path)) {
          res.sendFile(join(frontendDist, 'index.html'));
          return;
        }
        next();
      });
      logger.log(`Serving frontend dist same-origin for LAN server: ${frontendDist}`);
    } else {
      logger.warn('LAN server mode but frontend dist not found; browsers will only reach the API.');
    }
  }

  await app.listen(port, host);
  logger.log(`API bootstrap complete on ${host}:${port}`);
  console.log(`API bootstrap complete on ${host}:${port}`);

  if (typeof process.send === 'function') {
    process.send('ready');
  }

  // Electron clean shutdown: run the due safety backup, then exit so the
  // launcher can stop Postgres after us (never before the backup finishes).
  if (typeof process.send === 'function') {
    process.on('message', async (message: unknown) => {
      if ((message as { type?: string })?.type !== 'zs-shutdown-backup') return;
      try {
        const { SettingsBackupService } = await import('./modules/settings/services/settings-backup.service');
        const backupService = app.get(SettingsBackupService, { strict: false });
        await Promise.race([
          backupService.runShutdownSafetyBackup(),
          new Promise((resolve) => setTimeout(resolve, 25_000)),
        ]);
      } catch (error) {
        logger.warn(`Shutdown safety backup failed: ${(error as Error)?.message || error}`);
      } finally {
        process.send?.('zs-shutdown-backup-done');
        process.exit(0);
      }
    });
  }
}

bootstrap().catch((error: unknown) => {
  const details = formatErrorDetails(error);
  // Hostinger's runtime log viewer reliably captures stderr, while the app logger may
  // not be fully initialized when bootstrap/config validation fails.
  console.error(details);
  const logger = new LoggerService();
  logger.error(details);
  process.exit(1);
});
