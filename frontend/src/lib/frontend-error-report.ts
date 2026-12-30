/**
 * The ONE client reporter for POST /api/logs/frontend-error.
 *
 * The endpoint rejects payloads over 10 KB, and a raw React
 * componentStack + error stack routinely exceeds that — so the very
 * crashes worth logging were being refused with a 400 nobody saw.
 * Every field is trimmed here, and the serialized payload is checked
 * against a budget below the server cap before it is sent, dropping
 * breadcrumbs and component stack first and then halving the stack if needed.
 * Reporting is fire-and-forget: it never throws and never surfaces
 * anything to the user.
 */

import { getElectronSessionFallback, resolveRequestUrl } from '@/lib/http';
import { appBuildId } from '@/lib/build-id';
import {
  isCloudBrowserWanOffline,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';
import { getErrorBreadcrumbs, type ErrorBreadcrumb } from '@/lib/error-breadcrumbs';

/** Server cap is 10 * 1024 bytes; stay safely under it. */
const MAX_PAYLOAD_BYTES = 9_500;
const CLIENT_DEDUPE_WINDOW_MS = 60_000;
const MAX_DEDUPE_ENTRIES = 60;

const CLIENT_NOISE_MESSAGE_PATTERN =
  /^(?:Script error\.?|ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)|(?:TypeError:\s*)?(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?))$/i;
const CLIENT_ABORT_PATTERN = /\bAbortError\b|the user aborted a request|signal is aborted|operation was aborted/i;
const CLIENT_EXTENSION_PATTERN =
  /(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension|edge|webkit-masked-url):\/\//i;

const recentReportTimestamps = new Map<string, number>();

export interface FrontendErrorReport {
  message: string;
  stack?: string;
  componentStack?: string;
  type?: string;
  chunkUrl?: string;
  apiStatus?: number;
  apiCode?: string;
  route?: string;
}

export interface FrontendErrorPayload {
  message: string;
  type: string;
  buildId: string;
  appVersion: string;
  url: string;
  route: string;
  platform: 'electron' | 'android' | 'pwa' | 'web';
  userAgent: string;
  isOffline?: boolean;
  apiStatus?: number;
  apiCode?: string;
  stack?: string;
  componentStack?: string;
  chunkUrl?: string;
  breadcrumbs?: ErrorBreadcrumb[];
}

function trim(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

function sanitizeUrlWithoutSecrets(raw: string): string {
  if (!raw) return '';
  try {
    if (raw.startsWith('file://')) {
      const hashIdx = raw.indexOf('#');
      return hashIdx >= 0 ? `file://app${raw.slice(hashIdx).split('?')[0]}` : 'file://app/';
    }
    const parsed = new URL(raw);
    const hashPath = parsed.hash ? parsed.hash.split('?')[0] : '';
    return `${parsed.origin}${parsed.pathname}${hashPath}`.slice(0, 500);
  } catch {
    return raw.split('?')[0].slice(0, 500);
  }
}

function resolveCurrentRoute(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim().split('?')[0].slice(0, 200);
  if (typeof window === 'undefined') return '/';
  const hash = window.location.hash || '';
  if (hash.startsWith('#/')) return hash.slice(1).split('?')[0].slice(0, 200) || '/';
  return (window.location.pathname || '/').split('?')[0].slice(0, 200) || '/';
}

function detectClientPlatform(): 'electron' | 'android' | 'pwa' | 'web' {
  if (isElectronOrSelfContainedDesktop()) return 'electron';
  if (typeof window !== 'undefined') {
    const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string } }).Capacitor;
    if (cap?.isNativePlatform?.() || cap?.getPlatform?.() === 'android') {
      return 'android';
    }
    if (window.matchMedia?.('(display-mode: standalone)').matches) {
      return 'pwa';
    }
  }
  return 'web';
}

export function shouldDropClientNoise(report: FrontendErrorReport): boolean {
  const msg = String(report.message || '').trim();
  const stack = String(report.stack || '').trim();
  const type = String(report.type || '').trim().toLowerCase();

  if (CLIENT_NOISE_MESSAGE_PATTERN.test(msg) && !report.componentStack) return true;
  if (CLIENT_ABORT_PATTERN.test(msg)) return true;
  if (CLIENT_EXTENSION_PATTERN.test(stack) || CLIENT_EXTENSION_PATTERN.test(msg)) return true;

  if (typeof report.apiStatus === 'number' && Number.isFinite(report.apiStatus)) {
    // Business refusals, auth, network offline, and online 500s (already alerted by backend filter).
    if ([0, 400, 401, 403, 404, 408, 409, 422, 429].includes(report.apiStatus)) return true;
    if (report.apiStatus >= 500 && report.apiStatus !== 502 && report.apiStatus !== 504) return true;
  }
  const code = String(report.apiCode || '').trim().toLowerCase();
  if (code === 'network_error' || code === 'timeout' || code === 'maintenance') return true;

  if (
    type === 'unhandledrejection' &&
    (!msg || /^(?:unhandled rejection|undefined|null|\[object [a-z]+\])$/i.test(msg)) &&
    !stack
  ) {
    return true;
  }
  return false;
}

export function buildFrontendErrorPayload(report: FrontendErrorReport): FrontendErrorPayload {
  const buildId = appBuildId();
  const rawUrl = typeof window !== 'undefined' ? window.location.href : '';
  const payload: FrontendErrorPayload = {
    message: trim(report.message, 500) || 'Unknown frontend error',
    type: trim(report.type, 100) || 'frontend-error',
    buildId: trim(buildId, 100) || 'dev',
    // INV-ERROR-ALERT-VERSION: the alert must say which app version
    // the client was running, so an old open page is told apart from
    // a fresh break instantly.
    appVersion: trim(typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '', 40) || 'unknown',
    url: trim(sanitizeUrlWithoutSecrets(rawUrl), 500) || '',
    route: resolveCurrentRoute(report.route),
    platform: detectClientPlatform(),
    userAgent: trim(typeof navigator !== 'undefined' ? navigator.userAgent : '', 300) || '',
  };

  if (isCloudBrowserWanOffline()) {
    payload.isOffline = true;
  }
  if (typeof report.apiStatus === 'number' && Number.isFinite(report.apiStatus)) {
    payload.apiStatus = report.apiStatus;
  }
  const apiCode = trim(report.apiCode, 80);
  if (apiCode) payload.apiCode = apiCode;
  const stack = trim(report.stack, 4_000);
  if (stack) payload.stack = stack;
  const componentStack = trim(report.componentStack, 3_000);
  if (componentStack) payload.componentStack = componentStack;
  const chunkUrl = trim(report.chunkUrl, 500);
  if (chunkUrl) payload.chunkUrl = chunkUrl;

  const crumbs = getErrorBreadcrumbs();
  if (crumbs.length > 0) {
    payload.breadcrumbs = crumbs;
  }

  const byteLength = (value: FrontendErrorPayload) => new TextEncoder().encode(JSON.stringify(value)).length;
  if (byteLength(payload) > MAX_PAYLOAD_BYTES) {
    delete payload.breadcrumbs;
  }
  if (byteLength(payload) > MAX_PAYLOAD_BYTES) {
    delete payload.componentStack;
  }
  while (payload.stack && byteLength(payload) > MAX_PAYLOAD_BYTES) {
    payload.stack = payload.stack.slice(0, Math.floor(payload.stack.length / 2));
  }
  return payload;
}

export function reportFrontendError(report: FrontendErrorReport): void {
  try {
    if (shouldDropClientNoise(report)) return;

    const now = Date.now();
    const dedupeKey = `${report.type || 'err'}|${resolveCurrentRoute(report.route)}|${String(report.message || '').slice(0, 120)}`;
    const prevTs = recentReportTimestamps.get(dedupeKey);
    if (prevTs && now - prevTs < CLIENT_DEDUPE_WINDOW_MS) {
      return;
    }
    if (recentReportTimestamps.size >= MAX_DEDUPE_ENTRIES) {
      for (const [k, ts] of recentReportTimestamps.entries()) {
        if (now - ts >= CLIENT_DEDUPE_WINDOW_MS) recentReportTimestamps.delete(k);
      }
      if (recentReportTimestamps.size >= MAX_DEDUPE_ENTRIES) recentReportTimestamps.clear();
    }
    recentReportTimestamps.set(dedupeKey, now);

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const electronSessionId = getElectronSessionFallback();
    if (electronSessionId) {
      headers['x-session-id'] = electronSessionId;
    }

    void fetch(resolveRequestUrl('/api/logs/frontend-error'), {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(buildFrontendErrorPayload(report)),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Reporting must never break the page it is reporting on.
  }
}
