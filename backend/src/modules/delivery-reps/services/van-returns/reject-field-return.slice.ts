import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { AUDIT_EVENT_CODES, AuditService } from '../../../../core/audit/audit.service';
import { moveVanStock } from '../van-common.util';
import { deductVanPharmacyBatchesVan, deductVanSaleInventoryBatches } from '../van-inventory-batches.helper';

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
      // INV-VAN-RETURN-PROVISIONAL-STOCK: rejection takes the
      // provisional goods back out of sellable van stock; if they
      // were already resold the rejection refuses plainly — the
      // return must be approved/accounted instead.
      const provisional = await trx
        .selectFrom('stock_movements')
        .select(['product_id', 'qty', 'location_id'])
        .where('tenant_id', '=', tenantId)
        .where('reference_type', '=', 'van_field_return')
        .where('reference_id', '=', returnId)
        .where('movement_type', '=', 'van_sale_return_provisional')
        .execute();
      for (const mv of provisional) {
        try {
          await moveVanStock(trx, {
            productId: Number(mv.product_id),
            delta: -Math.abs(Number(mv.qty || 0)),
            locationId: Number(mv.location_id),
            tenantId,
            accountId: String(ret.account_id || tenantId),
            movementType: 'van_sale_return_provisional_reversal',
            note: 'رفض مرتجع ميداني — إخراج البضاعة المؤقتة من مخزون العربية',
            referenceType: 'van_field_return',
            referenceId: returnId,
            skipGlobalUpdate: false,
            unitCost: 0,
          });
        } catch {
          throw new AppError(
            'مش هينفع رفض المرتجع ده: البضاعة اتباعت خلاص من العربية — اعتمد المرتجع عشان حساب العميل يتسوى صح',
            'RETURN_PROVISIONAL_ALREADY_SOLD',
            409,
          );
        }
        const scope = { tenantId, accountId: String(ret.account_id || tenantId) };
        await deductVanPharmacyBatchesVan(
          trx,
          Number(mv.product_id),
          Math.abs(Number(mv.qty || 0)),
          scope,
          Number(mv.location_id),
        );
        await deductVanSaleInventoryBatches(
          trx,
          Number(mv.product_id),
          Math.abs(Number(mv.qty || 0)),
          scope,
          Number(mv.location_id),
        );
      }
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
