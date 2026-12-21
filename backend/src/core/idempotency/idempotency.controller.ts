import { Controller, Get, Param, Post, Query, Req, UseGuards, HttpException, HttpStatus, Inject } from '@nestjs/common';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { AllowAuthenticated, RequirePermissions } from '../auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../auth/interfaces/request-with-auth.interface';
import { Kysely } from 'kysely';
import { Database } from '../../database/database.types';
import { KYSELY_DB } from '../../database/database.constants';
import { IdempotencyService, IDEMPOTENCY_STUCK_PROCESSING_MS } from './idempotency.service';

/** Same manager list as reset-failed (INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP);
 * inside a tenant ADMIN = super_admin, both are listed. */
function isManagerOrAdmin(role: string | undefined): boolean {
  return ['admin', 'super_admin', 'manager'].includes(String(role || '').trim());
}

@Controller(['api/operations', 'api/v1/operations'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
export class IdempotencyController {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly idempotencyService: IdempotencyService,
  ) {}

  /**
   * INV-IDEMPOTENCY-RETENTION-REVIEW-QUEUE (D5): manual review
   * queue. Read-only — nothing here retries an operation.
   */
  @Get('review-queue')
  @AllowAuthenticated()
  async listReviewQueue(@Query('limit') limit: string | undefined, @Req() req: RequestWithAuth) {
    const { tenantId, accountId } = req.authContext!;
    if (!tenantId || !accountId) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    const auth = req.authContext!;
    // C14: manager/admin sees the whole queue; anyone else only
    // operations they reserved themselves.
    const items = await this.idempotencyService.listOperationsNeedingReview(
      { tenantId, accountId },
      limit === undefined ? 50 : Number(limit),
      { userId: auth.userId, isManagerOrAdmin: isManagerOrAdmin(auth.role) },
    );
    return { items };
  }

  /**
   * INV-IDEMPOTENCY-RETENTION-REVIEW-QUEUE (D5): explicit staff
   * prune of terminal rows older than 30 days. No scheduler exists
   * in this codebase, so the prune is a deliberate human action,
   * gated on settings management, never automatic.
   */
  @Post('prune')
  @RequirePermissions('canManageSettings')
  async pruneTerminal(@Req() req: RequestWithAuth) {
    const { tenantId, accountId } = req.authContext!;
    if (!tenantId || !accountId) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    return this.idempotencyService.pruneTerminalOperations({ tenantId, accountId });
  }

  @Get(':operationType/:idempotencyKey/status')
  @AllowAuthenticated()
  async getOperationStatus(
    @Param('operationType') operationType: string,
    @Param('idempotencyKey') idempotencyKey: string,
    @Req() req: RequestWithAuth,
  ) {
    const { tenantId, accountId } = req.authContext!;
    if (!tenantId || !accountId) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    const execution = await this.db
      .selectFrom('operation_executions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('account_id', '=', accountId)
      .where('idempotency_key', '=', idempotencyKey)
      .where('operation_type', '=', operationType)
      .executeTakeFirst();

    if (!execution) {
      return { status: 'not_found' };
    }

    // C14: status + stored response_payload belong to the reserving
    // user or a manager/admin. Unattributed rows (legacy / service-
    // level reservations) are manager-only, same rule as reset-failed.
    // A specific 403, never 'not_found': the frontend releases its
    // stable key on not_found, which would invite a duplicate resend.
    const auth = req.authContext!;
    const ownerUserId = execution.created_by_user_id ?? null;
    if (!isManagerOrAdmin(auth.role) && ownerUserId !== auth.userId) {
      throw new HttpException(
        {
          message: 'لا يمكن قراءة حالة عملية لمستخدم آخر إلا بصلاحية مدير',
          code: 'IDEMPOTENCY_OPERATION_NOT_OWNER',
        },
        HttpStatus.FORBIDDEN,
      );
    }

    const response = {
      status: execution.status,
      operationType: execution.operation_type,
      documentId: execution.document_id,
      // INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: the stored
      // refusal code rides beside its response payload so the
      // returns workspace can name the exact refusal even when the
      // original POST error surfaced only generically.
      errorCode: execution.error_code,
      response: execution.response_payload ? JSON.parse(execution.response_payload) : undefined,
    };

    if (execution.status === 'processing') {
      const ageMs = Date.now() - new Date(execution.updated_at).getTime();
      if (ageMs > IDEMPOTENCY_STUCK_PROCESSING_MS) {
        response.status = 'recovery_required';
      } else {
        (response as any).retryAfterMs = 2000; // Suggest retry in 2 seconds
      }
    }

    return response;
  }

  @Post(':operationType/:idempotencyKey/reset-failed')
  @AllowAuthenticated()
  async resetFailedOperation(
    @Param('operationType') operationType: string,
    @Param('idempotencyKey') idempotencyKey: string,
    @Req() req: RequestWithAuth,
  ) {
    const { tenantId, accountId } = req.authContext!;
    if (!tenantId || !accountId) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    const auth = req.authContext!;
    return this.idempotencyService.resetTerminalFailedOperation({
      tenantId,
      accountId,
      operationType,
      idempotencyKey,
      resetByUserId: auth.userId,
      resetByUsername: auth.username,
      // INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP: same
      // manager/admin list as CashDrawerAuthService
      // .canReviewPendingShift — an admin (or super_admin /
      // manager) may reset another cashier's row.
      isManagerOrAdmin: isManagerOrAdmin(auth.role),
    });
  }
}
