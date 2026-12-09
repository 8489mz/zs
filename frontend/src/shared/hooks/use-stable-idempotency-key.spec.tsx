import { describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  buildIdempotencyHeaders,
  createStableIdempotencyKeyStore,
  mayReleaseIdempotencyKeyOnError,
} from '@/lib/idempotency';
import { useStableIdempotencyKey } from './use-stable-idempotency-key';

describe('Tier-1 frontend stable idempotency key helper & hook', () => {
  it('reuses the exact same UUID across double-clicks and retries after network/5xx/timeout failures, and rotates only after success or reset', async () => {
    let counter = 0;
    const nextUuid = () => `uuid-0000-0000-0000-00000000000${++counter}`;
    const { result } = renderHook(() => useStableIdempotencyKey(nextUuid));

    // 1. Double-click while in-flight -> both calls receive the exact same UUID.
    const seenKeys: string[] = [];
    let resolveFirst!: (val: string) => void;
    const firstCall = result.current.run(
      (key) => {
        seenKeys.push(key);
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      },
      { scope: 'shift:close:10', fingerprint: 'counted=500' },
    );
    const secondDoubleClick = result.current.run(
      async (key) => {
        seenKeys.push(key);
        const err = Object.assign(new Error('Operation is currently processing'), { status: 409 });
        throw err;
      },
      { scope: 'shift:close:10', fingerprint: 'counted=500' },
    );

    await expect(secondDoubleClick).rejects.toThrow('Operation is currently processing');
    expect(seenKeys).toEqual([
      'uuid-0000-0000-0000-000000000001',
      'uuid-0000-0000-0000-000000000001',
    ]);

    // Finish first call (success) -> key is retired.
    await act(async () => {
      resolveFirst('ok');
      await firstCall;
    });

    // 2. Next operation after success gets a NEW UUID.
    const nextKeyAfterSuccess = result.current.getKey('shift:close:10', 'counted=500');
    expect(nextKeyAfterSuccess).toBe('uuid-0000-0000-0000-000000000002');

    // 3. Network failure (status 0) and 503 failure keep the SAME UUID on retry.
    const retryKeys: string[] = [];
    const networkErr = Object.assign(new Error('network_error'), { status: 0 });
    const badGatewayErr = Object.assign(new Error('gateway'), { status: 503 });
    const timeoutErr = Object.assign(new Error('timeout'), { status: 408 });

    await expect(
      result.current.run(
        async (key) => {
          retryKeys.push(key);
          throw networkErr;
        },
        { scope: 'shift:close:10', fingerprint: 'counted=500' },
      ),
    ).rejects.toThrow('network_error');

    await expect(
      result.current.run(
        async (key) => {
          retryKeys.push(key);
          throw badGatewayErr;
        },
        { scope: 'shift:close:10', fingerprint: 'counted=500' },
      ),
    ).rejects.toThrow('gateway');

    await expect(
      result.current.run(
        async (key) => {
          retryKeys.push(key);
          throw timeoutErr;
        },
        { scope: 'shift:close:10', fingerprint: 'counted=500' },
      ),
    ).rejects.toThrow('timeout');

    const finalRes = await result.current.run(
      async (key) => {
        retryKeys.push(key);
        return { ok: true };
      },
      { scope: 'shift:close:10', fingerprint: 'counted=500' },
    );

    expect(finalRes).toEqual({ ok: true });
    expect(retryKeys).toEqual([
      'uuid-0000-0000-0000-000000000002',
      'uuid-0000-0000-0000-000000000002',
      'uuid-0000-0000-0000-000000000002',
      'uuid-0000-0000-0000-000000000002',
    ]);

    // 4. Explicit reset() generates a new UUID on next call.
    const k3 = result.current.getKey('po:confirm:7');
    expect(k3).toBe('uuid-0000-0000-0000-000000000003');
    expect(result.current.getKey('po:confirm:7')).toBe(k3);
    result.current.reset();
    const k4 = result.current.getKey('po:confirm:7');
    expect(k4).toBe('uuid-0000-0000-0000-000000000004');
    expect(k4).not.toBe(k3);
  });

  it('rotates to a fresh UUID when payload fingerprint changes or on definite 4xx client rejection', async () => {
    let n = 0;
    const store = createStableIdempotencyKeyStore(() => `key-${++n}`);

    const k1 = store.getKey('sale:update:1', 'total=100');
    expect(store.getKey('sale:update:1', 'total=100')).toBe(k1);
    const k2 = store.getKey('sale:update:1', 'total=200');
    expect(k2).not.toBe(k1);

    // Definite 400 validation failure releases key so corrected retry is not blocked.
    const validationErr = Object.assign(new Error('invalid pin'), { status: 400 });
    const spy = vi.fn().mockRejectedValueOnce(validationErr).mockResolvedValueOnce({ ok: true });
    await expect(store.run(spy, { scope: 'sale:cancel:9', fingerprint: 'pin-check' })).rejects.toThrow('invalid pin');
    await store.run(spy, { scope: 'sale:cancel:9', fingerprint: 'pin-check' });
    expect(spy.mock.calls[0][0]).not.toBe(spy.mock.calls[1][0]);

    expect(mayReleaseIdempotencyKeyOnError({ status: 400 })).toBe(true);
    expect(mayReleaseIdempotencyKeyOnError({ status: 422 })).toBe(true);
    expect(mayReleaseIdempotencyKeyOnError({ status: 408 })).toBe(false);
    expect(mayReleaseIdempotencyKeyOnError({ status: 409 })).toBe(false);
    expect(mayReleaseIdempotencyKeyOnError({ status: 502 })).toBe(false);
    expect(mayReleaseIdempotencyKeyOnError({ status: 0 })).toBe(false);
    expect(mayReleaseIdempotencyKeyOnError(new TypeError('Failed to fetch'))).toBe(false);
  });

  it('buildIdempotencyHeaders stays stateless and never fabricates a key when omitted', () => {
    expect(buildIdempotencyHeaders(undefined)).toBeUndefined();
    expect(buildIdempotencyHeaders('   ')).toBeUndefined();
    expect(buildIdempotencyHeaders(undefined, { Authorization: 'Bearer tok' })).toEqual({
      Authorization: 'Bearer tok',
    });
    expect(buildIdempotencyHeaders('  stable-uuid-1  ', { Authorization: 'Bearer tok' })).toEqual({
      Authorization: 'Bearer tok',
      'x-idempotency-key': 'stable-uuid-1',
    });
  });
});
