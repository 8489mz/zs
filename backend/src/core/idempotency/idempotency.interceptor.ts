import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  ConflictException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Observable, from, of, throwError } from 'rxjs';
import { catchError, map, switchMap } from 'rxjs/operators';
import { Reflector } from '@nestjs/core';
import { IdempotencyService, isTransientIdempotencyError } from './idempotency.service';
import { RequestWithAuth } from '../auth/interfaces/request-with-auth.interface';
import { idempotencyStorage } from './idempotency.context';
import { REQUIRE_IDEMPOTENCY_KEY, idempotencyKeyRequiredError } from './require-idempotency-key.decorator';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(
    private readonly idempotencyService: IdempotencyService,
    // Optional only so direct construction in specs keeps working;
    // Nest DI always supplies Reflector. When it is absent the
    // metadata is read directly, so a marked route stays fail-closed
    // either way — never fail-open.
    private readonly reflector?: Reflector,
  ) {}

  private isIdempotencyKeyRequired(context: ExecutionContext): boolean {
    // Real Nest contexts always expose getHandler/getClass; minimal
    // stand-in contexts in older specs may not. Those carry no route
    // metadata, so they are unmarked by construction.
    if (typeof context.getHandler !== 'function' || typeof context.getClass !== 'function') {
      return false;
    }
    const handler = context.getHandler();
    const controllerClass = context.getClass();
    if (this.reflector) {
      return !!this.reflector.getAllAndOverride<boolean>(REQUIRE_IDEMPOTENCY_KEY, [handler, controllerClass]);
    }
    const read = (target: object): unknown =>
      typeof Reflect.getMetadata === 'function' ? Reflect.getMetadata(REQUIRE_IDEMPOTENCY_KEY, target) : undefined;
    return !!(read(handler) ?? read(controllerClass));
  }

  /**
   * INV-IDEMPOTENCY-FINALIZE-AWAITED: the business work committed,
   * but its result could not be recorded (finalize failed). The
   * response is still the committed result — failing the request
   * now would invite a retry against an operation whose work is
   * already done. The row is marked recovery_required (guarded:
   * only from 'processing') and the failure is logged loudly, so a
   * retry gets a clear 422 instead of spinning on 'processing'.
   */
  private async flagFinalizeFailure(
    reservation: {
      tenantId: string;
      accountId: string;
      idempotencyKey: string;
      operationType: string;
    },
    finalizeErr: unknown,
  ): Promise<void> {
    this.logger.error(
      `Idempotency finalize failed for key=${reservation.idempotencyKey} operation=${reservation.operationType}: ${(finalizeErr as any)?.message || finalizeErr}`,
    );
    try {
      await this.idempotencyService.markRecoveryRequired(reservation, 'IDEMPOTENCY_FINALIZE_FAILED');
    } catch (markErr: any) {
      this.logger.error(
        `Idempotency recovery marking failed for key=${reservation.idempotencyKey}: ${markErr?.message || markErr}`,
      );
    }
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const rawHeader = request.headers['x-idempotency-key'];
    const idempotencyKey =
      typeof rawHeader === 'string'
        ? rawHeader.trim()
        : Array.isArray(rawHeader)
          ? String(rawHeader[0] || '').trim()
          : '';

    const method = (request.method || '').toUpperCase();
    // Non-mutating read-only HTTP methods must not reserve idempotency operations
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      return next.handle();
    }

    // Mandatory idempotency is opt-in per route (@RequireIdempotencyKey):
    // a marked mutating route without a key is rejected fail-closed
    // before the handler runs. Unmarked routes are unchanged below —
    // no global flip, cashier/POS routes are never marked.
    if (!idempotencyKey && this.isIdempotencyKeyRequired(context)) {
      return throwError(() => idempotencyKeyRequiredError());
    }

    // Only apply if key is provided and user is authenticated
    if (!idempotencyKey || !request.authContext) {
      return next.handle();
    }

    const { tenantId, accountId } = request.authContext;
    const routePath = request.route?.path || request.path || '';
    const operationType = `${request.method}:${routePath}`;
    // C15: fingerprint covers body + params + query + reserving user.
    const requestHash = this.idempotencyService.generateRequestHash(request.body, request.params, {
      query: request.query,
      userId: request.authContext.userId,
    });
    const legacyRequestHash = this.idempotencyService.generateRequestHash(request.body, request.params);

    const reservation = {
      tenantId: tenantId || '',
      accountId: accountId || '',
      idempotencyKey,
      operationType,
      requestHash,
      legacyRequestHash,
      // INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP: stamp the
      // reserving user so a later reset can check ownership.
      createdByUserId: request.authContext.userId,
    };

    return from(this.idempotencyService.reserveOperation(reservation)).pipe(
      switchMap((existingResult) => {
        if (existingResult) {
          if (existingResult.status === 'committed') {
            return of(existingResult.responsePayload);
          } else if (existingResult.status === 'failed') {
            // Return stored failure, preserving its code so the UI
            // names the refusal instead of the generic sentence.
            const stored = existingResult.responsePayload;
            const storedBody =
              stored && typeof stored === 'object'
                ? { ...stored, code: stored.code || existingResult.errorCode }
                : { message: stored || 'Operation previously failed', code: existingResult.errorCode };
            return throwError(() => new HttpException(storedBody, HttpStatus.BAD_REQUEST));
          } else if (existingResult.status === 'processing') {
            return throwError(() => new ConflictException('Operation is currently processing'));
          } else if (existingResult.status === 'recovery_required') {
            return throwError(
              () => new HttpException('Operation requires manual recovery', HttpStatus.UNPROCESSABLE_ENTITY),
            );
          }
        }

        // Proceed to handler if reserved, wrapping in AsyncLocalStorage context
        return new Observable<any>((subscriber) => {
          idempotencyStorage.run({ idempotencyKey, operationType, accountId: reservation.accountId }, () => {
            // INV-IDEMPOTENCY-FINALIZE-AWAITED: the finalize is
            // awaited BEFORE the response is emitted. The old
            // fire-and-forget tap() let the response (and a fast
            // retry) outrun the commit, and swallowed finalize
            // failures left the row stuck on 'processing'.
            next
              .handle()
              .pipe(
                switchMap((res) =>
                  from(this.idempotencyService.finalizeIfStillProcessing(reservation, res)).pipe(
                    map(() => res),
                    catchError((finalizeErr) =>
                      from(this.flagFinalizeFailure(reservation, finalizeErr)).pipe(map(() => res)),
                    ),
                  ),
                ),
                catchError((err) => {
                  const errorCode = err && (err.code || err.name) ? String(err.code || err.name) : 'UNKNOWN_ERROR';
                  const rawPayload =
                    typeof err?.getResponse === 'function'
                      ? err.getResponse()
                      : { message: err?.message || 'Operation failed' };
                  const errorPayload =
                    rawPayload && typeof rawPayload === 'object'
                      ? { ...rawPayload, code: rawPayload.code || errorCode }
                      : { message: String(rawPayload), code: errorCode };

                  // C16: transient 5xx/unknown releases the reservation
                  // so the same key can retry; only deterministic 4xx
                  // refusals are stored as permanent failures.
                  const settleFailure = isTransientIdempotencyError(err)
                    ? this.idempotencyService.releaseTransientFailure(reservation)
                    : this.idempotencyService.recordFailure(reservation, errorCode, errorPayload);
                  return from(settleFailure).pipe(
                    switchMap(() => throwError(() => err)),
                    catchError(() => throwError(() => err)),
                  );
                }),
              )
              .subscribe(subscriber);
          });
        });
      }),
    );
  }
}
