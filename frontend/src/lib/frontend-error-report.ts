/**
 * The ONE client reporter for POST /api/logs/frontend-error.
 *
 * The endpoint rejects payloads over 10 KB, and a raw React
 * componentStack + error stack routinely exceeds that — so the very
 * crashes worth logging were being refused with a 400 nobody saw.
 * Every field is trimmed here, and the serialized payload is checked
 * against a budget below the server cap before it is sent, dropping
 * the component stack first and then halving the stack if needed.
 * Reporting is fire-and-forget: it never throws and never surfaces
 * anything to the user.
 */

import { resolveRequestUrl } from '@/lib/http';

/** Server cap is 10 * 1024 bytes; stay safely under it. */
const MAX_PAYLOAD_BYTES = 9_500;

export interface FrontendErrorReport {
  message: string;
  stack?: string;
  componentStack?: string;
  type?: string;
  chunkUrl?: string;
}

function trim(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

export function buildFrontendErrorPayload(report: FrontendErrorReport): Record<string, string> {
  const buildId = typeof __APP_BUILD_ID__ !== 'undefined' && __APP_BUILD_ID__ ? String(__APP_BUILD_ID__) : 'dev';
  const payload: Record<string, string> = {
    message: trim(report.message, 500) || 'Unknown frontend error',
    type: trim(report.type, 100) || 'frontend-error',
    buildId: trim(buildId, 100) || 'dev',
    url: trim(typeof window !== 'undefined' ? window.location.href : '', 500) || '',
    userAgent: trim(typeof navigator !== 'undefined' ? navigator.userAgent : '', 300) || '',
  };
  const stack = trim(report.stack, 4_000);
  if (stack) payload.stack = stack;
  const componentStack = trim(report.componentStack, 3_000);
  if (componentStack) payload.componentStack = componentStack;
  const chunkUrl = trim(report.chunkUrl, 500);
  if (chunkUrl) payload.chunkUrl = chunkUrl;

  const byteLength = (value: Record<string, string>) => new TextEncoder().encode(JSON.stringify(value)).length;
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
    void fetch(resolveRequestUrl('/api/logs/frontend-error'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildFrontendErrorPayload(report)),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Reporting must never break the page it is reporting on.
  }
}
