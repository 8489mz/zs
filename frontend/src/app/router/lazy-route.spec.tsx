/*
 * Pins the lazy chunk failure report (2026-12-23 first-open crash
 * investigation): when a lazy route chunk fails after the one silent
 * retry, the failure is reported to the frontend-error log with the
 * chunk URL and the running build id BEFORE the manual fallback
 * renders — a swallowed chunk miss must be distinguishable from a
 * page crash in the server log. The fallback still never reloads on
 * its own (pinned by no-forced-reload.spec.ts).
 */
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLazyRoute } from './lazy-route';

describe('createLazyRoute chunk failure reporting', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('reports message, chunk URL and build id, then shows the manual fallback', async () => {
    const loader = vi.fn(() =>
      Promise.reject(
        new Error(
          'Failed to fetch dynamically imported module: https://example.test/assets/VanSalesMobilePage-abc123.js',
        ),
      ),
    );

    render(<>{createLazyRoute(loader)}</>);

    // One silent retry, then the fallback (no automatic reload).
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/تعذر تحميل ملفات الصفحة|غير متصل بالإنترنت/)).toBeInTheDocument();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toContain('/api/logs/frontend-error');
    expect(init.method).toBe('POST');
    const payload = JSON.parse(init.body) as Record<string, string>;
    expect(payload.type).toBe('lazy-route-load');
    expect(payload.message).toContain('VanSalesMobilePage-abc123.js');
    expect(payload.chunkUrl).toBe('https://example.test/assets/VanSalesMobilePage-abc123.js');
    expect(payload.buildId).toBeTruthy();
    // The payload fits the server 10 KB cap.
    expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(10 * 1024);
  });

  it('does not report when the silent retry succeeds', async () => {
    const loader = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient blip'))
      .mockResolvedValueOnce({ default: () => <div>loaded</div> });

    render(<>{createLazyRoute(loader)}</>);

    expect(await screen.findByText('loaded')).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
