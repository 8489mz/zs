import { ConflictException, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { Database } from '../../database/database.types';
import { KYSELY_DB } from '../../database/database.constants';
import { AppError } from '../../common/errors/app-error';
import { idempotencyStorage } from './idempotency.context';
import * as crypto from 'crypto';

export interface IdempotencyReservation {
  tenantId: string;
  accountId: string;
  idempotencyKey: string;
  operationType: string;
  requestHash: string;
  /** INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP (migration 0347): the user who reserved the operation, stamped by the interceptor; absent for service-level reservations. */
  createdByUserId?: number;
  /** C15: pre-fingerprint hash (body+params only) accepted for rows
   * reserved before query/userId joined the fingerprint, so an
   * in-flight retry across the deploy is not refused as a payload
   * change. New reservations always store the full fingerprint. */
  legacyRequestHash?: string;
}

export interface IdempotencyResult {
  status: 'processing' | 'committed' | 'failed' | 'recovery_required';
  responsePayload?: any;
  errorCode?: string;
  documentId?: string;
}

/** A 'processing' row older than this is treated as stuck and escalates to recovery_required. */
export const IDEMPOTENCY_STUCK_PROCESSING_MS = 60000;

/** Terminal rows are pruned only once they are at least this old (D5 decision). */
export const IDEMPOTENCY_PRUNE_RETENTION_DAYS = 30;

/** Maximum UTF-8 byte size persisted in operation_executions.response_payload (64 KiB). */
export const IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES = 64 * 1024;

/**
 * Serializes a response payload for persistence in `operation_executions.response_payload`,
 * enforcing a hard UTF-8 byte ceiling (default 64 KiB).
 *
 * - Payloads within the cap are stored verbatim.
 * - Oversized payloads drop large nested arrays/blobs while preserving compact scalar
 *   metadata (`ok`, `id`, `transferId`, `documentId`, `code`, `message`, small objects)
 *   and stamping `_idempotencyPayloadTruncated: true` so idempotent retries remain
 *   contract-safe without bloating PostgreSQL storage or backups.
 */
export function serializeBoundedIdempotencyPayload(
  payload: unknown,
  options?: { documentId?: string | null; maxBytes?: number },
): { json: string; truncated: boolean; originalBytes: number } {
  const maxBytes = Math.max(256, Math.floor(options?.maxBytes ?? IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES));
  const raw = JSON.stringify(payload ?? null) ?? 'null';
  const originalBytes = Buffer.byteLength(raw, 'utf8');
  if (originalBytes <= maxBytes) {
    return { json: raw, truncated: false, originalBytes };
  }

  const summary: Record<string, unknown> = {
    _idempotencyPayloadTruncated: true,
    _originalPayloadBytes: originalBytes,
  };
  if (options?.documentId) {
    summary.documentId = String(options.documentId).slice(0, 100);
  }

  const maxNestedValueBytes = Math.min(8192, Math.floor(maxBytes / 4));
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (key.startsWith('_') || value === undefined) continue;
      let candidate: unknown;
      let include = false;
      if (value === null || typeof value === 'boolean' || typeof value === 'number') {
        candidate = value;
        include = true;
      } else if (typeof value === 'string') {
        const bytes = Buffer.byteLength(value, 'utf8');
        if (bytes <= 2048) {
          candidate = value;
          include = true;
        } else if (key === 'message' || key === 'error' || key === 'code') {
          candidate = value.slice(0, 1000);
          include = true;
        }
      } else if (typeof value === 'object') {
        const serializedVal = JSON.stringify(value);
        if (serializedVal && Buffer.byteLength(serializedVal, 'utf8') <= maxNestedValueBytes) {
          candidate = value;
          include = true;
        }
      }
      if (!include) continue;
      summary[key] = candidate;
      if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > maxBytes) {
        delete summary[key];
      }
    }
  } else if (typeof payload === 'string') {
    const budget = Math.max(0, Math.min(1000, maxBytes - 160));
    summary.message = payload.slice(0, budget);
  }

  let json = JSON.stringify(summary);
  if (Buffer.byteLength(json, 'utf8') > maxBytes) {
    const minimal: Record<string, unknown> = {
      _idempotencyPayloadTruncated: true,
      _originalPayloadBytes: originalBytes,
    };
    if (options?.documentId) minimal.documentId = String(options.documentId).slice(0, 100);
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      if (typeof rec.ok === 'boolean') minimal.ok = rec.ok;
      if (typeof rec.code === 'string') minimal.code = rec.code.slice(0, 100);
    }
    json = JSON.stringify(minimal);
  }

  return { json, truncated: true, originalBytes };
}

export interface IdempotencyReviewItem {
  idempotencyKey: string;
  operationType: string;
  /** Effective status: both classes below need manual recovery; nothing here auto-retries. */
  status: 'recovery_required';
  errorCode: string | null;
  documentId: string | null;
  updatedAt: Date;
}

/** C16: 5xx, 408/429, and status-less (unknown) errors are transient —
 * the operation may succeed on retry, so they must never be stored as
 * a permanent failure. Deterministic 4xx refusals are recorded. */
export function isTransientIdempotencyError(err: unknown): boolean {
  const e = err as { getStatus?: () => number; status?: number; statusCode?: number; code?: unknown } | null;
  const status = typeof e?.getStatus === 'function' ? e.getStatus() : Number(e?.status ?? e?.statusCode ?? NaN);
  if (!Number.isFinite(status)) {
    // A status-less error carrying a business code is a deterministic
    // refusal (recorded); a bare unknown crash is transient (released).
    return !(typeof e?.code === 'string' && e.code.length > 0);
  }
  return status >= 500 || status === 408 || status === 429;
}

@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  /**
   * Generates a deterministic hash of the payload, including path parameters and ignoring volatile fields.
   */
  generateRequestHash(payload: any, pathParams?: any, scope?: { query?: any; userId?: number }): string {
    const cleanPayload = this.stripVolatileFields(payload || {});
    const cleanParams =
      pathParams && typeof pathParams === 'object' && Object.keys(pathParams).length > 0
        ? this.sortKeysRecursively(pathParams)
        : undefined;
    // C15: query string and reserving user are part of the fingerprint
    // when the caller supplies them (interceptor / executeIdempotent),
    // so the same key+body under a different query or user can never
    // replay another request's stored response. Omitted scope keeps
    // the historical body(+params) hash byte-identical for the
    // service-level callers that reserve without a request.
    const cleanScope =
      scope && (scope.query !== undefined || scope.userId !== undefined)
        ? {
            ...(scope.query !== undefined ? { query: this.stripVolatileFields(scope.query || {}) } : {}),
            ...(scope.userId !== undefined ? { userId: scope.userId } : {}),
          }
        : undefined;

    const dataToHash =
      cleanParams || cleanScope
        ? {
            body: cleanPayload,
            ...(cleanParams ? { params: cleanParams } : {}),
            ...(cleanScope ? { scope: cleanScope } : {}),
          }
        : cleanPayload;
    // Sort keys recursively for deterministic serialization regardless of insertion order
    const serialized = JSON.stringify(this.sortKeysRecursively(dataToHash)) || '{}';
    return crypto.createHash('sha256').update(serialized).digest('hex');
  }

  private sortKeysRecursively(obj: any): any {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map((item) => this.sortKeysRecursively(item));
    const sorted: Record<string, any> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = this.sortKeysRecursively(obj[key]);
    }
    return sorted;
  }

  private stripVolatileFields(payload: any): any {
    if (!payload || typeof payload !== 'object') return payload;
    if (Array.isArray(payload)) return payload.map((item) => this.stripVolatileFields(item));

    const clone = { ...payload };
    const volatileKeys = [
      'timestamp',
      'clientTime',
      'requestId',
      'offlineDocNo',
      'offlineCreatedAt',
      'offlineOpenedAt',
    ];
    for (const key of volatileKeys) {
      delete clone[key];
    }
    for (const key of Object.keys(clone)) {
      if (typeof clone[key] === 'object') {
        clone[key] = this.stripVolatileFields(clone[key]);
      }
    }
    return clone;
  }

  /**
   * Reserves an operation execution. Throws an error or returns previous result if it exists.
   * If it successfully reserves, it returns void, and the caller must proceed with the business transaction.
   */
  async reserveOperation(params: IdempotencyReservation): Promise<IdempotencyResult | null> {
    const existingAny = await this.db
      .selectFrom('operation_executions')
      .selectAll()
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .execute();

    if (existingAny.length > 0) {
      const matchingOp = existingAny.find((r) => r.operation_type === params.operationType);
      if (!matchingOp) {
        throw new AppError(
          'Idempotency key reused for a different business operation',
          'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_OPERATION',
          400,
        );
      }

      this.assertReservationOwner(matchingOp, params);
      if (!this.requestHashMatches(matchingOp.request_hash, params)) {
        throw new AppError(
          'Idempotency key reused with different payload',
          'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
          400,
        );
      }

      if (matchingOp.status === 'processing') {
        const ageMs = Date.now() - new Date(matchingOp.updated_at).getTime();
        if (ageMs > IDEMPOTENCY_STUCK_PROCESSING_MS) {
          return { status: 'recovery_required' };
        }
        return { status: 'processing' };
      }

      return {
        status: matchingOp.status as any,
        responsePayload: matchingOp.response_payload ? JSON.parse(matchingOp.response_payload) : undefined,
        errorCode: matchingOp.error_code || undefined,
        documentId: matchingOp.document_id || undefined,
      };
    }

    try {
      await this.db
        .insertInto('operation_executions')
        .values({
          tenant_id: params.tenantId,
          account_id: params.accountId,
          idempotency_key: params.idempotencyKey,
          operation_type: params.operationType,
          status: 'processing',
          request_hash: params.requestHash,
          created_by_user_id: params.createdByUserId ?? null,
          created_at: sql`CURRENT_TIMESTAMP`,
          updated_at: sql`CURRENT_TIMESTAMP`,
        })
        .execute();

      return null; // Reservation successful
    } catch (error: any) {
      // Catch unique constraint violation in race conditions
      if (error.code === '23505' || error.message?.includes('UNIQUE') || error.message?.includes('duplicate key')) {
        const existing = await this.db
          .selectFrom('operation_executions')
          .selectAll()
          .where('tenant_id', '=', params.tenantId)
          .where('account_id', '=', params.accountId)
          .where('idempotency_key', '=', params.idempotencyKey)
          .execute();

        const match = existing.find((r) => r.operation_type === params.operationType);
        if (!match) {
          throw new AppError(
            'Idempotency key reused for a different business operation',
            'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_OPERATION',
            400,
          );
        }

        this.assertReservationOwner(match, params);
        if (!this.requestHashMatches(match.request_hash, params)) {
          throw new AppError(
            'Idempotency key reused with different payload',
            'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
            400,
          );
        }

        if (match.status === 'processing') {
          const ageMs = Date.now() - new Date(match.updated_at).getTime();
          if (ageMs > IDEMPOTENCY_STUCK_PROCESSING_MS) {
            return { status: 'recovery_required' };
          }
          return { status: 'processing' };
        }

        return {
          status: match.status as any,
          responsePayload: match.response_payload ? JSON.parse(match.response_payload) : undefined,
          errorCode: match.error_code || undefined,
          documentId: match.document_id || undefined,
        };
      }
      throw error;
    }
  }

  private requestHashMatches(storedHash: string, params: IdempotencyReservation): boolean {
    return storedHash === params.requestHash || (!!params.legacyRequestHash && storedHash === params.legacyRequestHash);
  }

  /** C15: a key reserved by one user must never replay (or block on)
   * another user's request in the same tenant/account. Unattributed
   * rows and internal service-level callers (no user) keep the
   * historical behaviour — the route's own permission gate already ran. */
  private assertReservationOwner(row: { created_by_user_id?: number | null }, params: IdempotencyReservation): void {
    const owner = row.created_by_user_id ?? null;
    if (owner !== null && params.createdByUserId !== undefined && Number(owner) !== Number(params.createdByUserId)) {
      throw new AppError(
        'Idempotency key belongs to an operation reserved by another user',
        'IDEMPOTENCY_KEY_OWNED_BY_ANOTHER_USER',
        403,
      );
    }
  }

  /** C16: a transient failure (5xx / unknown) must not become a
   * permanent 'failed' row that blocks retry for the 30-day
   * retention window. Release the reservation so the same key can
   * re-execute; guarded to a still-processing row with no document,
   * so work that actually committed is never un-recorded. */
  async releaseTransientFailure(
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'>,
  ): Promise<void> {
    await this.db
      .deleteFrom('operation_executions')
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .where('operation_type', '=', params.operationType)
      .where('status', '=', 'processing')
      .where('document_id', 'is', null)
      .execute();
  }

  /**
   * Records a confirmed failure outside the main transaction (or in a separate short transaction).
   */
  async recordFailure(
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'>,
    errorCode: string,
    responsePayload?: any,
  ): Promise<void> {
    // Prevent overwriting a committed operation (Point #3)
    // Only update if it's currently processing and no document is linked
    let serializedPayload: string | null = null;
    if (responsePayload) {
      const bounded = serializeBoundedIdempotencyPayload(responsePayload);
      serializedPayload = bounded.json;
      if (bounded.truncated) {
        this.logger.warn(
          `Truncated oversized failure response_payload (${bounded.originalBytes}B > ${IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES}B) for operation=${params.operationType} key=${params.idempotencyKey}`,
        );
      }
    }
    await this.db
      .updateTable('operation_executions')
      .set({
        status: 'failed',
        error_code: errorCode,
        response_payload: serializedPayload,
        updated_at: sql`CURRENT_TIMESTAMP`,
        completed_at: sql`CURRENT_TIMESTAMP`,
      })
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .where('operation_type', '=', params.operationType)
      .where('status', '=', 'processing')
      .where('document_id', 'is', null)
      .execute();
  }

  /**
   * Commits the operation inside the business transaction.
   */
  async commitOperation(
    trx: Kysely<Database>,
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'>,
    responsePayload: any,
    documentId?: string,
  ): Promise<void> {
    const bounded = serializeBoundedIdempotencyPayload(responsePayload, { documentId: documentId || null });
    if (bounded.truncated) {
      this.logger.warn(
        `Truncated oversized committed response_payload (${bounded.originalBytes}B > ${IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES}B) for operation=${params.operationType} key=${params.idempotencyKey}`,
      );
    }
    await trx
      .updateTable('operation_executions')
      .set({
        status: 'committed',
        response_payload: bounded.json,
        document_id: documentId || null,
        updated_at: sql`CURRENT_TIMESTAMP`,
        completed_at: sql`CURRENT_TIMESTAMP`,
      })
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .where('operation_type', '=', params.operationType)
      .execute();
  }

  /**
   * Finalizes an operation if it is still marked 'processing'.
   * Used by interceptor to guarantee handlers that never called commitOperation
   * do not leave a permanent 'processing' reservation.
   */
  async finalizeIfStillProcessing(
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'>,
    responsePayload: any,
  ): Promise<void> {
    const bounded = serializeBoundedIdempotencyPayload(responsePayload ?? null);
    if (bounded.truncated) {
      this.logger.warn(
        `Truncated oversized finalized response_payload (${bounded.originalBytes}B > ${IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES}B) for operation=${params.operationType} key=${params.idempotencyKey}`,
      );
    }
    await this.db
      .updateTable('operation_executions')
      .set({
        status: 'committed',
        response_payload: bounded.json,
        updated_at: sql`CURRENT_TIMESTAMP`,
        completed_at: sql`CURRENT_TIMESTAMP`,
      })
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .where('operation_type', '=', params.operationType)
      .where('status', '=', 'processing')
      .execute();
  }

  /**
   * Marks a still-processing operation as needing manual recovery
   * (INV-IDEMPOTENCY-FINALIZE-AWAITED). Used only when the business
   * work committed but its result could not be recorded: the guarded
   * WHERE status = 'processing' never overwrites a committed or
   * failed row. A retry then reads 'recovery_required' (422) instead
   * of spinning on 'processing'.
   */
  async markRecoveryRequired(
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'>,
    errorCode: string,
  ): Promise<void> {
    await this.db
      .updateTable('operation_executions')
      .set({
        status: 'recovery_required',
        error_code: errorCode,
        updated_at: sql`CURRENT_TIMESTAMP`,
        completed_at: sql`CURRENT_TIMESTAMP`,
      })
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .where('operation_type', '=', params.operationType)
      .where('status', '=', 'processing')
      .execute();
  }

  /**
   * Explicitly clears a confirmed-rolled-back ('failed' with document_id IS NULL)
   * reservation so an offline outbox item whose business blocker was resolved
   * (e.g. stock replenished, shift opened, credit limit updated) can be retried
   * safely under the SAME stable idempotency key without minting a new key.
   * Never touches 'committed', 'processing', 'recovery_required', or any row with a document_id.
   */
  /**
   * INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP: resetting a failed
   * operation is an audited, owned action, not a silent wipe.
   * Only the user who reserved the operation
   * (created_by_user_id, stamped by the interceptor) or a
   * manager/admin may reset it; unattributed rows (legacy, or
   * service-level reservations with no user) are manager/admin
   * only. The audit row in pos_audit_events is written in the
   * SAME transaction, BEFORE the delete, and carries the stored
   * error being cleared — a reset can never erase its own
   * evidence. Never touches 'committed', 'processing',
   * 'recovery_required', or any row with a document_id.
   */
  async resetTerminalFailedOperation(
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'> & {
      resetByUserId: number;
      resetByUsername: string;
      isManagerOrAdmin: boolean;
    },
  ): Promise<{ reset: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('operation_executions')
        .select(['created_by_user_id', 'error_code', 'response_payload'])
        .where('tenant_id', '=', params.tenantId)
        .where('account_id', '=', params.accountId)
        .where('idempotency_key', '=', params.idempotencyKey)
        .where('operation_type', '=', params.operationType)
        .where('status', '=', 'failed')
        .where('document_id', 'is', null)
        .executeTakeFirst();
      if (!row) return { reset: false };
      const ownerUserId = row.created_by_user_id ?? null;
      if (ownerUserId !== params.resetByUserId && !params.isManagerOrAdmin) {
        throw new AppError(
          'لا يمكن إعادة ضبط عملية فاشلة لمستخدم آخر إلا بصلاحية مدير',
          'IDEMPOTENCY_RESET_NOT_OWNER',
          403,
        );
      }
      const storedError = row.response_payload ? String(row.response_payload) : null;
      await trx
        .insertInto('pos_audit_events')
        .values({
          tenant_id: params.tenantId,
          account_id: params.accountId,
          event_type: 'offline_idempotency_reset_failed',
          user_id: params.resetByUserId,
          sale_id: null,
          product_id: null,
          amount: 0,
          reason: `إعادة ضبط عملية أوفلاين فاشلة ${params.operationType} (${params.idempotencyKey}) بعد خطأ ${row.error_code ?? 'غير معروف'} بواسطة ${params.resetByUsername}`,
          metadata: JSON.stringify({
            idempotencyKey: params.idempotencyKey,
            operationType: params.operationType,
            errorCode: row.error_code ?? null,
            responsePayload: storedError ? storedError.slice(0, 2000) : null,
            ownerUserId,
            resetByUserId: params.resetByUserId,
            resetByUsername: params.resetByUsername,
          }),
        })
        .execute();
      await trx
        .deleteFrom('operation_executions')
        .where('tenant_id', '=', params.tenantId)
        .where('account_id', '=', params.accountId)
        .where('idempotency_key', '=', params.idempotencyKey)
        .where('operation_type', '=', params.operationType)
        .where('status', '=', 'failed')
        .where('document_id', 'is', null)
        .execute();
      return { reset: true };
    });
  }

  /**
   * INV-IDEMPOTENCY-RETENTION-REVIEW-QUEUE (D5): deletes only
   * TERMINAL rows (committed / failed) whose completed_at is at
   * least 30 days old. 'processing' and 'recovery_required' rows are
   * never deleted here — they are the review queue's input, and
   * deleting them would destroy the only trace of an ambiguous
   * operation. Rows with a NULL completed_at are kept (unknown age).
   * The retention floor is 30 days: a smaller requested value is
   * clamped up, so no caller can prune recent history by accident.
   * There is no scheduler in this codebase; the prune is an explicit
   * staff action through the operations controller.
   */
  async pruneTerminalOperations(
    scope: { tenantId: string; accountId: string },
    retentionDays: number = IDEMPOTENCY_PRUNE_RETENTION_DAYS,
  ): Promise<{ deleted: number }> {
    const retention = Math.max(
      IDEMPOTENCY_PRUNE_RETENTION_DAYS,
      Math.floor(retentionDays) || IDEMPOTENCY_PRUNE_RETENTION_DAYS,
    );
    const cutoff = new Date(Date.now() - retention * 24 * 60 * 60 * 1000);
    const result = await this.db
      .deleteFrom('operation_executions')
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId)
      .where('status', 'in', ['committed', 'failed'])
      .where('completed_at', '<', cutoff)
      .executeTakeFirst();
    return { deleted: Number(result.numDeletedRows ?? 0) };
  }

  /**
   * INV-IDEMPOTENCY-RETENTION-REVIEW-QUEUE (D5): the manual review
   * queue — 'recovery_required' rows of any age plus 'processing'
   * rows stuck past the 60-second escalation threshold, oldest
   * first. Read-only: nothing here retries or re-drives an operation
   * (D5 forbids automatic retry). Tenant- and account-scoped.
   */
  async listOperationsNeedingReview(
    scope: { tenantId: string; accountId: string },
    limit = 50,
    viewer?: { userId: number; isManagerOrAdmin: boolean },
  ): Promise<IdempotencyReviewItem[]> {
    const capped = Math.min(100, Math.max(1, Math.floor(limit) || 50));
    const stuckCutoff = new Date(Date.now() - IDEMPOTENCY_STUCK_PROCESSING_MS);
    let query = this.db
      .selectFrom('operation_executions')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId);
    // C14: a non-manager sees only operations they reserved;
    // unattributed rows are manager-only (same rule as reset-failed).
    // The controller always passes a viewer; omitting it is the
    // internal/manager-equivalent call.
    if (viewer && !viewer.isManagerOrAdmin) {
      query = query.where('created_by_user_id', '=', viewer.userId);
    }
    const rows = await query
      .where((eb) =>
        eb.or([
          eb('status', '=', 'recovery_required'),
          eb.and([eb('status', '=', 'processing'), eb('updated_at', '<', stuckCutoff)]),
        ]),
      )
      .orderBy('updated_at', 'asc')
      .limit(capped)
      .execute();
    return rows.map((row) => ({
      idempotencyKey: row.idempotency_key,
      operationType: row.operation_type,
      status: 'recovery_required' as const,
      errorCode: row.error_code,
      documentId: row.document_id,
      updatedAt: row.updated_at as Date,
    }));
  }

  /**
   * Checks if an operation is already processed for this specific operation type.
   */
  async check(
    idempotencyKey: string,
    scope: { tenantId: string; accountId: string },
    operationType?: string,
  ): Promise<{ response: any } | null> {
    let query = this.db
      .selectFrom('operation_executions')
      .selectAll()
      .where('idempotency_key', '=', idempotencyKey)
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId);

    if (operationType) {
      query = query.where('operation_type', '=', operationType);
    }

    const record = await query.executeTakeFirst();

    if (record && record.status === 'committed') {
      return { response: record.response_payload ? JSON.parse(record.response_payload) : null };
    }
    return null;
  }

  /**
   * INV-CONVERSION-LIFECYCLE-RACES: read-only view of one reserved
   * operation, for callers that must decide what a stuck claim means
   * (order/quotation conversion recovery, stuck-claim deletion).
   * Unlike check(), this returns every status — a 'processing' row
   * and its age are evidence, not just a cache miss — and it accepts
   * an explicit executor so the read can run inside the caller's
   * transaction, after its row locks are held. Never writes.
   */
  async getOperationState(
    params: Pick<IdempotencyReservation, 'tenantId' | 'accountId' | 'idempotencyKey' | 'operationType'>,
    executor?: Kysely<Database>,
  ): Promise<{
    status: string;
    documentId: string | null;
    responsePayload: any;
    updatedAt: Date;
  } | null> {
    const db = executor ?? this.db;
    const record = await db
      .selectFrom('operation_executions')
      .selectAll()
      .where('tenant_id', '=', params.tenantId)
      .where('account_id', '=', params.accountId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .where('operation_type', '=', params.operationType)
      .executeTakeFirst();
    if (!record) return null;
    let responsePayload: any;
    try {
      responsePayload = record.response_payload ? JSON.parse(record.response_payload) : undefined;
    } catch {
      responsePayload = undefined;
    }
    return {
      status: record.status,
      documentId: record.document_id ?? null,
      responsePayload,
      updatedAt: new Date(record.updated_at),
    };
  }

  /**
   * Executes an async handler under optional x-idempotency-key protection for
   * non-SessionAuth routes (e.g. driver-portal JWT endpoints) using the exact
   * same reserve/finalize/failure semantics as IdempotencyInterceptor.
   * Backward-compatible: when idempotencyKey is omitted or blank, executes directly.
   */
  async executeIdempotent<T>(
    params: {
      tenantId: string;
      accountId: string;
      idempotencyKey?: string;
      operationType: string;
      payload?: unknown;
      pathParams?: Record<string, unknown>;
      createdByUserId?: number;
    },
    handler: () => Promise<T>,
  ): Promise<T> {
    const cleanKey = typeof params.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
    if (!cleanKey) {
      return handler();
    }

    const reservation: IdempotencyReservation = {
      tenantId: params.tenantId || '',
      accountId: params.accountId || '',
      idempotencyKey: cleanKey,
      operationType: params.operationType,
      requestHash: this.generateRequestHash(params.payload, params.pathParams, { userId: params.createdByUserId }),
      legacyRequestHash: this.generateRequestHash(params.payload, params.pathParams),
      createdByUserId: params.createdByUserId,
    };

    const existingResult = await this.reserveOperation(reservation);
    if (existingResult) {
      if (existingResult.status === 'committed') {
        return existingResult.responsePayload as T;
      }
      if (existingResult.status === 'failed') {
        const stored = existingResult.responsePayload;
        const storedBody =
          stored && typeof stored === 'object'
            ? { ...stored, code: stored.code || existingResult.errorCode }
            : { message: stored || 'Operation previously failed', code: existingResult.errorCode };
        throw new HttpException(storedBody, HttpStatus.BAD_REQUEST);
      }
      if (existingResult.status === 'processing') {
        throw new ConflictException('Operation is currently processing');
      }
      if (existingResult.status === 'recovery_required') {
        throw new HttpException('Operation requires manual recovery', HttpStatus.UNPROCESSABLE_ENTITY);
      }
    }

    return idempotencyStorage.run(
      { idempotencyKey: cleanKey, operationType: params.operationType, accountId: reservation.accountId },
      async () => {
        try {
          const result = await handler();
          try {
            await this.finalizeIfStillProcessing(reservation, result);
          } catch (finalizeErr: any) {
            this.logger.error(
              `Idempotency finalize failed for key=${reservation.idempotencyKey} operation=${reservation.operationType}: ${finalizeErr?.message || finalizeErr}`,
            );
            try {
              await this.markRecoveryRequired(reservation, 'IDEMPOTENCY_FINALIZE_FAILED');
            } catch (markErr: any) {
              this.logger.error(
                `Idempotency recovery marking failed for key=${reservation.idempotencyKey}: ${markErr?.message || markErr}`,
              );
            }
          }
          return result;
        } catch (err: any) {
          const errorCode = err && (err.code || err.name) ? String(err.code || err.name) : 'UNKNOWN_ERROR';
          const rawPayload =
            typeof err?.getResponse === 'function'
              ? err.getResponse()
              : { message: err?.message || 'Operation failed' };
          const errorPayload =
            rawPayload && typeof rawPayload === 'object'
              ? { ...rawPayload, code: rawPayload.code || errorCode }
              : { message: String(rawPayload), code: errorCode };
          try {
            // C16: transient 5xx/unknown releases the reservation for
            // retry instead of recording a permanent failure.
            if (isTransientIdempotencyError(err)) {
              await this.releaseTransientFailure(reservation);
            } else {
              await this.recordFailure(reservation, errorCode, errorPayload);
            }
          } catch {
            // Keep the original error visible to the caller.
          }
          throw err;
        }
      },
    );
  }
}
