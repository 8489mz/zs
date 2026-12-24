/**
 * Offline shell readiness (Android APK WebView + iPhone Bluefy/Safari).
 * Registration alone does not mean the app can reopen offline: the worker
 * must finish installing its precache (index.html) first. A failed install
 * (deploy swap mid-download, flaky network) previously left the device with
 * no offline shell and no retry until the next cold start — reopening the
 * page offline then failed even though in-page offline selling worked.
 */
export async function verifyOfflineShellCached(): Promise<boolean> {
  if (typeof window === 'undefined' || !('caches' in window)) return false;
  try {
    const hit = (await caches.match('/index.html')) || (await caches.match('/'));
    return Boolean(hit);
  } catch {
    return false;
  }
}

export async function ensureOfflineShellReady(
  register: () => Promise<unknown>,
  attempts = 3,
  delayMs = 2000,
): Promise<boolean> {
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
