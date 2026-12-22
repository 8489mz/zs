import { http, ApiError } from './http';

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Stateless header builder for `api/*.ts` functions.
 * NEVER generates a random UUID here — callers must supply a stable key owned by a hook/action.
 */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function buildIdempotencyHeaders(
  idempotencyKey?: string,
  extraHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!cleanKey) return extraHeaders;
  return { ...(extraHeaders || {}), 'x-idempotency-key': cleanKey };
}

/**
 * Returns true only when the server returned a definite non-timeout, non-conflict 4xx rejection
 * (meaning the server recorded status='failed' or rejected before commit, so retrying with the
 * same key after fixing input would replay the stored 4xx).
 * Network errors (status 0 / TypeError), timeouts (408 / AbortError), in-flight conflicts (409),
 * and 5xx errors return false so retries reuse the exact same idempotency key.
 */
export function mayReleaseIdempotencyKeyOnError(error: unknown): boolean {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : NaN;
  if (!Number.isFinite(status)) return false;
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

export interface StableIdempotencyRunOptions {
  scope?: string;
  fingerprint?: string;
  releaseOnClientError?: boolean;
}

export interface StableIdempotencyKeyStore {
  getKey: (scope?: string, fingerprint?: string) => string;
  markSuccess: (scope?: string) => void;
  clear: (scope?: string) => void;
  reset: () => void;
  run: <T>(
    fn: (idempotencyKey: string) => Promise<T>,
    options?: StableIdempotencyRunOptions,
  ) => Promise<T>;
}

/**
 * Framework-independent manager for stable per-action idempotency keys.
 * - Double-clicks and retries after network/5xx/timeout failures reuse the SAME UUID.
 * - Changing `fingerprint` (new payload/data) rotates to a new UUID.
 * - Calling `markSuccess` / `clear` / `reset` retires the key so the next action gets a fresh UUID.
 */
export function createStableIdempotencyKeyStore(
  generateKey: () => string = generateIdempotencyKey,
): StableIdempotencyKeyStore {
  const active = new Map<string, { key: string; fingerprint?: string }>();

  const getKey = (scope = 'default', fingerprint?: string): string => {
    const existing = active.get(scope);
    if (existing && (fingerprint === undefined || existing.fingerprint === fingerprint)) {
      return existing.key;
    }
    const key = generateKey();
    active.set(scope, { key, fingerprint });
    return key;
  };

  const clear = (scope = 'default'): void => {
    active.delete(scope);
  };

  const reset = (): void => {
    active.clear();
  };

  const run = async <T>(
    fn: (idempotencyKey: string) => Promise<T>,
    options?: StableIdempotencyRunOptions,
  ): Promise<T> => {
    const scope = options?.scope ?? 'default';
    const key = getKey(scope, options?.fingerprint);
    try {
      const result = await fn(key);
      clear(scope);
      return result;
    } catch (error) {
      if (options?.releaseOnClientError !== false && mayReleaseIdempotencyKeyOnError(error)) {
        clear(scope);
      }
      throw error;
    }
  };

  return {
    getKey,
    markSuccess: clear,
    clear,
    reset,
    run,
  };
}

export interface IdempotencyStatusResponse {
  status: 'processing' | 'committed' | 'failed' | 'recovery_required' | 'not_found';
  operationType?: string;
  documentId?: string;
  response?: any;
  retryAfterMs?: number;
}

export async function checkIdempotencyStatus(operationType: string, idempotencyKey: string): Promise<IdempotencyStatusResponse> {
  const opType = encodeURIComponent(operationType);
  return http<IdempotencyStatusResponse>(`/api/operations/${opType}/${idempotencyKey}/status`);
}

export async function withIdempotency<T>(
  apiFn: (headers: Record<string, string>) => Promise<T>,
  operationType: string,
  idempotencyKey: string,
  onPollingStateChange?: (isPolling: boolean) => void
): Promise<T> {
  const headers = { 'x-idempotency-key': idempotencyKey };

  try {
    return await apiFn(headers);
  } catch (error: any) {
    // If we have a definitive 4xx error or a validation error, we just throw
    // But if it's a 502/503/504, timeout, or network error, the outcome is unknown.
    const isUnknownOutcome =
      error instanceof TypeError || // Network error
      error.name === 'AbortError' || // Timeout
      (error instanceof ApiError && [502, 503, 504].includes(error.status));

    if (!isUnknownOutcome) {
      throw error; // Known error, just throw
    }

    if (onPollingStateChange) {
      onPollingStateChange(true);
    }

    // Start polling loop
    let attempts = 0;
    while (attempts < 10) {
      attempts++;
      try {
        const statusResponse = await checkIdempotencyStatus(operationType, idempotencyKey);

        if (statusResponse.status === 'committed') {
          if (onPollingStateChange) onPollingStateChange(false);
          return statusResponse.response as T;
        }

        if (statusResponse.status === 'failed') {
          if (onPollingStateChange) onPollingStateChange(false);
          throw new Error(statusResponse.response?.message || 'Operation failed on server');
        }

        if (statusResponse.status === 'recovery_required') {
          if (onPollingStateChange) onPollingStateChange(false);
          throw new Error('تعذر تأكيد نتيجة العملية، يرجى مراجعة سجل العمليات قبل الإعادة.');
        }

        // status === 'processing' or 'not_found'
        await new Promise(r => setTimeout(r, statusResponse.retryAfterMs || 2000));
      } catch (pollError) {
        // If polling fails, just wait and retry polling
        await new Promise(r => setTimeout(r, 2000));
      }
    }

    if (onPollingStateChange) onPollingStateChange(false);
    throw new Error('تعذر تأكيد نتيجة العملية بعد المحاولات، يرجى مراجعة العمليات السابقة.');
  }
}
