/**
 * Constitutional Runtime Environment Boundary (SAAS_ELECTRON_ISOLATION_CONSTITUTION.md §1 & §2.8)
 *
 * Strictly separates Self-Contained Desktop runtimes (Electron / Portable local PostgreSQL + LAN)
 * from Cloud SaaS browser runtimes (`https://app.zsystemai.com`).
 *
 * CRITICAL INVARIANT:
 * 90%+ of Electron / Portable desktop installations operate on machines with NO internet connection,
 * where `navigator.onLine` is permanently `false` while the local NestJS + PostgreSQL backend on
 * `127.0.0.1:3001` (or shop LAN server) is 100% live and authoritative.
 *
 * Therefore, in Electron / Self-Contained Desktop mode:
 * - Cloud SaaS offline queues (`enqueueOfflineSale`, provisional offline shifts, local quick customers,
 *   local offline held drafts), WAN circuit breakers (`isFastOfflineMode`), Service Workers, and
 *   "وضع أوفلاين" header badges MUST NEVER activate.
 * - All POS sales, shift opens, customer writes, held carts, settings reads, and auth checks MUST
 *   communicate directly with the local/LAN backend.
 */

interface DesktopGlobals {
  electronAPI?: unknown;
  electronRuntime?: {
    config?: {
      runtimeMode?: string;
      apiBaseUrl?: string;
    };
  };
  electronPrinter?: unknown;
  process?: {
    versions?: {
      electron?: string;
    };
  };
}

interface ViteImportMetaEnvLike {
  MODE?: string;
}

export function isElectronOrSelfContainedDesktop(): boolean {
  const mode = (import.meta as unknown as { env?: ViteImportMetaEnvLike }).env?.MODE;
  if (mode === 'electron' || mode === 'portable') {
    return true;
  }

  if (typeof window === 'undefined') {
    return false;
  }

  const win = window as unknown as DesktopGlobals;
  if (
    Boolean(win.electronAPI) ||
    Boolean(win.electronRuntime) ||
    Boolean(win.electronPrinter) ||
    Boolean(win.process?.versions?.electron)
  ) {
    return true;
  }

  if (typeof window.navigator?.userAgent === 'string') {
    if (window.navigator.userAgent.toLowerCase().includes('electron')) {
      return true;
    }
  }

  const loc = window.location;
  if (loc) {
    if (loc.protocol === 'file:') {
      return true;
    }
    if (loc.port === '8080' && (loc.hostname === '127.0.0.1' || loc.hostname === 'localhost')) {
      return true;
    }
  }

  return false;
}

/**
 * True ONLY in Cloud SaaS browser environments (never in Electron or Portable Desktop).
 */
export function isCloudSaasOfflineEligible(): boolean {
  return !isElectronOrSelfContainedDesktop();
}

/**
 * True ONLY when running in Cloud SaaS browser mode AND the browser reports no internet (`navigator.onLine === false`).
 * Always returns `false` in Electron / Portable Desktop, because local `127.0.0.1` / LAN backends do not require internet.
 */
export function isCloudBrowserWanOffline(): boolean {
  if (isElectronOrSelfContainedDesktop()) {
    return false;
  }
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}
