/*
 * Whether a failed van sale/collection attempt must be queued in the
 * offline outbox instead of being lost. Mirrors the POS condition:
 * only failures whose outcome is unknown or provably un-posted —
 * network loss, timeout, gateway 502/503/504 (including the deploy
 * write-block maintenance 503 that survives the http retry budget).
 * Queueing is safe for a possibly-committed attempt because the
 * outbox record carries the SAME clientTxId as the online attempt,
 * so the backend deduplicates the sync replay instead of posting a
 * second invoice/collection. Definite refusals (4xx validation,
 * credit, stock) are never queued: they would fail again on sync.
 */
export function isVanOfflineQueueableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof err.status === 'number' ? err.status : undefined;
  if (
    status === 0 ||
    status === 408 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return true;
  }
  if (status != null && status >= 400) return false;
  if (
    err.code === 'network_error' ||
    err.code === 'timeout' ||
    err.code === 'maintenance'
  ) {
    return true;
  }
  const message = String(err.message || '').toLowerCase();
  return (
    message.includes('failed to fetch') ||
    message.includes('networkerror') ||
    message.includes('network') ||
    message.includes('offline')
  );
}
