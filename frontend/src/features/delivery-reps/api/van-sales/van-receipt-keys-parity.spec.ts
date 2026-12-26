/* The rep device replaces exactly the receipt keys it manages
 * (VAN_RECEIPT_MANAGED_KEYS) on a live refresh, and the server sends
 * exactly the keys it whitelists (VAN_RECEIPT_SETTINGS_KEYS). A key on
 * one side only is silent: either a stale value stays on the phone or
 * the setting never reaches it. Lives in the frontend and reads the
 * backend source as text, like version-sources-agree.spec.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { VAN_RECEIPT_MANAGED_KEYS } from './van-receipt-settings-cache';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..');
const BACKEND_FILE =
  'backend/src/modules/delivery-reps/services/van-trip-lifecycle/active-trip-reads.helper.ts';

function readBackendKeys(): string[] {
  const source = readFileSync(join(ROOT, BACKEND_FILE), 'utf8');
  const block = /export const VAN_RECEIPT_SETTINGS_KEYS = \[([\s\S]*?)\] as const;/.exec(source);
  if (!block) throw new Error(`VAN_RECEIPT_SETTINGS_KEYS array not found in ${BACKEND_FILE}`);
  const body = block[1]!.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  return Array.from(body.matchAll(/'([^']+)'|"([^"]+)"/g), (m) => m[1] ?? m[2]!);
}

const duplicates = (keys: readonly string[]) => keys.filter((key, i) => keys.indexOf(key) !== i);

describe('van receipt setting keys parity (device <-> server)', () => {
  const deviceKeys: readonly string[] = VAN_RECEIPT_MANAGED_KEYS;
  const serverKeys = readBackendKeys();

  it('reads both lists (never passes on an empty one)', () => {
    expect(deviceKeys.length).toBeGreaterThan(40);
    expect(serverKeys.length).toBeGreaterThan(40);
  });

  it('has no duplicate key on either side', () => {
    expect(duplicates(deviceKeys), 'duplicate keys in VAN_RECEIPT_MANAGED_KEYS').toEqual([]);
    expect(duplicates(serverKeys), 'duplicate keys in VAN_RECEIPT_SETTINGS_KEYS').toEqual([]);
  });

  it('declares the same set of keys', () => {
    const missingOnDevice = serverKeys.filter((key) => !deviceKeys.includes(key));
    const missingOnServer = deviceKeys.filter((key) => !serverKeys.includes(key));
    expect(
      { missingOnDevice, missingOnServer },
      `missing from VAN_RECEIPT_MANAGED_KEYS (device): [${missingOnDevice.join(', ')}]; ` +
        `missing from VAN_RECEIPT_SETTINGS_KEYS (server): [${missingOnServer.join(', ')}]`,
    ).toEqual({ missingOnDevice: [], missingOnServer: [] });
  });
});
