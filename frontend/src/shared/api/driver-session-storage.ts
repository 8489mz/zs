/**
 * Driver-portal session storage — the ONE place that reads or writes
 * the rep's session (token + rep snapshot + must-change-PIN flag).
 *
 * Owner decision (2026-12-23): the rep stays logged in on his own
 * phone. The session is persisted on the device (localStorage), so
 * closing the page and reopening it offline lands straight back in
 * the portal with no PIN prompt. The PIN itself is NEVER stored in
 * any form (no plaintext, no breakable hash, no offline auth cache)
 * and there is no offline PIN login: a login always verifies against
 * the server, and only the returned token session persists. Manual
 * logout and a PIN change both wipe the persisted session.
 *
 * Legacy cleanup: older builds kept a `zs_driver_portal_auth_cache`
 * holding the plaintext PIN beside the session keys. If that cache is
 * found, the whole legacy session is purged (the rep logs in once
 * more) so no plaintext PIN can survive the upgrade. A session left
 * in sessionStorage by the previous build is adopted into
 * localStorage once, then the sessionStorage copies are removed.
 *
 * Logout exception, deliberate: unsynced offline money work is NOT
 * deleted here — the van IndexedDB outbox and the driver settlement
 * queues (`zs_driver_offline_queue`, `z_driver_offline_settlements`)
 * hold sales/collections that have not reached the server yet, and
 * deleting them on logout would be silent money loss. They stay
 * scope-keyed to their tenant/rep and only sync under that scope.
 */

export interface StoredDriverPortalRep {
  id: number;
  name: string;
  phone?: string | null;
  tenantId: string;
  tenantName?: string;
  isVanRep?: boolean;
  vanLocationId?: number | null;
  mustChangePin?: boolean;
  permissions?: {
    can_edit_routes?: boolean;
    can_add_customers?: boolean;
    require_gps_on_visit?: boolean;
    can_give_discount?: boolean;
    can_give_invoice_discount?: boolean;
    max_discount_percent?: number;
    can_sell_over_credit_limit?: boolean;
    can_collect_cash?: boolean;
    [key: string]: any;
  };
}

export const DRIVER_PORTAL_TOKEN_KEY = 'zs_driver_portal_token';
export const DRIVER_PORTAL_REP_KEY = 'zs_driver_portal_rep';
export const DRIVER_PORTAL_MUST_CHANGE_PIN_KEY = 'zs_driver_portal_must_change_pin';

/** Legacy keys written by older builds that must never remain: the
 * auth cache carried the plaintext PIN. The token/rep/must-change
 * keys in localStorage are the CURRENT persisted session and are
 * deliberately not in this list — purging them would log the rep
 * out on every sync pass. */
export const LEGACY_DRIVER_LOCAL_SESSION_KEYS = ['zs_driver_portal_auth_cache'];

const DRIVER_SESSION_KEYS = [
  DRIVER_PORTAL_TOKEN_KEY,
  DRIVER_PORTAL_REP_KEY,
  DRIVER_PORTAL_MUST_CHANGE_PIN_KEY,
];

/** Rep session data outside the zs_driver_portal_* namespace that a
 * logout must also wipe from the device. */
const REP_SESSION_DATA_KEYS = [
  'zs_van_active_visit',
  'zs_van_driver_last_phone',
  'zs_driver_last_company_code',
];

function storageOrNull(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return typeof window !== 'undefined' ? window[kind] : null;
  } catch {
    return null;
  }
}

/** Legacy cleanup + one-time adoption, run on every session read,
 * on login, and on logout. If the legacy plaintext-PIN auth cache is
 * present, the whole legacy session goes with it. Otherwise a
 * sessionStorage session from the previous build is adopted into
 * localStorage (only when no persisted session exists yet) and the
 * sessionStorage copies are removed either way. */
export function purgeLegacyDriverLocalStorage(): void {
  const local = storageOrNull('localStorage');
  const session = storageOrNull('sessionStorage');
  try {
    const hasLegacyAuthCache = Boolean(
      local?.getItem('zs_driver_portal_auth_cache') ||
        session?.getItem('zs_driver_portal_auth_cache'),
    );
    if (hasLegacyAuthCache) {
      for (const store of [local, session]) {
        if (!store) continue;
        for (const key of [...DRIVER_SESSION_KEYS, ...LEGACY_DRIVER_LOCAL_SESSION_KEYS]) {
          store.removeItem(key);
        }
      }
      return;
    }
    if (local && session && !local.getItem(DRIVER_PORTAL_TOKEN_KEY) && session.getItem(DRIVER_PORTAL_TOKEN_KEY)) {
      for (const key of DRIVER_SESSION_KEYS) local.removeItem(key);
      for (const key of DRIVER_SESSION_KEYS) {
        const value = session.getItem(key);
        if (value !== null) local.setItem(key, value);
      }
    }
    if (session) {
      for (const key of DRIVER_SESSION_KEYS) session.removeItem(key);
    }
  } catch {
    // Storage unavailable — nothing readable was left behind either.
  }
}

export function getStoredDriverSession(): { token: string; rep: StoredDriverPortalRep } | null {
  purgeLegacyDriverLocalStorage();
  try {
    const store = storageOrNull('localStorage');
    const token = store?.getItem(DRIVER_PORTAL_TOKEN_KEY);
    const rep = store?.getItem(DRIVER_PORTAL_REP_KEY);
    if (token && rep) return { token, rep: JSON.parse(rep) };
    return null;
  } catch {
    return null;
  }
}

export function getStoredDriverToken(): string | null {
  purgeLegacyDriverLocalStorage();
  try {
    return storageOrNull('localStorage')?.getItem(DRIVER_PORTAL_TOKEN_KEY) ?? null;
  } catch {
    return null;
  }
}

export function getStoredDriverMustChangePin(): boolean {
  purgeLegacyDriverLocalStorage();
  try {
    return storageOrNull('localStorage')?.getItem(DRIVER_PORTAL_MUST_CHANGE_PIN_KEY) === '1';
  } catch {
    return false;
  }
}

export function storeDriverSession(session: {
  token: string;
  rep: StoredDriverPortalRep;
  mustChangePin?: boolean;
}): void {
  purgeLegacyDriverLocalStorage();
  try {
    const store = storageOrNull('localStorage');
    if (!store) return;
    store.setItem(DRIVER_PORTAL_TOKEN_KEY, session.token);
    store.setItem(DRIVER_PORTAL_REP_KEY, JSON.stringify(session.rep));
    if (session.mustChangePin === true) store.setItem(DRIVER_PORTAL_MUST_CHANGE_PIN_KEY, '1');
    else store.removeItem(DRIVER_PORTAL_MUST_CHANGE_PIN_KEY);
  } catch {
    // Session simply will not persist; login still proceeds.
  }
}

/** Refresh only the rep snapshot (permissions reload) — the token and
 * the must-change flag stay exactly as they are. */
export function updateStoredDriverRep(rep: StoredDriverPortalRep): void {
  purgeLegacyDriverLocalStorage();
  try {
    storageOrNull('localStorage')?.setItem(DRIVER_PORTAL_REP_KEY, JSON.stringify(rep));
  } catch {
    // Keep the previous snapshot rather than failing the refresh.
  }
}

/**
 * Logout wipe: every zs_driver_portal_* key from BOTH storages, plus
 * the rep's session data (active visit, last phone, last company).
 * Unsynced offline money queues are deliberately preserved — see the
 * header comment; deleting them would lose unposted sales/settlements.
 */
export function clearDriverSessionStorage(): void {
  for (const kind of ['localStorage', 'sessionStorage'] as const) {
    const store = storageOrNull(kind);
    if (!store) continue;
    try {
      const keys: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key) keys.push(key);
      }
      for (const key of keys) {
        if (key.startsWith('zs_driver_portal_') || REP_SESSION_DATA_KEYS.includes(key)) {
          store.removeItem(key);
        }
      }
    } catch {
      // Best effort per storage; logout must proceed regardless.
    }
  }
}
