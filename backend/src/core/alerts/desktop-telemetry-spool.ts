import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolveLogsDir } from '../logging/logs-dir';
import {
  sanitizeMultilineTelemetry,
  sanitizeTelemetryText,
  type DesktopRuntimeMode,
} from './system-error-classifier.engine';

const QUEUE_FILE_NAME = 'telemetry-queue.ndjson';
const MAX_QUEUE_BYTES = 512 * 1024;
const LOCAL_DEDUPE_WINDOW_MS = 15 * 60 * 1000;

export interface DesktopSpoolEventInput {
  source:
    | 'electron_renderer'
    | 'electron_main'
    | 'electron_backend'
    | 'electron_db'
    | 'electron_updater'
    | 'electron_print_code';
  type?: string;
  message: string;
  stack?: string;
  componentStack?: string;
  route?: string;
  method?: string;
  code?: string;
  status?: number;
  pgCode?: string;
  pgTable?: string;
  pgColumn?: string;
  pgConstraint?: string;
  apiStatus?: number;
  apiCode?: string;
  userSummary?: string;
  activityType?: string;
  requestId?: string;
  appVersion?: string;
  runtimeMode?: DesktopRuntimeMode;
  clientNodeId?: string;
  breadcrumbs?: Array<{ kind: string; label: string; status?: number }>;
  occurredAt?: string;
}

const recentLocalKeys = new Map<string, number>();

function pruneRecentKeys(now: number): void {
  if (recentLocalKeys.size < 200) return;
  for (const [key, ts] of recentLocalKeys.entries()) {
    if (now - ts > LOCAL_DEDUPE_WINDOW_MS) {
      recentLocalKeys.delete(key);
    }
  }
}

/**
 * Appends a sanitized error entry to the shared desktop NDJSON queue inside
 * `runtime/logs/telemetry-queue.ndjson`. Electron Main Process reads and
 * flushes this queue in the background whenever internet is reachable.
 *
 * Strictly non-blocking, crash-safe (append-only NDJSON), size-capped at 512KB,
 * and never touches PostgreSQL or blocks POS operations.
 */
export function appendDesktopTelemetrySpool(event: DesktopSpoolEventInput, logsDirOverride?: string): boolean {
  try {
    const now = Date.now();
    const dedupeKey = `${event.source}|${event.type || ''}|${event.code || ''}|${event.route || ''}|${sanitizeTelemetryText(event.message, 120)}`;
    const lastTs = recentLocalKeys.get(dedupeKey);
    if (lastTs && now - lastTs < LOCAL_DEDUPE_WINDOW_MS) {
      return false;
    }
    pruneRecentKeys(now);
    recentLocalKeys.set(dedupeKey, now);

    const logsDir = logsDirOverride || resolveLogsDir();
    fs.mkdirSync(logsDir, { recursive: true });
    const queuePath = path.join(logsDir, QUEUE_FILE_NAME);

    // Enforce 512KB cap by keeping the newest half if full (atomic rename).
    try {
      if (fs.existsSync(queuePath)) {
        const stats = fs.statSync(queuePath);
        if (stats.size >= MAX_QUEUE_BYTES) {
          const lines = fs.readFileSync(queuePath, 'utf8').split(/\r?\n/).filter(Boolean);
          const trimmed = lines.slice(-100).join('\n') + '\n';
          const tmp = `${queuePath}.tmp-${process.pid}`;
          fs.writeFileSync(tmp, trimmed, 'utf8');
          fs.renameSync(tmp, queuePath);
        }
      }
    } catch {
      // ignore cap trim errors
    }

    const record = {
      eventId: crypto.randomUUID(),
      source: event.source,
      type: sanitizeTelemetryText(event.type || '', 80) || undefined,
      message: sanitizeTelemetryText(event.message || 'Unknown desktop error', 400),
      stack: sanitizeMultilineTelemetry(event.stack, 1800) || undefined,
      componentStack: sanitizeMultilineTelemetry(event.componentStack, 900) || undefined,
      route: sanitizeTelemetryText(event.route || '', 200) || undefined,
      method: sanitizeTelemetryText(event.method || '', 16) || undefined,
      code: sanitizeTelemetryText(event.code || '', 80) || undefined,
      status: typeof event.status === 'number' ? event.status : undefined,
      pgCode: sanitizeTelemetryText(event.pgCode || '', 16) || undefined,
      pgTable: sanitizeTelemetryText(event.pgTable || '', 80) || undefined,
      pgColumn: sanitizeTelemetryText(event.pgColumn || '', 80) || undefined,
      pgConstraint: sanitizeTelemetryText(event.pgConstraint || '', 120) || undefined,
      apiStatus: typeof event.apiStatus === 'number' ? event.apiStatus : undefined,
      apiCode: sanitizeTelemetryText(event.apiCode || '', 80) || undefined,
      userSummary: sanitizeTelemetryText(event.userSummary || '', 160) || undefined,
      activityType: sanitizeTelemetryText(event.activityType || '', 64) || undefined,
      requestId: sanitizeTelemetryText(event.requestId || '', 80) || undefined,
      appVersion: sanitizeTelemetryText(event.appVersion || process.env.APP_VERSION || '', 40) || undefined,
      runtimeMode: event.runtimeMode || (process.env.ELECTRON_RUNTIME_MODE as DesktopRuntimeMode) || 'standalone',
      clientNodeId: sanitizeTelemetryText(event.clientNodeId || '', 64) || undefined,
      breadcrumbs: Array.isArray(event.breadcrumbs) ? event.breadcrumbs.slice(-5) : undefined,
      occurredAt: event.occurredAt || new Date(now).toISOString(),
    };

    fs.appendFileSync(queuePath, `\n${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
