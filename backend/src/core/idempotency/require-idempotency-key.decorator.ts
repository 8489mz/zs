import { HttpException, HttpStatus, SetMetadata } from '@nestjs/common';

/**
 * Mandatory idempotency, opt-in per route (Core Pack 2, Axis D).
 *
 * The IdempotencyInterceptor stays opt-in globally: a route WITHOUT
 * this marker behaves exactly as before (no x-idempotency-key header
 * means pass-through), so cashier/POS and every other unmarked route
 * can never be blocked by this mechanism. A route WITH the marker is
 * fail-closed: a missing or blank x-idempotency-key is rejected with
 * IDEMPOTENCY_KEY_REQUIRED before the handler runs, instead of
 * silently executing unprotected.
 *
 * A route may only be marked when every frontend caller already
 * sends a stable, action-scoped key (double-clicks and retries reuse
 * the same key). Marking a route whose callers are keyless would
 * break them; that proof belongs in the change that adds the marker.
 *
 * Two enforcement shapes, one error:
 * - Routes carrying @UseInterceptors(IdempotencyInterceptor): the
 *   interceptor reads this metadata and enforces it.
 * - Service-keyed routes (purchase create, customer/supplier
 *   payments) deliberately do NOT carry the interceptor — the
 *   service holds the single reservation point (pinned by
 *   idempotency-coverage-r2). Those handlers call
 *   assertIdempotencyKeyPresent() with the header value instead;
 *   the marker still documents the contract on the route.
 */
export const REQUIRE_IDEMPOTENCY_KEY = 'requireIdempotencyKey';

export const RequireIdempotencyKey = () => SetMetadata(REQUIRE_IDEMPOTENCY_KEY, true);

export function idempotencyKeyRequiredError(): HttpException {
  return new HttpException(
    {
      message:
        'x-idempotency-key header is required for this operation; the request was not executed. Retry with a stable key for this action.',
      code: 'IDEMPOTENCY_KEY_REQUIRED',
    },
    HttpStatus.BAD_REQUEST,
  );
}

/**
 * Fail-closed check for service-keyed routes that cannot carry the
 * interceptor (single reservation point in the service). Returns the
 * trimmed key so the handler forwards exactly what was validated.
 */
export function assertIdempotencyKeyPresent(idempotencyKey?: string): string {
  const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!cleanKey) {
    throw idempotencyKeyRequiredError();
  }
  return cleanKey;
}
