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
   * Rejects a pending field return with a REAL reason, writing the
   * audit row in the same transaction so a rolled-back rejection
   * leaves no audit trace.
   *
   * INV-VAN-RETURN-REJECT-REAL-REASON: the generic default
   * («تم الرفض بواسطة الإدارة») told the rep nothing and hid who
   * decided what — the supervisor must write the actual reason,
   * server-enforced, exactly like late discount / payment reversal.
   *
   * INV-VAN-RETURN-REJECT-WAREHOUSE-PATH: provisional goods may no
   * longer sit in the van — the vehicle-return door unloads van
   * stock to a warehouse (van_unload_out / van_unload_in) while the
   * return is still pending. The old rejection deducted only from
   * the van location and its catch-all reported «already sold» for
   * goods sitting safely in the warehouse. Rejection now reverses
   * from where the goods actually are: the van location first,
   * then warehouse locations that received van_unload_in for this
   * product after the provisional movement (capped by both the
   * unloaded qty and the qty still there). Only a genuine
   * shortfall — named with its quantities — refuses as resold.
   */
  async rejectFieldReturn(tenantId: string, returnId: number, rejectionReason: string, rejectedByUserId: number) {
    const reason = String(rejectionReason || '').trim();
    if (reason.length < 3) {
      throw new AppError(
        'سبب رفض المرتجع إجباري — اكتب السبب الحقيقي للرفض عشان يظهر للمندوب، مش سبب عام',
        'RETURN_REJECTION_REASON_REQUIRED',
        400,
      );
    }
    return this.db.transaction().execute(async (trx) => {
      const trxAny = trx as any;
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

      const provisional = await trxAny
        .selectFrom('stock_movements')
        .select(['product_id', 'qty', 'location_id', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('reference_type', '=', 'van_field_return')
        .where('reference_id', '=', returnId)
        .where('movement_type', '=', 'van_sale_return_provisional')
        .execute();
      const scope = { tenantId, accountId: String(ret.account_id || tenantId) };
      for (const mv of provisional) {
        const productId = Number(mv.product_id);
        const needed = Math.abs(Number(mv.qty || 0));
        if (!(needed > 0)) continue;
        const vanLocationId = Number(mv.location_id);

        const stockAt = async (locationId: number): Promise<number> => {
          const row = await trxAny
            .selectFrom('product_location_stock')
            .select([sql<number>`cast(coalesce(qty, 0) as numeric)`.as('qty')])
            .where('tenant_id', '=', tenantId)
            .where('product_id', '=', productId)
            .where('location_id', '=', locationId)
            .executeTakeFirst();
          return Math.max(0, Number(row?.qty || 0));
        };

        // Segments: [locationId, qty] the reversal will deduct.
        const segments: Array<{ locationId: number; qty: number; fromWarehouse: boolean }> = [];
        let remaining = needed;
        const inVan = Math.min(remaining, await stockAt(vanLocationId));
        if (inVan > 0) {
          segments.push({ locationId: vanLocationId, qty: inVan, fromWarehouse: false });
          remaining = Number((remaining - inVan).toFixed(3));
        }
        let movedToWarehouse = 0;
        if (remaining > 0.0005) {
          const unloadRows = await trxAny
            .selectFrom('stock_movements')
            .select(['location_id', sql<number>`cast(coalesce(sum(qty), 0) as numeric)`.as('qty')])
            .where('tenant_id', '=', tenantId)
            .where('product_id', '=', productId)
            .where('movement_type', '=', 'van_unload_in')
            .where('location_id', '!=', vanLocationId)
            .where(sql<boolean>`created_at >= ${mv.created_at ?? new Date(0)}`)
            .groupBy('location_id')
            .execute();
          for (const row of unloadRows || []) {
            if (remaining <= 0.0005) break;
            const locationId = Number(row.location_id);
            const unloaded = Math.max(0, Number(row.qty || 0));
            movedToWarehouse += unloaded;
            const take = Math.min(remaining, unloaded, await stockAt(locationId));
            if (take > 0) {
              segments.push({ locationId, qty: take, fromWarehouse: true });
              remaining = Number((remaining - take).toFixed(3));
            }
          }
        }
        if (remaining > 0.0005) {
          throw new AppError(
            `مش هينفع رفض المرتجع ده: البضاعة المؤقتة ${needed} قطعة، الموجود منها في العربية ${inVan} واللي اتنقل للمخزن ${movedToWarehouse}، والناقص ${remaining} قطعة اتباع أو اتصرف خلاص — اعتمد المرتجع عشان حساب العميل يتسوى صح`,
            'RETURN_PROVISIONAL_ALREADY_SOLD',
            409,
          );
        }
        for (const segment of segments) {
          await moveVanStock(trx, {
            productId,
            delta: -segment.qty,
            locationId: segment.locationId,
            tenantId,
            accountId: scope.accountId,
            movementType: 'van_sale_return_provisional_reversal',
            note: segment.fromWarehouse
              ? 'رفض مرتجع ميداني — إخراج البضاعة المؤقتة من المخزن اللي اتنقلت له من العربية'
              : 'رفض مرتجع ميداني — إخراج البضاعة المؤقتة من مخزون العربية',
            referenceType: 'van_field_return',
            referenceId: returnId,
            skipGlobalUpdate: false,
            unitCost: 0,
          });
          await deductVanPharmacyBatchesVan(trx, productId, segment.qty, scope, segment.locationId);
          await deductVanSaleInventoryBatches(trx, productId, segment.qty, scope, segment.locationId);
        }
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
