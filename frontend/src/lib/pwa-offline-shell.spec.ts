import { describe, it, expect, vi, afterEach } from 'vitest';
import { ensureOfflineShellReady, verifyOfflineShellCached } from './pwa-offline-shell';

afterEach(() => vi.restoreAllMocks());

describe('pwa offline shell', () => {
  it('retries registration until index.html is precached', async () => {
    let calls = 0;
    vi.stubGlobal('caches', {
      match: vi.fn(async () => (calls >= 2 ? new Response('x') : undefined)),
      open: vi.fn(async () => ({ match: vi.fn(async () => new Response('x')), put: vi.fn() })),
    });
    Object.defineProperty(navigator, 'serviceWorker', { value: { ready: Promise.resolve() }, configurable: true });
    const ok = await ensureOfflineShellReady(async () => { calls += 1; if (calls === 1) throw new Error('install failed'); }, 3, 1);
    expect(ok).toBe(true);
    expect(calls).toBe(2);
  });
  it('matches Workbox revisioned /index.html?__WB_REVISION__=... using ignoreSearch:true (INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING)', async () => {
    // Reproduces the real CacheStorage bug: without { ignoreSearch: true },
    // matching '/index.html' against '/index.html?__WB_REVISION__=abc' returns undefined!
    const storedKey = '/index.html?__WB_REVISION__=f8ff2acfc048e63e';
    const match = vi.fn(async (req: string, opts?: CacheQueryOptions) => {
      if (opts?.ignoreSearch && storedKey.split('?')[0] === req) return new Response('<html></html>');
      if (storedKey === req) return new Response('<html></html>');
      return undefined;
    });
    vi.stubGlobal('caches', { match });
    expect(await verifyOfflineShellCached()).toBe(true);
    expect(match).toHaveBeenCalledWith('/index.html', { ignoreSearch: true });
  });
  it('reports not ready when shell never caches', async () => {
    vi.stubGlobal('caches', { match: vi.fn(async () => undefined) });
    expect(await verifyOfflineShellCached()).toBe(false);
  });
});
