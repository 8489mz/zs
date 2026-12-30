/*
 * Pins the client side of the frontend-error log contract: the server
 * rejects payloads over 10 KB, so a crash report with a long stack and
 * component stack must still serialize under the cap, and the report
 * must carry the running build id so a server log line can be tied to
 * the exact deployed build.
 */
import { describe, expect, it } from 'vitest';
import { buildFrontendErrorPayload, shouldDropClientNoise } from './frontend-error-report';
import { recordApiBreadcrumb, recordRouteBreadcrumb, resetErrorBreadcrumbsForTests } from './error-breadcrumbs';

describe('buildFrontendErrorPayload', () => {
  it('trims oversized stacks so the payload fits the server 10 KB cap', () => {
    const payload = buildFrontendErrorPayload({
      message: 'x'.repeat(5_000),
      stack: 's'.repeat(60_000),
      componentStack: 'c'.repeat(60_000),
      type: 'lazy-route-load',
      chunkUrl: 'https://example.test/assets/VanSalesMobilePage-abc.js',
    });
    const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
    expect(bytes).toBeLessThanOrEqual(10 * 1024);
    expect(payload.message.length).toBeLessThanOrEqual(500);
    expect(payload.type).toBe('lazy-route-load');
    expect(payload.chunkUrl).toContain('VanSalesMobilePage');
    expect(payload.buildId).toBeTruthy();
    expect(payload.appVersion).toBeTruthy();
  });

  it('keeps a small report intact and attaches sanitized breadcrumbs', () => {
    resetErrorBreadcrumbsForTests();
    recordRouteBreadcrumb('/products/42?token=secret');
    recordApiBreadcrumb('POST', '/api/sales/99', 200);
    const payload = buildFrontendErrorPayload({
      message: 'boom',
      stack: 'Error: boom\n at page',
      type: 'service-worker-register',
    });
    expect(payload.message).toBe('boom');
    expect(payload.stack).toContain('at page');
    expect(payload.type).toBe('service-worker-register');
    expect(payload.breadcrumbs).toEqual([
      { kind: 'route', label: '/products/:id' },
      { kind: 'api', label: 'POST /api/sales/:id', status: 200 },
    ]);
  });

  it('drops browser noise and business API refusals on the client', () => {
    expect(shouldDropClientNoise({ message: 'ResizeObserver loop limit exceeded' })).toBe(true);
    expect(shouldDropClientNoise({ message: 'AbortError: The user aborted a request' })).toBe(true);
    expect(shouldDropClientNoise({ message: 'Forbidden', apiStatus: 403 })).toBe(true);
    expect(shouldDropClientNoise({ message: 'Offline', apiStatus: 0, apiCode: 'network_error' })).toBe(true);
    expect(shouldDropClientNoise({ message: 'Server 500', apiStatus: 500 })).toBe(true);
    expect(shouldDropClientNoise({ message: 'Bad Gateway', apiStatus: 502 })).toBe(false);
    expect(shouldDropClientNoise({ message: 'Cannot read properties of undefined', type: 'app-error-boundary' })).toBe(
      false,
    );
  });
});
