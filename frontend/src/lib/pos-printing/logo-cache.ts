const logoDataUriCache = new Map<string, string>();
const logoInFlight = new Map<string, Promise<void>>();
const PERSISTED_LOGO_STORAGE_KEY = 'zs_receipt_logo_data_uri_v1';
const MAX_PERSISTED_LOGO_CHARS = 350_000; // ~250KB base64 cap for localStorage safety

function readPersistedLogo(key: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PERSISTED_LOGO_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { url?: string; normalizedUrl?: string; dataUri?: string } | null;
    if (!parsed || typeof parsed.dataUri !== 'string' || !parsed.dataUri.startsWith('data:image/')) return null;
    if (parsed.url === key || parsed.normalizedUrl === key) return parsed.dataUri;
    return null;
  } catch {
    return null;
  }
}

function persistLogo(rawUrl: string, normalizedUrl: string, dataUri: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (dataUri.length > MAX_PERSISTED_LOGO_CHARS) return;
    localStorage.setItem(
      PERSISTED_LOGO_STORAGE_KEY,
      JSON.stringify({ url: rawUrl, normalizedUrl, dataUri }),
    );
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function normalizeLogoUrl(rawUrl?: string | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:')) return trimmed;
  if (trimmed.startsWith('/') && typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${trimmed}`;
  }
  return trimmed;
}

/**
 * Fetches an external/relative store logo once in the background and caches it
 * in memory AND in localStorage as an inline data:image/...;base64 URI so the
 * local Hardware Bridge (127.0.0.1:18181), Electron BrowserWindow, browser
 * iframe, and offline Android/iOS Van Rep reopen render receipts with the
 * tenant logo in 0ms without network downloads.
 */
export function warmReceiptLogoDataUri(rawUrl?: string | null): void {
  const rawTrimmed = String(rawUrl || '').trim();
  if (!rawTrimmed || rawTrimmed.startsWith('data:')) return;
  if (logoDataUriCache.has(rawTrimmed) || logoInFlight.has(rawTrimmed)) return;
  const resolvedUrl = normalizeLogoUrl(rawTrimmed);
  const persisted = readPersistedLogo(rawTrimmed) || readPersistedLogo(resolvedUrl);
  if (persisted) {
    logoDataUriCache.set(rawTrimmed, persisted);
    logoDataUriCache.set(resolvedUrl, persisted);
    return;
  }
  if (typeof window === 'undefined' || typeof fetch === 'undefined' || typeof FileReader === 'undefined') {
    return;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;

  const task = (async () => {
    try {
      const res = await fetch(resolvedUrl, { credentials: 'include' });
      if (!res.ok) return;
      const blob = await res.blob();
      if (!blob || blob.size === 0 || blob.size > 2 * 1024 * 1024) return;
      const dataUri = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('empty')));
        reader.onerror = () => reject(reader.error || new Error('read failed'));
        reader.readAsDataURL(blob);
      });
      if (dataUri.startsWith('data:image/')) {
        logoDataUriCache.set(rawTrimmed, dataUri);
        logoDataUriCache.set(resolvedUrl, dataUri);
        persistLogo(rawTrimmed, resolvedUrl, dataUri);
      }
    } catch {
      // Non-blocking warmup; falls back to normalized URL on failure
    } finally {
      logoInFlight.delete(rawTrimmed);
    }
  })();

  logoInFlight.set(rawTrimmed, task);
}

export function resolveCachedReceiptLogo(rawUrl?: string | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:')) return trimmed;
  const mem = logoDataUriCache.get(trimmed);
  if (mem) return mem;
  const normalized = normalizeLogoUrl(trimmed);
  const persisted = readPersistedLogo(trimmed) || readPersistedLogo(normalized);
  if (persisted) {
    logoDataUriCache.set(trimmed, persisted);
    logoDataUriCache.set(normalized, persisted);
    return persisted;
  }
  return normalized;
}
