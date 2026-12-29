'use strict';

/**
 * Silent crash-safe desktop error telemetry queue for Electron (Main Process).
 *
 * Architectural guarantees:
 * - Zero Telegram bot tokens ever live in Electron.
 * - Authenticated to Cloud SaaS exclusively via the Ed25519-signed license
 *   code (`X-ZS-License`) already stored in `license.zslic`.
 * - `lan_client` nodes never call the internet; they relay to their shop's
 *   `lan_server` over LAN (`POST /api/logs/desktop-lan-relay`), which signs
 *   and uploads when online.
 * - Append-only NDJSON file (`runtime/logs/telemetry-queue.ndjson`) survives
 *   abrupt power loss and works even when PostgreSQL or the local backend
 *   fails to start.
 * - Strictly non-blocking: 3.5s AbortController timeout, exponential backoff
 *   when offline (up to 6h), zero `navigator.onLine`, zero shutdown delay.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_CLOUD_TELEMETRY_URL = 'https://app.zsystemai.com/api/logs/desktop-errors';
const QUEUE_FILE_NAME = 'telemetry-queue.ndjson';
const LAST_UPDATER_MARKER = 'telemetry-last-updater-run.txt';

const MAX_QUEUE_BYTES = 512 * 1024;
const MAX_QUEUE_ENTRIES = 200;
const MAX_BATCH_EVENTS = 10;
const MAX_BATCH_BYTES = 26 * 1024;
const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEDUPE_WINDOW_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3500;
const INITIAL_DELAY_MS = 30 * 1000;
const BACKOFF_STEPS_MS = [15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];

const PRINT_CODE_BUG_PATTERN =
  /(?:invalid print document|typeerror|referenceerror|syntaxerror|cannot read propert|enoent.*kick-drawer|cannot find module|powershell.*parse|print document failed to load)/i;
const PRINT_HARDWARE_NOISE_PATTERN =
  /(?:connection timeout|timed out|econnrefused|ehostunreach|enetunreach|etimedout|printer not found|no default printer|print failed|spooler service is not running|offline|out of paper|drawer printer must be a lan address)/i;

function sanitizeText(raw, maxLen = 400) {
  return String(raw == null ? '' : raw)
    .split('\0')
    .join('')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_BOT_TOKEN]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, 'postgresql://[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2')
    .replace(
      /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|apikey|api_key|authorization|cookie|session_id|managerpin|pin)[A-Za-z0-9_-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeStack(raw, maxLen = 1800) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return raw
    .split(/\r?\n/)
    .map((l) => sanitizeText(l, 240))
    .filter(Boolean)
    .join('\n')
    .slice(0, maxLen);
}

function isReportablePrintCodeBug(errorMessage) {
  const msg = String(errorMessage || '').trim();
  if (!msg) return false;
  return PRINT_CODE_BUG_PATTERN.test(msg) && !PRINT_HARDWARE_NOISE_PATTERN.test(msg);
}

class DesktopErrorTelemetry {
  constructor({
    getLogsDir,
    getAppVersion,
    readLicenseCode,
    getRuntimeConfig,
    cloudUrl,
    log = console,
    nowFn = () => Date.now(),
  }) {
    this.getLogsDir = getLogsDir;
    this.getAppVersion = getAppVersion;
    this.readLicenseCode = readLicenseCode;
    this.getRuntimeConfig = getRuntimeConfig;
    this.cloudUrl = cloudUrl || null;
    this.log = log;
    this.nowFn = nowFn;
    this.recentKeys = new Map();
    this.timer = null;
    this.isFlushing = false;
    this.stopped = false;
    this.failureStreak = 0;
  }

  getQueuePath() {
    return path.join(this.getLogsDir(), QUEUE_FILE_NAME);
  }

  _resolveCloudEndpoint() {
    const envUrl = typeof process.env.ZS_TELEMETRY_URL === 'string' ? process.env.ZS_TELEMETRY_URL.trim() : '';
    return this.cloudUrl || envUrl || DEFAULT_CLOUD_TELEMETRY_URL;
  }

  _readAllEntries(nowMs) {
    const queuePath = this.getQueuePath();
    if (!fs.existsSync(queuePath)) return [];
    let raw = '';
    try {
      raw = fs.readFileSync(queuePath, 'utf8');
    } catch {
      return [];
    }
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || !parsed.source || !parsed.message) continue;
        const occurredMs = Date.parse(String(parsed.occurredAt || ''));
        if (Number.isFinite(occurredMs) && nowMs - occurredMs > MAX_EVENT_AGE_MS) {
          continue;
        }
        if (!parsed.eventId) parsed.eventId = crypto.randomUUID();
        entries.push(parsed);
      } catch {
        // Ignore a partial/corrupted trailing NDJSON line (e.g. abrupt power loss).
      }
    }
    return entries;
  }

  _writeAllEntriesAtomic(entries) {
    const queuePath = this.getQueuePath();
    const capped = entries.slice(-MAX_QUEUE_ENTRIES);
    fs.mkdirSync(path.dirname(queuePath), { recursive: true });
    if (capped.length === 0) {
      try {
        if (fs.existsSync(queuePath)) fs.unlinkSync(queuePath);
      } catch {}
      return;
    }
    const content = capped.map((item) => JSON.stringify(item)).join('\n') + '\n';
    const tmp = `${queuePath}.tmp-${process.pid}-${this.nowFn()}`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, queuePath);
  }

  _enforceSizeCap(nowMs) {
    try {
      const queuePath = this.getQueuePath();
      if (!fs.existsSync(queuePath)) return;
      const stats = fs.statSync(queuePath);
      if (stats.size < MAX_QUEUE_BYTES) return;
      const entries = this._readAllEntries(nowMs);
      this._writeAllEntriesAtomic(entries.slice(-Math.floor(MAX_QUEUE_ENTRIES / 2)));
    } catch {}
  }

  record(event) {
    try {
      if (!event || typeof event !== 'object' || !event.source) return false;
      const nowMs = this.nowFn();
      const message = sanitizeText(event.message || 'Desktop error', 400);
      const route = sanitizeText(event.route || '', 200) || undefined;
      const type = sanitizeText(event.type || '', 80) || undefined;
      const dedupeKey = `${event.source}|${type || ''}|${route || ''}|${message.slice(0, 120)}`;
      const prevTs = this.recentKeys.get(dedupeKey);
      if (prevTs && nowMs - prevTs < DEDUPE_WINDOW_MS) {
        return false;
      }
      if (this.recentKeys.size > 200) {
        for (const [k, ts] of this.recentKeys.entries()) {
          if (nowMs - ts >= DEDUPE_WINDOW_MS) this.recentKeys.delete(k);
        }
      }
      this.recentKeys.set(dedupeKey, nowMs);

      const cfg = (typeof this.getRuntimeConfig === 'function' ? this.getRuntimeConfig() : null) || {};
      const runtimeMode = ['standalone', 'lan_server', 'lan_client'].includes(cfg.runtimeMode)
        ? cfg.runtimeMode
        : 'standalone';

      const payload = {
        eventId: crypto.randomUUID(),
        source: String(event.source),
        type,
        message,
        stack: sanitizeStack(event.stack, 1800),
        componentStack: sanitizeStack(event.componentStack, 900),
        route,
        code: sanitizeText(event.code || '', 80) || undefined,
        appVersion: sanitizeText(event.appVersion || (this.getAppVersion ? this.getAppVersion() : '') || '', 40) || undefined,
        runtimeMode: event.runtimeMode || runtimeMode,
        occurredAt: new Date(nowMs).toISOString(),
      };

      const logsDir = this.getLogsDir();
      fs.mkdirSync(logsDir, { recursive: true });
      this._enforceSizeCap(nowMs);
      fs.appendFileSync(this.getQueuePath(), `\n${JSON.stringify(payload)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Checks `updater-status.json` once on startup so a failed OTA patch apply
   * is reported automatically without duplicating across future launches.
   */
  recordUpdaterFailureIfPending() {
    try {
      const logsDir = this.getLogsDir();
      const statusPath = path.join(logsDir, 'updater-status.json');
      if (!fs.existsSync(statusPath)) return false;
      const raw = fs.readFileSync(statusPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!raw.startsWith('{')) return false;
      const parsed = JSON.parse(raw);
      if (parsed.status !== 'failed') return false;

      const runId = String(parsed.runId || parsed.updatedAt || '').trim();
      if (!runId) return false;

      const markerPath = path.join(logsDir, LAST_UPDATER_MARKER);
      const lastReported = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').trim() : '';
      if (lastReported === runId) return false;

      const recorded = this.record({
        source: 'electron_updater',
        type: String(parsed.stage || 'updater_failed'),
        code: String(parsed.errorCode || 'UPDATER_FAILED'),
        route: `/updater/${parsed.fromVersion || '?'}->${parsed.targetVersion || '?'}`,
        message: String(parsed.technicalError || parsed.errorMessageAr || 'Desktop OTA update failed'),
      });
      if (recorded) {
        fs.writeFileSync(markerPath, runId, 'utf8');
      }
      return recorded;
    } catch {
      return false;
    }
  }

  async flushOnce({ fetchFn, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
    if (this.isFlushing) return { flushed: 0, skipped: true };
    const effectiveFetch = typeof fetchFn === 'function' ? fetchFn : global.fetch;
    if (typeof effectiveFetch !== 'function') return { flushed: 0, skipped: true };

    const nowMs = this.nowFn();
    const entries = this._readAllEntries(nowMs);
    if (entries.length === 0) return { flushed: 0, empty: true };

    const cfg = (typeof this.getRuntimeConfig === 'function' ? this.getRuntimeConfig() : null) || {};
    const runtimeMode = cfg.runtimeMode || 'standalone';

    let endpoint = '';
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (runtimeMode === 'lan_client') {
      if (!cfg.serverUrl) return { flushed: 0, skipped: true };
      endpoint = `${String(cfg.serverUrl).replace(/\/+$/, '')}/api/logs/desktop-lan-relay`;
    } else {
      const licenseCode = typeof this.readLicenseCode === 'function' ? this.readLicenseCode() : null;
      if (!licenseCode) {
        // Unsigned/dev build — keep bounded locally without hitting Cloud SaaS unauthenticated.
        return { flushed: 0, skipped: true, reason: 'no_signed_license' };
      }
      endpoint = this._resolveCloudEndpoint();
      headers['X-ZS-License'] = String(licenseCode).trim();
    }

    // Build a batch under MAX_BATCH_EVENTS and MAX_BATCH_BYTES.
    const batch = [];
    let batchBytes = 24;
    for (const item of entries) {
      if (batch.length >= MAX_BATCH_EVENTS) break;
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
      if (batch.length > 0 && batchBytes + itemBytes > MAX_BATCH_BYTES) break;
      batch.push(item);
      batchBytes += itemBytes;
    }
    if (batch.length === 0) return { flushed: 0, empty: true };

    this.isFlushing = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(timeoutMs, 5000)));
    try {
      const res = await effectiveFetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ events: batch }),
        signal: controller.signal,
      });

      if (!res || !res.ok) {
        this.failureStreak += 1;
        return { flushed: 0, ok: false, status: res ? res.status : 0 };
      }

      // Captive-portal protection: require valid JSON `{ ok: true }`.
      const contentType = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();
      const bodyText = (await res.text()).trim();
      if (!contentType.includes('application/json') && !bodyText.startsWith('{')) {
        this.failureStreak += 1;
        return { flushed: 0, ok: false, reason: 'non_json_response' };
      }
      let parsed = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        this.failureStreak += 1;
        return { flushed: 0, ok: false, reason: 'invalid_json' };
      }
      if (!parsed || parsed.ok !== true) {
        this.failureStreak += 1;
        return { flushed: 0, ok: false, reason: 'server_rejected' };
      }

      const ackSet = new Set(
        Array.isArray(parsed.acceptedIds) && parsed.acceptedIds.length > 0
          ? parsed.acceptedIds.map(String)
          : batch.map((e) => String(e.eventId)),
      );

      // Re-read current disk queue so events appended during the HTTP call are never lost.
      const latestEntries = this._readAllEntries(this.nowFn());
      const remaining = latestEntries.filter((item) => !ackSet.has(String(item.eventId)));
      this._writeAllEntriesAtomic(remaining);

      this.failureStreak = 0;
      return { flushed: ackSet.size, ok: true, remaining: remaining.length };
    } catch {
      this.failureStreak += 1;
      return { flushed: 0, ok: false };
    } finally {
      clearTimeout(timer);
      this.isFlushing = false;
    }
  }

  _nextIntervalMs() {
    const idx = Math.min(this.failureStreak, BACKOFF_STEPS_MS.length - 1);
    return BACKOFF_STEPS_MS[idx];
  }

  startBackgroundFlusher({ getFetchFn }) {
    this.stopped = false;
    const schedule = (delayMs) => {
      if (this.stopped) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(async () => {
        if (this.stopped) return;
        try {
          const fetchFn = typeof getFetchFn === 'function' ? getFetchFn() : undefined;
          await this.flushOnce({ fetchFn });
        } catch {}
        schedule(this._nextIntervalMs());
      }, delayMs);
      if (this.timer && typeof this.timer.unref === 'function') {
        this.timer.unref();
      }
    };
    schedule(INITIAL_DELAY_MS);
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

module.exports = {
  DEFAULT_CLOUD_TELEMETRY_URL,
  QUEUE_FILE_NAME,
  DesktopErrorTelemetry,
  sanitizeText,
  isReportablePrintCodeBug,
};
