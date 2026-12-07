/**
 * Van-rep shell detection (INV-VANREP-SHELL-1).
 *
 * The dedicated vanRep APK flavor exposes `window.VanPrinter.isVanRepOnly() === true`
 * and opens the live SaaS rep portal with "?van-rep-shell=1".
 * The marker is persisted to localStorage because client-side navigation drops
 * the query string, and the native bridge check guarantees the lock holds even
 * if WebView storage is cleared.
 *
 * Completely inert in plain Cloud SaaS browsers and Electron Desktop builds.
 */

const VAN_REP_SHELL_QUERY = 'van-rep-shell';
const VAN_REP_SHELL_STORAGE_KEY = 'zsystems.vanRepShell';

interface NativeVanRepBridge {
  isVanRepOnly?: () => boolean;
}

function isNativeVanRepApk(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const bridge = (window as unknown as { VanPrinter?: NativeVanRepBridge }).VanPrinter;
    return typeof bridge?.isVanRepOnly === 'function' && bridge.isVanRepOnly() === true;
  } catch {
    return false;
  }
}

export function isVanRepShell(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (isNativeVanRepApk()) {
      try {
        window.localStorage.setItem(VAN_REP_SHELL_STORAGE_KEY, '1');
      } catch {
        // Ignore storage errors.
      }
      return true;
    }

    const params = new URLSearchParams(window.location.search);
    if (params.get(VAN_REP_SHELL_QUERY) === '1') {
      try {
        window.localStorage.setItem(VAN_REP_SHELL_STORAGE_KEY, '1');
      } catch {
        // Storage unavailable (private mode): query param still applies to this load.
      }
      return true;
    }
    return window.localStorage.getItem(VAN_REP_SHELL_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Test/support escape hatch: clear a persisted shell flag. */
export function clearVanRepShellFlag(): void {
  try {
    window.localStorage.removeItem(VAN_REP_SHELL_STORAGE_KEY);
  } catch {
    // Ignore.
  }
}
