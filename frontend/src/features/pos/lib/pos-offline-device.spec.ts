import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';

const registerCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('@/lib/http', () => ({
  http: vi.fn(async () => {
    registerCalls.count += 1;
    return { deviceToken: `token-${registerCalls.count}` };
  }),
}));

import {
  ensureOfflineDeviceRegistered,
  getStoredOfflineDeviceToken,
  reregisterOfflineDevice,
} from './pos-offline-device';

function activateIdentity(tenantId: string, userId: string) {
  const auth = useAuthStore.getState();
  useAuthStore.setState({
    tenant: { ...(auth.tenant ?? {}), id: tenantId, accountId: `acc-${tenantId}` } as typeof auth.tenant,
    user: {
      ...(auth.user ?? {}),
      id: userId,
      username: `cashier-${userId}`,
      tenantId,
      accountId: `acc-${tenantId}`,
    } as typeof auth.user,
  });
}

describe('POS offline device token identity binding', () => {
  beforeEach(() => {
    localStorage.clear();
    registerCalls.count = 0;
    activateIdentity('tenant-a', '101');
  });

  it('cashier switch on the same device never presents the previous cashier token', async () => {
    const first = await ensureOfflineDeviceRegistered('TERM-1');
    expect(first).toBe('token-1');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('token-1');

    // Same device, same tenant, different cashier: no stored proof
    // for this identity, so sync registers its own instead of
    // sending token-1 into a permanent 403.
    activateIdentity('tenant-a', '202');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('');
    const second = await ensureOfflineDeviceRegistered('TERM-1');
    expect(second).toBe('token-2');

    // Switching back reuses the first cashier's own token.
    activateIdentity('tenant-a', '101');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('token-1');
    expect(await ensureOfflineDeviceRegistered('TERM-1')).toBe('token-1');
    expect(registerCalls.count).toBe(2);
  });

  it('tenant switch on the same device registers under the new tenant', async () => {
    expect(await ensureOfflineDeviceRegistered('TERM-1')).toBe('token-1');
    activateIdentity('tenant-b', '101');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('');
    expect(await ensureOfflineDeviceRegistered('TERM-1')).toBe('token-2');
    activateIdentity('tenant-a', '101');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('token-1');
  });

  it('legacy terminal-only token is dropped, never presented', async () => {
    localStorage.setItem('zs-pos-offline-device-token:TERM-1', 'legacy-token');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('');
    expect(localStorage.getItem('zs-pos-offline-device-token:TERM-1')).toBeNull();
    expect(await ensureOfflineDeviceRegistered('TERM-1')).toBe('token-1');
  });

  it('force re-register replaces a stale proof for the same identity', async () => {
    expect(await ensureOfflineDeviceRegistered('TERM-1')).toBe('token-1');
    expect(await reregisterOfflineDevice('TERM-1')).toBe('token-2');
    expect(getStoredOfflineDeviceToken('TERM-1')).toBe('token-2');
  });
});
