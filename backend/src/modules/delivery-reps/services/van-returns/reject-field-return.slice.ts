import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { AUDIT_EVENT_CODES, AuditService } from '../../../../core/audit/audit.service';

export class RejectFieldReturnSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit?: AuditService,
  ) {}

  /**
   * Rejects a pending field return with a reason, writing the audit row in the
   * same transaction so a rolled-back rejection leaves no audit trace.
   */
  async rejectFieldReturn(tenantId: string, returnId: number, rejectionReason: string, rejectedByUserId: number) {
    return this.db.transaction().execute(async (trx) => {
      const ret = await trx
        .selectFrom('van_field_returns')
        .select(['id', 'status', 'account_id', 'doc_no', 'customer_id', 'trip_id', 'total_amount'])
        .where('id', '=', returnId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!ret) throw new AppError('طلب المرتجع غير موجود', 'RETURN_NOT_FOUND', 404);
      if (ret.status !== 'pending_approval') {
        throw new AppError(`طلب المرتجع تمت معالجته بالفعل بحالة (${ret.status})`, 'RETURN_ALREADY_PROCESSED', 409);
      }

      const reason = rejectionReason || 'تم الرفض بواسطة الإدارة';
      // P1-07 hardening: conditional flip inside the transaction —
      // only a still-pending row may be rejected; zero rows means
      // another decision already landed.
      const flipped = await trx
        .updateTable('van_field_returns')
        .set({
          status: 'rejected',
          rejection_reason: reason,
          approved_by: rejectedByUserId,
          approved_at: sql<string>`NOW()`,
          updated_at: sql<string>`NOW()`,
        })
        .where('id', '=', returnId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending_approval')
        .returning(['id'])
        .executeTakeFirst();
      if (!flipped) {
        throw new AppError('طلب المرتجع تمت معالجته بالفعل', 'RETURN_ALREADY_PROCESSED', 409);
      }

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'رفض مرتجع ميداني',
          `رفض المرتجع الميداني ${ret.doc_no || `#${returnId}`} للعميل #${Number(ret.customer_id)} من الرحلة #${Number(ret.trip_id)} بقيمة ${Number(ret.total_amount || 0)} — السبب: ${reason}`,
          { userId: rejectedByUserId, tenantId, accountId: String(ret.account_id || tenantId) },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_RETURN_REJECTED },
        );
      }

      return { ok: true, returnId, status: 'rejected' };
    });
  }
}
