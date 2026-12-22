import { http } from '@/lib/http';
import { getPosTerminalCode } from './pos-offline-sync';

/**
 * S3 closure: this terminal registers with the server while
 * authenticated and stores the server-issued device token; offline
 * sync presents it as proof of the offline claim. The token is
 * scoped to the terminal code in local storage and rotated by
 * re-registering.
 */

const STORAGE_PREFIX = 'zs-pos-offline-device-token:';

function storageKey(terminalCode: string): string {
  return `${STORAGE_PREFIX}${terminalCode}`;
}

export function getStoredOfflineDeviceToken(terminalCode: string = getPosTerminalCode()): string {
  try {
    return String(window.localStorage.getItem(storageKey(terminalCode)) || '').trim();
  } catch {
    return '';
  }
}

export async function ensureOfflineDeviceRegistered(
  terminalCode: string = getPosTerminalCode(),
): Promise<string> {
  const existing = getStoredOfflineDeviceToken(terminalCode);
  if (existing) return existing;
  const res = await http<{ deviceToken?: string }>('/api/sales/offline-device/register', {
    method: 'POST',
    body: JSON.stringify({ terminalCode }),
  });
  const token = String(res?.deviceToken || '').trim();
  if (token) {
    try {
      window.localStorage.setItem(storageKey(terminalCode), token);
    } catch {
      // Storage unavailable: the token still proves this sync.
    }
  }
  return token;
}
