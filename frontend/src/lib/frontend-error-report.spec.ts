/*
 * Pins the client side of the frontend-error log contract: the server
 * rejects payloads over 10 KB, so a crash report with a long stack and
 * component stack must still serialize under the cap, and the report
 * must carry the running build id so a server log line can be tied to
 * the exact deployed build.
 */
import { describe, expect, it } from 'vitest';
import { buildFrontendErrorPayload } from './frontend-error-report';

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
  });

  it('keeps a small report intact', () => {
    const payload = buildFrontendErrorPayload({
      message: 'boom',
      stack: 'Error: boom\n at page',
      type: 'service-worker-register',
    });
    expect(payload.message).toBe('boom');
    expect(payload.stack).toContain('at page');
    expect(payload.type).toBe('service-worker-register');
  });
});
