import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { generateDailySequenceNumber, sortItemsByProductId } from '../van-common.util';
import type { ConsolidatePreSalesOrdersPayload, ConsolidatePreSalesOrdersResult } from './van-pre-sales-types';
import { PRE_SALES_ORDER_SOURCE } from './pre-sales-order-source';
import { roundBaseQty } from '../../../../common/utils/unit-base-qty.util';

export class ConsolidatePreSalesOrdersSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly resolveDefaultWarehouseLocationId: (
      tenantId: string,
      preferredLocationId?: number,
      productIds?: number[],
      repId?: number,
    ) => Promise<number | null>,
  ) {}

  /**
   * Consolidates approved Pre-Sales orders into morning Van Load
   * Requisition(s) (VL-YYMMDD-XXXX) for a target delivery rep.
   *
   * Pack 4 rules:
   * - The warehouse reservation is KEPT, untouched: consolidation is
   *   allocation, not dispensing. The reservation is consumed inside
   *   the dispatch transaction when the goods physically move to the
   *   van, so stock stays held for these orders until then and a
   *   rejected/deleted permit can hand the orders back to 'approved'
   *   with their hold intact.
   * - Source orders move approved -> allocated_for_load (never
   *   'converted': nothing was sold or loaded yet), each linked to
   *   its requisition (load_requisition_id) and the delivery rep
   *   (assigned_rep_id), via a per-order conditional transition.
   * - Multi-warehouse: one requisition per source warehouse (the
   *   warehouse each order reserved at), because a permit loads from
   *   one source and the reservation lives at that source. A payload
   *   sourceWarehouseId that disagrees with an order's reserved
   *   warehouse is refused by name instead of silently loading the
   *   goods from a warehouse that never held them.
   * - requested_items (and approved_items, same shape) carry the
   *   unified load shape { productId, qty, sourceWarehouseId } the
   *   dispatch path reads, plus display aliases
   *   (productName/requestedQty/approvedQty/sourceOrders).
   */
  public async consolidatePreSalesOrdersToRequisition(
    tenantId: string,
    accountId: string,
    supervisorUserId: number,
    payload: ConsolidatePreSalesOrdersPayload,
  ): Promise<ConsolidatePreSalesOrdersResult> {
    const rawOrderIds = Array.isArray(payload?.orderIds) ? payload.orderIds : [];
    const uniqueOrderIds = Array.from(
      new Set(rawOrderIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)),
    );

    if (uniqueOrderIds.length === 0) {
      throw new AppError('يرجى تحديد طلب حجز واحد على الأقل للتجميع في إذن التحميل', 'NO_ORDERS_SELECTED', 400);
    }

    // F18 (trial problem 30): the admin dialog sends `deliveryRepId`,
    // older callers send `targetRepId` — accept either, target first.
    const targetRepId = Number(payload?.targetRepId || payload?.deliveryRepId || 0);
    if (!targetRepId || targetRepId <= 0) {
      throw new AppError('يرجى تحديد المندوب / السيارة المستهدفة لتحميل البضاعة', 'TARGET_REP_REQUIRED', 400);
    }

    return await this.db.transaction().execute(async (trx) => {
      const trxAny = trx;

      const rep = await trxAny
        .selectFrom('delivery_representatives')
        .select(['id', 'name', 'is_active'])
        .where('id', '=', targetRepId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();

      if (!rep) {
        throw new AppError('مندوب التوزيع المحدد غير موجود', 'REP_NOT_FOUND', 404);
      }
      if (rep.is_active === false) {
        throw new AppError(
          `مندوب التوزيع "${rep.name}" غير نشط، لا يمكن تجميع طلبات الحجز لتحميلها على سيارته`,
          'REP_INACTIVE',
          400,
        );
      }

      const orders = await trxAny
        .selectFrom('sales_orders')
        .select(['id', 'order_number', 'status', 'warehouse_location_id', 'customer_name', 'notes'])
        .where('id', 'in', uniqueOrderIds)
        .where('tenant_id', '=', tenantId)
        .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
        .forUpdate()
        .execute();

      if (orders.length !== uniqueOrderIds.length) {
        throw new AppError('بعض طلبات الحجز المحددة غير موجودة أو لا تنتمي لهذه المنشأة', 'ORDERS_NOT_FOUND', 404);
      }

      const nonApproved = orders.filter((o: any) => o.status !== 'approved');
      if (nonApproved.length > 0) {
        // A converted order is excluded from load-permit aggregation
        // BY DESIGN, and the refusal must say so: conversion is
        // terminal and already dispensed the goods, so loading it
        // again would dispense the same goods twice. An allocated
        // order already sits on a permit; loading it on a second one
        // would double-load it the same way.
        const converted = nonApproved.filter((o: any) => o.status === 'converted');
        const allocated = nonApproved.filter((o: any) =>
          ['allocated_for_load', 'loaded', 'delivered', 'partially_delivered', 'door_rejected'].includes(o.status),
        );
        const others = nonApproved.filter((o: any) => !converted.includes(o) && !allocated.includes(o));
        const parts: string[] = [];
        if (converted.length > 0) {
          const nums = converted.map((o: any) => o.order_number).join('، ');
          parts.push(
            `الطلبات المحولة لن تدخل إذن التحميل لأنها نُفذت وصُرفت بضاعتها بالفعل، وإدراجها يصرف البضاعة مرتين: ${nums}`,
          );
        }
        if (allocated.length > 0) {
          const nums = allocated.map((o: any) => `${o.order_number} (${o.status})`).join('، ');
          parts.push(`طلبات مجمعة أو محملة بالفعل لا تدخل إذن تحميل آخر حتى لا تُحمّل بضاعتها مرتين: ${nums}`);
        }
        if (others.length > 0) {
          const nums = others.map((o: any) => o.order_number).join('، ');
          parts.push(`يجب أن تكون كافة الطلبات المحددة في حالة (معتمد) قبل التجميع. الطلبات غير المعتمدة: ${nums}`);
        }
        throw new AppError(parts.join(' — '), 'ORDERS_NOT_APPROVED', 400);
      }

      const orderItems = await trxAny
        .selectFrom('sales_order_items')
        .select([
          'id',
          'sales_order_id',
          'product_id',
          'product_name',
          'unit_name',
          'quantity',
          'reserved_quantity',
          'unit_multiplier',
        ])
        .where('sales_order_id', 'in', uniqueOrderIds)
        .where('tenant_id', '=', tenantId)
        .execute();

      if (!orderItems || orderItems.length === 0) {
        throw new AppError('طلبات الحجز المحددة لا تحتوي على أصناف لتحميلها', 'EMPTY_ORDER_ITEMS', 400);
      }

      const orderById = new Map<number, any>();
      for (const ord of orders) {
        orderById.set(Number(ord.id), ord);
      }

      // Resolve each order's source warehouse: the warehouse it
      // reserved at. A payload source may only fill an order that
      // reserved against no named warehouse; it may never move the
      // load away from the reservation's warehouse.
      const payloadSourceId = Number(payload.sourceWarehouseId || 0);
      const productIds = Array.from(new Set(orderItems.map((it: any) => Number(it.product_id))));
      let fallbackWarehouseId = payloadSourceId;
      if (!fallbackWarehouseId && orders.some((o: any) => !Number(o.warehouse_location_id || 0))) {
        fallbackWarehouseId =
          (await this.resolveDefaultWarehouseLocationId(tenantId, undefined, productIds, targetRepId)) || 0;
      }
      const sourceByOrderId = new Map<number, number>();
      for (const ord of orders) {
        const reservedWh = Number(ord.warehouse_location_id || 0);
        if (reservedWh > 0 && payloadSourceId > 0 && payloadSourceId !== reservedWh) {
          throw new AppError(
            `طلب الحجز ${ord.order_number} محجوز من المستودع رقم #${reservedWh} ولا يمكن تحميله من المستودع #${payloadSourceId}؛ يرجى التحميل من المستودع المحجوز منه.`,
            'ORDER_SOURCE_WAREHOUSE_MISMATCH',
            400,
          );
        }
        const sourceId = reservedWh || fallbackWarehouseId;
        if (!sourceId) {
          throw new AppError(
            `طلب الحجز ${ord.order_number} لا يرتبط بمستودع مصدر ولا يوجد مستودع تشغيلي لتحميله منه`,
            'ORDER_SOURCE_WAREHOUSE_MISSING',
            400,
          );
        }
        sourceByOrderId.set(Number(ord.id), sourceId);
      }

      // Group the load lines per source warehouse, then per product.
      type ConsolidatedEntry = {
        productId: number;
        productName: string;
        qty: number;
        sourceWarehouseId: number;
        sourceOrders: Set<string>;
      };
      const byWarehouse = new Map<number, Map<number, ConsolidatedEntry>>();
      for (const item of orderItems) {
        const pid = Number(item.product_id);
        const ord = orderById.get(Number(item.sales_order_id));
        const sourceWarehouseId = sourceByOrderId.get(Number(item.sales_order_id))!;
        const reservedQty = Number(item.reserved_quantity || 0);
        const multiplier = Math.max(0.0001, Number(item.unit_multiplier || 1));
        const baseQty = reservedQty > 0 ? reservedQty : roundBaseQty(Number(item.quantity || 0), multiplier);
        if (baseQty <= 0) continue;
        if (!byWarehouse.has(sourceWarehouseId)) byWarehouse.set(sourceWarehouseId, new Map());
        const perProduct = byWarehouse.get(sourceWarehouseId)!;
        const existing = perProduct.get(pid);
        if (existing) {
          existing.qty = Number((existing.qty + baseQty).toFixed(4));
          if (ord?.order_number) existing.sourceOrders.add(String(ord.order_number));
        } else {
          const sourceSet = new Set<string>();
          if (ord?.order_number) sourceSet.add(String(ord.order_number));
          perProduct.set(pid, {
            productId: pid,
            productName: String(item.product_name || `صنف #${pid}`),
            qty: baseQty,
            sourceWarehouseId,
            sourceOrders: sourceSet,
          });
        }
      }
      if (byWarehouse.size === 0) {
        throw new AppError('طلبات الحجز المحددة لا تحتوي على كميات محجوزة لتحميلها', 'EMPTY_ORDER_ITEMS', 400);
      }

      const requisitionIds: number[] = [];
      const docNos: string[] = [];
      let totalDistinctItems = 0;

      // Deterministic warehouse order so numbering is stable.
      for (const sourceWarehouseId of Array.from(byWarehouse.keys()).sort((a, b) => a - b)) {
        const consolidatedItems = sortItemsByProductId(
          Array.from(byWarehouse.get(sourceWarehouseId)!.values()).map((entry) => ({
            productId: entry.productId,
            qty: entry.qty,
            sourceWarehouseId: entry.sourceWarehouseId,
            productName: entry.productName,
            requestedQty: entry.qty,
            approvedQty: entry.qty,
            sourceOrders: Array.from(entry.sourceOrders),
          })),
        );
        totalDistinctItems += consolidatedItems.length;

        const ordersForWarehouse = orders.filter((o: any) => sourceByOrderId.get(Number(o.id)) === sourceWarehouseId);
        const docNo = await generateDailySequenceNumber(
          trxAny,
          this.db,
          'van_load_requisitions',
          'doc_no',
          'VL',
          tenantId,
        );
        const orderNumbersList = ordersForWarehouse.map((o: any) => o.order_number).join('، ');
        const autoNotes = [
          `تجميع آلي لطلبات الحجز المسبق (${ordersForWarehouse.length}): ${orderNumbersList}`,
          payload.notes ? String(payload.notes).trim() : '',
        ]
          .filter(Boolean)
          .join(' — ');

        const insertedReq = await trxAny
          .insertInto('van_load_requisitions')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            doc_no: docNo,
            rep_id: targetRepId,
            source_warehouse_id: sourceWarehouseId,
            status: 'pending',
            requested_items: JSON.stringify(consolidatedItems),
            approved_items: JSON.stringify(consolidatedItems),
            notes: autoNotes,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow();
        const requisitionId = Number(insertedReq.id);
        requisitionIds.push(requisitionId);
        docNos.push(docNo);

        // Per-order conditional transition approved ->
        // allocated_for_load, linked to this requisition and rep.
        // The reservation and the line quantities are NOT touched.
        for (const ord of ordersForWarehouse) {
          const updatedNote = [
            ord.notes ? String(ord.notes).trim() : '',
            `[تم التجميع في إذن تحميل رقم ${docNo} للمندوب ${rep.name}]`,
          ]
            .filter(Boolean)
            .join(' | ');
          const updated = await trxAny
            .updateTable('sales_orders')
            .set({
              status: 'allocated_for_load',
              load_requisition_id: requisitionId,
              assigned_rep_id: targetRepId,
              notes: updatedNote,
              updated_at: sql`NOW()`,
            })
            .where('id', '=', Number(ord.id))
            .where('tenant_id', '=', tenantId)
            .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
            .where('status', '=', 'approved')
            .returning('id')
            .execute();
          if (updated.length !== 1) {
            throw new AppError(
              `طلب الحجز ${ord.order_number} تغيرت حالته أثناء التجميع، لم يتم تجميعه`,
              'ORDER_STATE_CHANGED',
              409,
            );
          }
        }
      }

      return {
        ok: true,
        requisitionId: requisitionIds[0],
        docNo: docNos[0],
        // A23: aliases under the names the admin toast reads
        // (requisitionDocNo/totalDistinctItems); docNo/itemsCount
        // kept for existing callers.
        requisitionDocNo: docNos[0],
        consolidatedOrdersCount: orders.length,
        itemsCount: totalDistinctItems,
        totalDistinctItems,
        targetRepId,
        targetRepName: String(rep.name || ''),
        requisitionIds,
        docNos,
      };
    });
  }
}
