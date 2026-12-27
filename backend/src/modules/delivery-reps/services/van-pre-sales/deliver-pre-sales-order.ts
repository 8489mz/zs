import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { SalesService } from '../../../sales/sales.service';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../../../accounting/accounting-door';
import { resolveRepLinkedUserId, sortItemsByProductId } from '../van-common.util';
import type { DeliverPreSalesOrderPayload, DeliverPreSalesOrderResult } from './van-pre-sales-types';
import { PRE_SALES_ORDER_SOURCE } from './pre-sales-order-source';
import { exactBaseQty } from '../../../../common/utils/unit-base-qty.util';

const DOOR_PAYMENT_METHODS = ['cash', 'card', 'instapay', 'wallet', 'credit'] as const;

/**
 * Pack 4 door delivery of a loaded pre-sales order.
 *
 * The assigned rep records the actual door outcome per line
 * (delivered / rejected quantities in the line's sold unit, summing
 * to the ordered quantity) and the actual tender. Delivered lines
 * post ONE sale from the van's stock at the frozen order prices
 * (net lines, zero discount, system cash discount suppressed — the
 * same terms as conversion), attributed to the assigned rep's open
 * trip so cash custody and settlement see it. Rejected quantities
 * simply stay in van_stock: the warehouse reservation was consumed
 * at dispatch, so there is nothing to release and no warehouse leg
 * is ever touched here — a partial/door-rejected remainder returns
 * with the van and settles like any other van stock.
 *
 * Status: all delivered -> delivered; some -> partially_delivered;
 * none -> door_rejected (no sale). The claim loaded -> delivering
 * is conditional, so two door submissions can never post two sales;
 * a failed sale reverts the claim to loaded.
 */
export class DeliverPreSalesOrderSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly salesService?: SalesService,
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  async deliverPreSalesOrder(
    repId: number,
    tenantId: string,
    accountId: string,
    orderId: number,
    payload: DeliverPreSalesOrderPayload,
  ): Promise<DeliverPreSalesOrderResult> {
    if (!this.salesService) {
      throw new AppError('خدمة الفواتير غير متاحة حالياً', 'SALES_SERVICE_UNAVAILABLE', 500);
    }
    const paymentMethod = String(payload?.paymentMethod || '').trim();
    if (!(DOOR_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)) {
      throw new AppError(
        `طريقة دفع غير صالحة عند التسليم: ${paymentMethod || '(فارغة)'} — المسموح: نقدي/بطاقة/انستاباي/محفظة/آجل`,
        'INVALID_PAYMENT_METHOD',
        400,
      );
    }

    const order = await this.anyDb
      .selectFrom('sales_orders')
      .selectAll()
      .where('id', '=', orderId)
      .where('tenant_id', '=', tenantId)
      .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
      .executeTakeFirst();
    if (!order) {
      throw new AppError('طلب الحجز غير موجود', 'ORDER_NOT_FOUND', 404);
    }
    const assignedRepId = Number(order.assigned_rep_id || order.rep_id || 0);
    if (assignedRepId !== Number(repId)) {
      throw new AppError('هذا الطلب محمل على سيارة مندوب آخر، لا يمكنك تسليمه', 'FORBIDDEN', 403);
    }
    if (order.status !== 'loaded') {
      throw new AppError(
        `لا يمكن تسليم طلب بحالة "${order.status}" — التسليم للطلبات المحملة على السيارة فقط`,
        'INVALID_ORDER_STATUS',
        400,
      );
    }

    const items = await this.anyDb
      .selectFrom('sales_order_items')
      .selectAll()
      .where('sales_order_id', '=', orderId)
      .where('tenant_id', '=', tenantId)
      .orderBy('id', 'asc')
      .execute();
    if (!items.length) {
      throw new AppError('لا يمكن تسليم طلب حجز فارغ', 'EMPTY_ORDER_ITEMS', 400);
    }

    // Resolve the door outcome per line.
    type Outcome = { item: any; deliveredQty: number; rejectedQty: number };
    const outcomes: Outcome[] = [];
    if (!payload.items || payload.items.length === 0) {
      for (const item of items) {
        outcomes.push({ item, deliveredQty: Number(item.quantity), rejectedQty: 0 });
      }
    } else {
      const byItemId = new Map<number, any>();
      const byProduct = new Map<number, any[]>();
      for (const item of items) {
        byItemId.set(Number(item.id), item);
        const pid = Number(item.product_id);
        byProduct.set(pid, [...(byProduct.get(pid) || []), item]);
      }
      const seen = new Set<number>();
      for (const line of payload.items) {
        let item: any;
        if (line.salesOrderItemId) {
          item = byItemId.get(Number(line.salesOrderItemId));
          if (!item) {
            throw new AppError(
              `سطر الطلب رقم #${line.salesOrderItemId} لا ينتمي لهذا الطلب`,
              'ORDER_ITEM_NOT_FOUND',
              400,
            );
          }
        } else if (line.productId) {
          const candidates = byProduct.get(Number(line.productId)) || [];
          if (candidates.length !== 1) {
            throw new AppError(
              candidates.length === 0
                ? `الصنف رقم #${line.productId} لا يوجد في هذا الطلب`
                : `الصنف رقم #${line.productId} مكرر في أكثر من سطر، حدد salesOrderItemId لكل سطر`,
              'ORDER_ITEM_AMBIGUOUS',
              400,
            );
          }
          item = candidates[0];
        } else {
          throw new AppError('كل سطر تسليم يجب أن يحدد salesOrderItemId أو productId', 'ORDER_ITEM_REQUIRED', 400);
        }
        if (seen.has(Number(item.id))) {
          throw new AppError(`سطر الطلب "${item.product_name}" مكرر في بيانات التسليم`, 'ORDER_ITEM_DUPLICATED', 400);
        }
        seen.add(Number(item.id));
        const orderedQty = Number(item.quantity);
        const deliveredQty = Number(line.deliveredQty);
        const rejectedQty =
          line.rejectedQty === undefined || line.rejectedQty === null
            ? Number((orderedQty - deliveredQty).toFixed(4))
            : Number(line.rejectedQty);
        if (
          !Number.isFinite(deliveredQty) ||
          !Number.isFinite(rejectedQty) ||
          deliveredQty < 0 ||
          rejectedQty < 0 ||
          Math.abs(deliveredQty + rejectedQty - orderedQty) > 0.0001
        ) {
          throw new AppError(
            `كميات تسليم الصنف "${item.product_name}" غير صحيحة: المطلوب ${orderedQty}، المسلم ${line.deliveredQty}، المرفوض ${line.rejectedQty ?? orderedQty - deliveredQty} — يجب أن يساوي المسلم + المرفوض الكمية المطلوبة`,
            'INVALID_DELIVERY_QTY',
            400,
          );
        }
        outcomes.push({ item, deliveredQty, rejectedQty });
      }
      if (seen.size !== items.length) {
        const missing = items.filter((it: any) => !seen.has(Number(it.id)));
        throw new AppError(
          `بيانات التسليم ناقصة: لم تُحدد نتيجة الأسطر ${missing.map((it: any) => `"${it.product_name}"`).join('، ')}`,
          'DELIVERY_ITEMS_INCOMPLETE',
          400,
        );
      }
    }

    const deliveredOutcomes = outcomes.filter((o) => o.deliveredQty > 0);
    const anyRejected = outcomes.some((o) => o.rejectedQty > 0);
    const finalStatus: DeliverPreSalesOrderResult['status'] =
      deliveredOutcomes.length === 0 ? 'door_rejected' : anyRejected ? 'partially_delivered' : 'delivered';

    // The assigned rep's open trip + van location: the sale leaves
    // the van, and its cash/credit lands on this trip.
    const rep = await this.anyDb
      .selectFrom('delivery_representatives')
      .select(['id', 'van_location_id', 'is_active'])
      .where('id', '=', repId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!rep) throw new AppError('مندوب التوزيع غير موجود', 'REP_NOT_FOUND', 404);
    let tripQuery = this.anyDb
      .selectFrom('van_sales_trips')
      .select(['id', 'van_location_id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('status', '=', 'open');
    if (payload.tripId) tripQuery = tripQuery.where('id', '=', Number(payload.tripId));
    const trip = await tripQuery.orderBy('id', 'desc').executeTakeFirst();
    if (!trip) {
      throw new AppError('لا توجد رحلة توزيع مفتوحة لهذا المندوب لتسليم الطلب منها', 'INVALID_TRIP', 400);
    }
    const vanLocationId = Number(trip.van_location_id || rep.van_location_id || 0);
    if (!vanLocationId) {
      throw new AppError('لا يوجد مخزون سيارة مرتبط بهذا المندوب', 'VAN_LOCATION_MISSING', 400);
    }
    const vanLoc = await this.anyDb
      .selectFrom('stock_locations')
      .select(['id', 'branch_id', 'location_type'])
      .where('id', '=', vanLocationId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    let branchId = vanLoc?.branch_id ? Number(vanLoc.branch_id) : order.branch_id ? Number(order.branch_id) : null;
    if (!branchId) {
      const primaryBranch = await this.anyDb
        .selectFrom('branches')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .orderBy('id', 'asc')
        .executeTakeFirst();
      branchId = primaryBranch ? Number(primaryBranch.id) : 1;
    }

    // Pre-validate van stock per product (base units) so the sale
    // allocation can never dip into the unassigned pool: what was
    // loaded for this order must physically be on the van.
    if (deliveredOutcomes.length > 0) {
      const requiredByProduct = new Map<number, number>();
      for (const o of deliveredOutcomes) {
        const pid = Number(o.item.product_id);
        const baseQty = exactBaseQty(o.deliveredQty, Math.max(0.0001, Number(o.item.unit_multiplier || 1)));
        requiredByProduct.set(pid, Number(((requiredByProduct.get(pid) || 0) + baseQty).toFixed(4)));
      }
      for (const [pid, required] of requiredByProduct) {
        const stock = await this.anyDb
          .selectFrom('product_location_stock')
          .select(['qty', 'reserved_qty'])
          .where('product_id', '=', pid)
          .where('location_id', '=', vanLocationId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const available = Math.max(0, Number(stock?.qty || 0) - Number(stock?.reserved_qty || 0));
        if (available + 0.0001 < required) {
          const name = outcomes.find((o) => Number(o.item.product_id) === pid)?.item.product_name || `#${pid}`;
          throw new AppError(
            `رصيد السيارة للصنف "${name}" لا يكفي للتسليم: المتاح ${available}، المطلوب تسليمه ${required}`,
            'INSUFFICIENT_VAN_STOCK',
            400,
          );
        }
      }
    }

    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const deliveredTotal = roundMoney(
      deliveredOutcomes.reduce((sum, o) => sum + o.deliveredQty * Number(o.item.unit_price || 0), 0),
      moneyDigits,
    );
    const isCredit = paymentMethod === 'credit';
    const paidAmount =
      payload.paidAmount !== undefined && payload.paidAmount !== null
        ? Math.max(0, Number(payload.paidAmount))
        : isCredit
          ? 0
          : deliveredTotal;
    if (!Number.isFinite(paidAmount) || paidAmount > deliveredTotal + 0.0001) {
      throw new AppError(
        `المبلغ المدفوع (${payload.paidAmount}) لا يمكن أن يتجاوز إجمالي المسلم (${deliveredTotal})`,
        'INVALID_PAID_AMOUNT',
        400,
      );
    }
    if (deliveredOutcomes.length > 0 && paidAmount < deliveredTotal - 0.0001 && !order.customer_id) {
      throw new AppError('المبلغ المتبقي آجلاً يتطلب عميلاً مسجلاً على الطلب', 'CUSTOMER_REQUIRED_FOR_CREDIT', 400);
    }

    // Conditional claim loaded -> delivering: only one door
    // submission may post the sale.
    const claimed = await this.anyDb
      .updateTable('sales_orders')
      .set({ status: 'delivering', updated_at: sql`NOW()` })
      .where('id', '=', orderId)
      .where('tenant_id', '=', tenantId)
      .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
      .where('status', '=', 'loaded')
      .returning('id')
      .execute();
    if (claimed.length !== 1) {
      const current = await this.anyDb
        .selectFrom('sales_orders')
        .select(['status'])
        .where('id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      throw new AppError(`لا يمكن تسليم طلب بحالة "${current?.status ?? 'غير معروفة'}"`, 'INVALID_ORDER_STATUS', 400);
    }

    let saleId: number | null = null;
    let docNo: string | null = null;
    try {
      if (deliveredOutcomes.length > 0) {
        // S4: keyed by product AND sale unit (approvedUnitPriceKey).
        const approvedUnitPrices: Record<string, number> = {};
        const approvedLineUnitPrices: Record<string, number> = {};
        const mergedByKey = new Map<string, any>();
        for (const o of sortItemsByProductId(
          deliveredOutcomes.map((x) => ({ ...x, productId: Number(x.item.product_id) })),
        )) {
          const pid = Number(o.item.product_id);
          const unitPrice = Number(o.item.unit_price || 0);
          const unitMultiplier = Math.max(0.0001, Number(o.item.unit_multiplier || 1));
          const key = `${pid}:${unitMultiplier}:${unitPrice}`;
          approvedLineUnitPrices[key] = unitPrice;
          const unitKey = `${pid}:${unitMultiplier}`;
          if (!(unitKey in approvedUnitPrices)) approvedUnitPrices[unitKey] = unitPrice;
          const existing = mergedByKey.get(key);
          if (existing) {
            existing.qty = Number((existing.qty + o.deliveredQty).toFixed(4));
          } else {
            mergedByKey.set(key, {
              productId: pid,
              qty: o.deliveredQty,
              unitPrice,
              price: unitPrice,
              discount: 0,
              unitName: o.item.unit_name || undefined,
              unitMultiplier,
              priceType: 'wholesale' as const,
            });
          }
        }

        const linkedUserId = await resolveRepLinkedUserId(this.anyDb, tenantId, Number(repId));
        const auth: any = {
          // A rep with no linked login is NULL, never 0: sales.created_by
          // is a foreign key to users and refuses 0.
          userId: linkedUserId ?? null,
          sessionId: 'van-sales-system',
          username: 'van-sales-system',
          role: 'admin',
          permissions: ['accounting', 'sales'],
          tenantId,
          accountId,
        };
        const tenderChannel = isCredit ? 'cash' : paymentMethod;
        const saleResult: any = await this.salesService.createSale(
          {
            branchId,
            locationId: vanLocationId,
            customerId: order.customer_id ? Number(order.customer_id) : undefined,
            customerName: order.customer_name || undefined,
            customerPhone: order.customer_phone || undefined,
            deliveryRepId: Number(repId),
            note: [
              `تسليم طلب حجز مسبق #${order.order_number} من السيارة`,
              payload.notes ? String(payload.notes).trim() : '',
            ]
              .filter(Boolean)
              .join(' — '),
            items: Array.from(mergedByKey.values()),
            discount: 0,
            paymentType: isCredit || paidAmount < deliveredTotal - 0.0001 ? 'credit' : 'cash',
            paymentChannel: isCredit && paidAmount <= 0 ? 'credit' : tenderChannel,
            paidAmount,
            source: 'dashboard',
            payments: paidAmount > 0 ? [{ paymentChannel: tenderChannel, amount: paidAmount }] : [],
          } as any,
          auth,
          {
            approvedDiscount: 0,
            approvedUnitPrices,
            approvedLineUnitPrices,
            suppressSystemCashDiscount: true,
            vanTripDeliveryRepId: Number(repId),
          },
        );
        saleId = Number(saleResult?.sale?.id || saleResult?.id || 0) || null;
        docNo = String(saleResult?.sale?.docNo || saleResult?.sale?.doc_no || saleResult?.docNo || '') || null;
      }
    } catch (err) {
      await this.anyDb
        .updateTable('sales_orders')
        .set({ status: 'loaded', updated_at: sql`NOW()` })
        .where('id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'delivering')
        .execute();
      throw err;
    }

    // Close the order, stamp the door outcome per line, and land the
    // money on the trip counters settlement reads — one transaction.
    // The rejected remainder is NOT touched: it stays in van stock.
    await this.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      const updated = await trxAny
        .updateTable('sales_orders')
        .set({
          status: finalStatus,
          sale_id: saleId,
          delivered_at: sql`NOW()`,
          actual_payment_method: paymentMethod,
          assigned_rep_id: Number(repId),
          updated_at: sql`NOW()`,
        })
        .where('id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'delivering')
        .returning('id')
        .execute();
      if (updated.length !== 1) {
        throw new AppError(
          'تعذر تأكيد تسليم طلب الحجز بعد إنشاء الفاتورة؛ يلزم تدخل يدوي',
          'ORDER_DELIVERY_MARK_FAILED',
          500,
        );
      }
      for (const o of outcomes) {
        await trxAny
          .updateTable('sales_order_items')
          .set({
            delivered_quantity: o.deliveredQty,
            rejected_quantity: o.rejectedQty,
            reserved_quantity: 0,
          })
          .where('id', '=', Number(o.item.id))
          .where('tenant_id', '=', tenantId)
          .execute();
      }
      // Trip counters are NOT touched here: the sale writer already
      // applied this sale's contribution to the open trip when it
      // posted (van_trip_id attribution), and edit/cancel reverse
      // exactly that contribution. Updating them again here would
      // double-count the delivery.
    });

    return {
      ok: true,
      orderId,
      orderNumber: String(order.order_number || ''),
      status: finalStatus,
      saleId,
      docNo,
      deliveredTotal,
      paidAmount,
      paymentMethod,
    };
  }
}
