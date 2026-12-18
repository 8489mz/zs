import { Kysely, sql } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { releaseLocationStock } from '../../../../common/utils/location-stock-ledger';
import { sortItemsByProductId } from '../van-common.util';
import type { ApprovePreSalesOrderResult, RejectPreSalesOrderResult } from './van-pre-sales-types';
import { PRE_SALES_ORDER_SOURCE } from './pre-sales-order-source';

/**
 * Pack 4 pre-sales state machine (pre-load legs):
 *   pending_approval -> approved -> allocated_for_load -> loaded
 *     -> delivered / partially_delivered / door_rejected
 * Legacy 'pending_supervisor' reads as pending_approval and legacy
 * 'converted' stays terminal. Approve/reject are atomic conditional
 * transitions: the UPDATE carries the expected status set and the
 * affected-row count decides — a concurrent transition that moved
 * the order first makes the loser affect zero rows and fail with
 * the order's real current status, never overwrite it.
 */
export class PreSalesOrderLifecycleSlice {
  private get anyDb(): any {
    return this.db;
  }

  constructor(private readonly db: Kysely<Database>) {}

  /**
   * Supervisor reviews and approves the pre-sales order for warehouse preparation.
   */
  async approvePreSalesOrder(
    orderId: number,
    supervisorUserId: number,
    tenantId: string,
    accountId: string,
  ): Promise<ApprovePreSalesOrderResult> {
    const order = await this.anyDb
      .selectFrom('sales_orders')
      .select(['id', 'status', 'customer_id', 'payment_terms', 'total_amount'])
      .where('id', '=', orderId)
      .where('tenant_id', '=', tenantId)
      .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
      .executeTakeFirst();

    if (!order) {
      throw new AppError('طلب الحجز غير موجود', 'ORDER_NOT_FOUND', 404);
    }

    if (order.status !== 'pending_approval' && order.status !== 'pending_supervisor') {
      throw new AppError(`لا يمكن اعتماد طلب بحالة "${order.status}"`, 'INVALID_ORDER_STATUS', 400);
    }

    // If payment is credit, check customer credit limit
    if (order.payment_terms === 'credit' && order.customer_id) {
      const cust = await this.anyDb
        .selectFrom('customers')
        .select(['id', 'name', 'credit_limit', 'balance', 'is_credit_blocked'])
        .where('id', '=', order.customer_id)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();

      if (cust?.is_credit_blocked) {
        throw new AppError(`العميل "${cust.name}" محظور من التعاملات الآجلة`, 'CUSTOMER_BLOCKED', 400);
      }

      if (cust?.credit_limit && Number(cust.credit_limit) > 0) {
        const currentBalance = Number(cust.balance || 0);
        const orderTotal = Number(order.total_amount || 0);
        if (currentBalance + orderTotal > Number(cust.credit_limit)) {
          throw new AppError(
            `قيمة الطلب تتجاوز سقف الائتمان المسموح للعميل. الرصيد الحالي: ${currentBalance}، الحد الأقصى: ${cust.credit_limit}`,
            'CREDIT_LIMIT_EXCEEDED',
            400,
          );
        }
      }
    }

    const updated = await this.anyDb
      .updateTable('sales_orders')
      .set({
        status: 'approved',
        supervisor_approved_at: sql`NOW()`,
        supervisor_approved_by: supervisorUserId,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', orderId)
      .where('tenant_id', '=', tenantId)
      .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
      .where('status', 'in', ['pending_approval', 'pending_supervisor'])
      .returning('id')
      .execute();
    if (updated.length !== 1) {
      const current = await this.anyDb
        .selectFrom('sales_orders')
        .select(['status'])
        .where('id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      throw new AppError(`لا يمكن اعتماد طلب بحالة "${current?.status ?? 'غير معروفة'}"`, 'INVALID_ORDER_STATUS', 400);
    }

    return { ok: true, status: 'approved' };
  }

  /**
   * Supervisor rejects a pre-load order and releases its warehouse
   * reservation atomically. Allowed from pending/approved/
   * allocated_for_load — all pre-load states whose stock still sits
   * in the warehouse under reservation. A loaded order is refused
   * here: its goods are on the van and only the door outcome
   * (delivered / partially_delivered / door_rejected) may close it,
   * with any remainder staying in van stock.
   */
  async rejectPreSalesOrder(
    orderId: number,
    supervisorUserId: number,
    tenantId: string,
    accountId: string,
    reason?: string,
  ): Promise<RejectPreSalesOrderResult> {
    const order = await this.anyDb
      .selectFrom('sales_orders')
      .select(['id', 'status', 'warehouse_location_id', 'load_requisition_id'])
      .where('id', '=', orderId)
      .where('tenant_id', '=', tenantId)
      .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
      .executeTakeFirst();

    if (!order) {
      throw new AppError('طلب الحجز غير موجود', 'ORDER_NOT_FOUND', 404);
    }

    const rejectable = ['pending_approval', 'pending_supervisor', 'approved', 'allocated_for_load'];
    if (!rejectable.includes(order.status)) {
      throw new AppError(`لا يمكن رفض طلب بحالة "${order.status}"`, 'INVALID_ORDER_STATUS', 400);
    }

    await this.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      // The conditional transition runs FIRST inside the transaction:
      // only the caller that wins it may release the reservation, so
      // two concurrent rejects can never double-release. A release
      // failure rolls the status flip back with it.
      const updated = await trxAny
        .updateTable('sales_orders')
        .set({
          status: 'rejected',
          supervisor_rejection_reason: reason || 'تم الرفض بواسطة المشرف',
          load_requisition_id: null,
          assigned_rep_id: null,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
        .where('status', 'in', rejectable)
        .returning('id')
        .execute();
      if (updated.length !== 1) {
        const current = await trxAny
          .selectFrom('sales_orders')
          .select(['status'])
          .where('id', '=', orderId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        throw new AppError(`لا يمكن رفض طلب بحالة "${current?.status ?? 'غير معروفة'}"`, 'INVALID_ORDER_STATUS', 400);
      }

      const items = await trxAny
        .selectFrom('sales_order_items')
        .select(['product_id', 'reserved_quantity'])
        .where('sales_order_id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .execute();

      const whLocId = order.warehouse_location_id ? Number(order.warehouse_location_id) : 0;
      const itemsToRelease = sortItemsByProductId(
        items
          .filter((item: any) => Number(item.reserved_quantity || 0) > 0)
          .map((item: any) => ({
            productId: Number(item.product_id),
            qty: Number(item.reserved_quantity),
          })),
      );

      if (itemsToRelease.length > 0) {
        await releaseLocationStock(trx, {
          tenantId,
          accountId,
          locationId: whLocId > 0 ? whLocId : null,
          items: itemsToRelease,
        });
      }

      // The line reservation is consumed by the release above; zero
      // it so no later path can release the same hold twice.
      await trxAny
        .updateTable('sales_order_items')
        .set({ reserved_quantity: 0 })
        .where('sales_order_id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .execute();

      // An allocated order also leaves its load requisition: subtract
      // its reserved quantities from the permit lines so dispatch
      // loads exactly the surviving orders, and reject a permit left
      // empty instead of dispatching nothing.
      const requisitionId = order.load_requisition_id ? Number(order.load_requisition_id) : 0;
      if (requisitionId > 0 && itemsToRelease.length > 0) {
        const req = await trxAny
          .selectFrom('van_load_requisitions')
          .select(['id', 'status', 'requested_items', 'approved_items'])
          .where('id', '=', requisitionId)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (req && req.status === 'pending') {
          const subtract = (raw: unknown): any[] => {
            const lines = Array.isArray(raw) ? raw : typeof raw === 'string' ? JSON.parse(raw || '[]') : [];
            const remaining = new Map<number, number>();
            for (const it of itemsToRelease) {
              remaining.set(it.productId, (remaining.get(it.productId) || 0) + it.qty);
            }
            const out: any[] = [];
            for (const line of lines) {
              const pid = Number(line.productId);
              const cut = remaining.get(pid) || 0;
              const qty = Number(line.qty ?? line.requestedQty ?? 0) - cut;
              if (cut > 0) remaining.set(pid, 0);
              if (qty > 0.0001) {
                out.push({ ...line, qty, requestedQty: qty, approvedQty: qty });
              }
            }
            return out;
          };
          const requested = subtract(req.requested_items);
          const approved = subtract(req.approved_items ?? req.requested_items);
          await trxAny
            .updateTable('van_load_requisitions')
            .set({
              requested_items: JSON.stringify(requested),
              approved_items: JSON.stringify(approved),
              ...(requested.length === 0
                ? { status: 'rejected', rejection_reason: 'أُلغي إذن التحميل لرفض كل طلبات الحجز المجمعة فيه' }
                : {}),
              updated_at: sql`NOW()`,
            })
            .where('id', '=', requisitionId)
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'pending')
            .execute();
        }
      }
    });

    return { ok: true, status: 'rejected' };
  }
}
