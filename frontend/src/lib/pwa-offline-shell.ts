/**
 * Offline shell readiness (Android APK WebView + iPhone Bluefy/Safari).
 * Registration alone does not mean the app can reopen offline: the worker
 * must finish installing its precache (index.html) first. A failed install
 * (deploy swap mid-download, flaky network) previously left the device with
 * no offline shell and no retry until the next cold start — reopening the
 * page offline then failed even though in-page offline selling worked.
 *
 * INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING:
 * 1) Workbox stores precached HTML under `/index.html?__WB_REVISION__=<hash>`,
 *    so `caches.match` MUST pass `{ ignoreSearch: true }` — without it the
 *    probe always returned undefined even when Workbox succeeded.
 * 2) Proactively warm a compact fallback runtime cache (`app-shell-fallback-v1`)
 *    with `/index.html` and the active entry JS/CSS assets so even if a full
 *    ERP precache is interrupted on slow mobile 3G, the core shell is cached
 *    within ~400ms.
 */
export const OFFLINE_SHELL_FALLBACK_CACHE = 'app-shell-fallback-v1';

export async function verifyOfflineShellCached(): Promise<boolean> {
  if (typeof window === 'undefined' || !('caches' in window)) return false;
  try {
    const hit =
      (await caches.match('/index.html', { ignoreSearch: true })) ||
      (await caches.match('/', { ignoreSearch: true })) ||
      (await caches.match('/van-sales', { ignoreSearch: true }));
    return Boolean(hit);
  } catch {
    return false;
  }
}

export async function warmAppShellFallbackCache(): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window) || typeof fetch === 'undefined') return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    const cache = await caches.open(OFFLINE_SHELL_FALLBACK_CACHE);
    const urls = new Set<string>(['/index.html']);
    if (typeof document !== 'undefined') {
      document.querySelectorAll('script[src], link[rel="stylesheet"][href]').forEach((el) => {
        const raw = el.getAttribute('src') || el.getAttribute('href') || '';
        if (!raw) return;
        try {
          const parsed = new URL(raw, window.location.origin);
          if (parsed.origin === window.location.origin) {
            urls.add(`${parsed.pathname}${parsed.search}`);
          }
        } catch {
          // Ignore malformed asset URL
        }
      });
    }
    await Promise.allSettled(
      Array.from(urls).map(async (url) => {
        const existing = await cache.match(url, { ignoreSearch: true });
        if (existing) return;
        const res = await fetch(url, { credentials: 'same-origin' });
        if (res.ok) await cache.put(url, res.clone());
      }),
    );
  } catch {
    // Best-effort shell warmup — never block startup.
  }
}

export async function ensureOfflineShellReady(
  register: () => Promise<unknown>,
  attempts = 3,
  delayMs = 2000,
): Promise<boolean> {
  void warmAppShellFallbackCache();
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await register();
      if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
      if (await verifyOfflineShellCached()) return true;
    } catch {
      // fall through to retry
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, delayMs * attempt));
  }
  return verifyOfflineShellCached();
}
