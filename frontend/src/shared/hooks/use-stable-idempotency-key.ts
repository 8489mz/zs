import { useMemo, useRef } from 'react';
import {
  createStableIdempotencyKeyStore,
  generateIdempotencyKey,
  type StableIdempotencyKeyStore,
} from '@/lib/idempotency';

/**
 * React hook holding a stable per-action idempotency key store across re-renders.
 * - Reuses the exact same UUID across double-clicks and retries after network/timeout/5xx failures.
 * - Rotates to a fresh UUID only after success, explicit `reset()` / `clear()`, or a changed payload fingerprint.
 */
export function useStableIdempotencyKey(
  generateKey: () => string = generateIdempotencyKey,
): StableIdempotencyKeyStore {
  const storeRef = useRef<StableIdempotencyKeyStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createStableIdempotencyKeyStore(generateKey);
  }

  return useMemo<StableIdempotencyKeyStore>(
    () => ({
      getKey: (scope, fingerprint) => storeRef.current!.getKey(scope, fingerprint),
      markSuccess: (scope) => storeRef.current!.markSuccess(scope),
      clear: (scope) => storeRef.current!.clear(scope),
      reset: () => storeRef.current!.reset(),
      run: (fn, options) => storeRef.current!.run(fn, options),
    }),
    [],
  );
}
