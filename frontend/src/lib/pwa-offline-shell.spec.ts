import { describe, it, expect, vi, afterEach } from 'vitest';
import { ensureOfflineShellReady, verifyOfflineShellCached } from './pwa-offline-shell';

afterEach(() => vi.restoreAllMocks());

describe('pwa offline shell', () => {
  it('retries registration until index.html is precached', async () => {
    let calls = 0;
    vi.stubGlobal('caches', { match: vi.fn(async () => (calls >= 2 ? new Response('x') : undefined)) });
    Object.defineProperty(navigator, 'serviceWorker', { value: { ready: Promise.resolve() }, configurable: true });
    const ok = await ensureOfflineShellReady(async () => { calls += 1; if (calls === 1) throw new Error('install failed'); }, 3, 1);
    expect(ok).toBe(true);
    expect(calls).toBe(2);
  });
  it('reports not ready when shell never caches', async () => {
    vi.stubGlobal('caches', { match: vi.fn(async () => undefined) });
    expect(await verifyOfflineShellCached()).toBe(false);
  });
});
