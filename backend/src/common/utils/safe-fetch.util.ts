/**
 * INV-CORE6-SAFE-FETCH-TIMEOUT: every outbound HTTP call carries a
 * hard timeout so a hung provider can never pin a request handler,
 * a scheduler tick or a POS charge forever. Callers keep their own
 * AbortSignal (user cancel, POS terminal abort): the timeout signal
 * is combined with it, never replaces it.
 */
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

export async function safeFetch(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  return fetch(input, { ...init, signal });
}
