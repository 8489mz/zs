/**
 * INV-CORE5-SHARED-DEVICE-ISOLATION (2026-12-19): on a shared device
 * the next user must never inherit the previous user's local state —
 * portal tokens, drafts, recent lookups, POS boot snapshot (which
 * carries cost-bearing catalog data) or sessionStorage caches.
 *
 * Preserved, deliberately:
 * - the local session fallback + impersonation keys (impersonation
 *   writes the new session id BEFORE resetAuthenticatedClient runs;
 *   clearing them here is the known logout trap),
 * - device preferences (language, theme, company code, POS density),
 * - unsynced offline outbox work when preserveUnsyncedOutbox is set:
 *   a cashier's queued sales/shifts are money evidence, never deleted
 *   by a logout; they stay scope-keyed to their tenant/user and only
 *   sync under that scope. Their stored plaintext shift password is
 *   stripped even when the shift itself is preserved.
 */

const PRESERVE_ALWAYS = new Set([
  'zs.localSessionId',
  'zs.impersonationOriginalSession',
  'impersonated-session-id',
  'zs.uiLanguage',
  'i18nextLng',
  'z-erp-prototype-theme',
  'signage_theme',
  'zs_last_company_code',
  'zs_last_company_name',
  'zs_driver_last_company_code',
  'zs.app_display_version',
  'zs_notification_sound',
  'pos-card-density-desktop-v1',
  'pos-card-density-mobile-v1',
  'pos-card-density-preference-v1',
]);

/** Unsynced money evidence: kept (scope-keyed) unless explicitly purged. */
const OUTBOX_KEYS = new Set([
  'zs_pos_provisional_shifts_v1',
  'zs_pos_local_held_drafts_v1',
  'zs_pos_local_customers_v1',
  'zs_driver_offline_queue',
  'z_driver_offline_settlements',
]);

const USER_SCOPED_PREFIXES = ['zs_', 'zs.', 'z_', 'zm_', 'draft_', 'manufacturing.'];

function isUserScopedKey(key: string): boolean {
  if (PRESERVE_ALWAYS.has(key)) return false;
  return USER_SCOPED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Strip any legacy plaintext password from stored provisional shifts. */
function stripProvisionalShiftPasswords(): void {
  try {
    const raw = window.localStorage.getItem('zs_pos_provisional_shifts_v1');
    if (!raw) return;
    const list = JSON.parse(raw) as Array<Record<string, unknown>>;
    if (!Array.isArray(list) || !list.some((shift) => shift && 'password' in shift)) return;
    const cleaned = list.map((shift) => {
      if (!shift || typeof shift !== 'object') return shift;
      const { password: _password, ...rest } = shift;
      return rest;
    });
    window.localStorage.setItem('zs_pos_provisional_shifts_v1', JSON.stringify(cleaned));
  } catch {
    // Corrupt local state must never block logout.
  }
}

export function purgeUserScopedClientState(options?: { preserveUnsyncedOutbox?: boolean }): void {
  if (typeof window === 'undefined') return;
  const preserveOutbox = options?.preserveUnsyncedOutbox !== false;
  try {
    const localKeys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key) localKeys.push(key);
    }
    for (const key of localKeys) {
      if (preserveOutbox && OUTBOX_KEYS.has(key)) continue;
      if (isUserScopedKey(key)) window.localStorage.removeItem(key);
    }
    const sessionKeys: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key) sessionKeys.push(key);
    }
    for (const key of sessionKeys) {
      if (PRESERVE_ALWAYS.has(key)) continue;
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Storage may be unavailable (private mode); logout must proceed.
  }
  stripProvisionalShiftPasswords();
  // POS catalog IndexedDB carries cost prices: clear it on every auth
  // switch so a different tenant/user never sees the previous catalog.
  // Dynamic import keeps the POS chunk out of the auth shell bundle.
  void import('@/features/pos/lib/pos-catalog-storage')
    .then((mod) => mod.clearCatalogStorage())
    .catch(() => undefined);
}
