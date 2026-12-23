import { http } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { getPosTerminalCode } from './pos-offline-sync';

/**
 * S3 closure: this terminal registers with the server while
 * authenticated and stores the server-issued device token; offline
 * sync presents it as proof of the offline claim. The server binds
 * the token to (tenant, user, terminal) and rejects any other
 * presenter with 403 OFFLINE_DEVICE_PROOF_REQUIRED.
 *
 * INV-P5-WRITE-BLOCK-TTL-OFFLINE-QUEUE: the stored token is bound
 * to the same triple - (tenantId, userId, terminalCode) - in its
 * storage key. A cashier or tenant switch on the same device
 * therefore never presents the previous cashier's token (which
 * used to 403 every queued sale into a permanent `failed` state);
 * the new identity simply has no stored token yet and registers
 * its own. The legacy terminal-only key is never read again and
 * is dropped on sight, because its owner is unknowable. A 403
 * stale-token answer (revoked/rotated elsewhere) is healed by
 * force re-registering - see usePosOfflineSync.
 */

const STORAGE_PREFIX = 'zs-pos-offline-device-token:v2:';
const LEGACY_STORAGE_PREFIX = 'zs-pos-offline-device-token:';

export interface OfflineDeviceIdentity {
  tenantId: string;
  userId: string;
  terminalCode: string;
}

export function currentOfflineDeviceIdentity(
  terminalCode: string = getPosTerminalCode(),
): OfflineDeviceIdentity {
  const auth = useAuthStore.getState();
  return {
    tenantId: String(auth.tenant?.id || auth.user?.tenantId || '').trim(),
    userId: String(auth.user?.id || '').trim(),
    terminalCode: String(terminalCode || '').trim(),
  };
}

function storageKey(identity: OfflineDeviceIdentity): string {
  const part = (value: string) => encodeURIComponent(value);
  return `${STORAGE_PREFIX}${part(identity.tenantId)}:${part(identity.userId)}:${part(identity.terminalCode)}`;
}

function hasIdentity(identity: OfflineDeviceIdentity): boolean {
  return Boolean(identity.tenantId && identity.userId && identity.terminalCode);
}

function dropLegacyToken(terminalCode: string): void {
  try {
    window.localStorage.removeItem(`${LEGACY_STORAGE_PREFIX}${terminalCode}`);
  } catch {
    // Storage unavailable: nothing to drop.
  }
}

export function getStoredOfflineDeviceToken(terminalCode: string = getPosTerminalCode()): string {
  const identity = currentOfflineDeviceIdentity(terminalCode);
  dropLegacyToken(identity.terminalCode);
  if (!hasIdentity(identity)) return '';
  try {
    return String(window.localStorage.getItem(storageKey(identity)) || '').trim();
  } catch {
    return '';
  }
}

export function forgetStoredOfflineDeviceToken(terminalCode: string = getPosTerminalCode()): void {
  const identity = currentOfflineDeviceIdentity(terminalCode);
  dropLegacyToken(identity.terminalCode);
  if (!hasIdentity(identity)) return;
  try {
    window.localStorage.removeItem(storageKey(identity));
  } catch {
    // Storage unavailable: the next registration overwrites anyway.
  }
}

export const OFFLINE_DEVICE_APPROVAL_EVENT = 'zs-pos-offline-device-approval';

export interface OfflineDeviceApprovalRequest {
  terminalCode: string;
  resolve: (managerPin: string) => void;
}

let pendingApproval: Promise<string> | null = null;
const approvalDeclinedFor = new Set<string>();

/**
 * Supervisor approval for issuing this terminal's offline proof.
 * The global POS host renders the PIN dialog; cancelling resolves
 * empty and is remembered for the session so the cashier is not
 * re-prompted on every sync retry — the next sign-in asks again.
 */
function requestOfflineDeviceApprovalPin(identity: OfflineDeviceIdentity): Promise<string> {
  const key = storageKey(identity);
  if (approvalDeclinedFor.has(key)) return Promise.resolve('');
  if (pendingApproval) return pendingApproval;
  pendingApproval = new Promise<string>((resolve) => {
    const finish = (pin: string) => {
      pendingApproval = null;
      if (!pin) approvalDeclinedFor.add(key);
      resolve(pin);
    };
    try {
      window.dispatchEvent(
        new CustomEvent<OfflineDeviceApprovalRequest>(OFFLINE_DEVICE_APPROVAL_EVENT, {
          detail: { terminalCode: identity.terminalCode, resolve: finish },
        }),
      );
    } catch {
      finish('');
    }
  });
  return pendingApproval;
}

export async function ensureOfflineDeviceRegistered(
  terminalCode: string = getPosTerminalCode(),
  options?: { force?: boolean },
): Promise<string> {
  const identity = currentOfflineDeviceIdentity(terminalCode);
  dropLegacyToken(identity.terminalCode);
  if (!options?.force) {
    const existing = getStoredOfflineDeviceToken(identity.terminalCode);
    if (existing) return existing;
  } else {
    forgetStoredOfflineDeviceToken(identity.terminalCode);
  }
  const register = (managerPin?: string) =>
    http<{ deviceToken?: string }>('/api/sales/offline-device/register', {
      method: 'POST',
      body: JSON.stringify({
        terminalCode: identity.terminalCode,
        ...(managerPin ? { managerPin } : {}),
      }),
    });
  let res: { deviceToken?: string };
  try {
    res = await register();
  } catch (error) {
    const err = error as { status?: number; code?: string };
    if (err?.status !== 403 || err?.code !== 'OFFLINE_DEVICE_APPROVAL_REQUIRED') throw error;
    const managerPin = await requestOfflineDeviceApprovalPin(identity);
    if (!managerPin) throw error;
    res = await register(managerPin);
  }
  const token = String(res?.deviceToken || '').trim();
  if (token && hasIdentity(identity)) {
    try {
      window.localStorage.setItem(storageKey(identity), token);
    } catch {
      // Storage unavailable: the token still proves this sync.
    }
  }
  return token;
}

/** 403 stale-token heal: drop the stored proof and register fresh. */
export async function reregisterOfflineDevice(
  terminalCode: string = getPosTerminalCode(),
): Promise<string> {
  return ensureOfflineDeviceRegistered(terminalCode, { force: true });
}
