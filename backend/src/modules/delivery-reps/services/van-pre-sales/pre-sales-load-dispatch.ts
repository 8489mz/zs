import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { releaseLocationStock } from '../../../../common/utils/location-stock-ledger';
import { sortItemsByProductId } from '../van-common.util';
import { PRE_SALES_ORDER_SOURCE } from './pre-sales-order-source';

/**
 * Pack 4 dispatch legs for consolidated pre-sales orders, run inside
 * the requisition dispatch transaction (approveAndDispatchRequisition)
 * on its transaction handle:
 *
 * 1. consumeAllocatedPreSalesReservation — consolidation kept the
 *    warehouse reservation, so the canonical load availability
 *    (on-hand minus reserved) excludes exactly the goods this permit
 *    is about to load. Before the load moves stock, the allocated
 *    orders' reservation is consumed (released) in this same
 *    transaction: a failed load rolls the release back with it, and
 *    the line reserved_quantity is zeroed so no later path can
 *    release the same hold again. The permit's approved quantities
 *    must equal the allocated reservation per product — a supervisor
 *    edit that short-loads pre-sold orders is refused by name
 *    instead of silently loading less than was promised (reject the
 *    permit or the order instead, which hands the hold back whole).
 *
 * 2. markAllocatedPreSalesOrdersLoaded — after the load and the
 *    permit flip, allocated_for_load -> loaded for every order on
 *    the permit, conditionally. The door outcome then closes each
 *    order from 'loaded' only.
 *
 * A permit with no allocated pre-sales orders is a no-op in both.
 */

type LoadItem = { productId: number; qty: number; sourceWarehouseId?: number };

async function allocatedOrders(trxAny: any, tenantId: string, requisitionId: number): Promise<any[]> {
  return trxAny
    .selectFrom('sales_orders')
    .select(['id', 'order_number', 'warehouse_location_id'])
    .where('tenant_id', '=', tenantId)
    .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
    .where('load_requisition_id', '=', requisitionId)
    .where('status', '=', 'allocated_for_load')
    .forUpdate()
    .execute();
}

export async function consumeAllocatedPreSalesReservation(
  trx: any,
  params: {
    tenantId: string;
    accountId: string;
    requisitionId: number;
    itemsToLoad: LoadItem[];
    sourceWarehouseId: number;
  },
): Promise<void> {
  const trxAny = trx;
  const orders = await allocatedOrders(trxAny, params.tenantId, params.requisitionId);
  if (!orders.length) return;

  const orderIds = orders.map((o: any) => Number(o.id));
  const items = await trxAny
    .selectFrom('sales_order_items')
    .select(['sales_order_id', 'product_id', 'product_name', 'reserved_quantity'])
    .where('sales_order_id', 'in', orderIds)
    .where('tenant_id', '=', params.tenantId)
    .execute();

  const orderById = new Map(orders.map((o: any) => [Number(o.id), o]));
  // Reserved totals per (warehouse, product) and per product.
  const releasesByLocation = new Map<number, Map<number, number>>();
  const reservedByProduct = new Map<number, { qty: number; name: string }>();
  for (const item of items) {
    const qty = Number(item.reserved_quantity || 0);
    if (qty <= 0) continue;
    const pid = Number(item.product_id);
    const wh = Number(orderById.get(Number(item.sales_order_id))?.warehouse_location_id || params.sourceWarehouseId);
    if (!releasesByLocation.has(wh)) releasesByLocation.set(wh, new Map());
    const perProduct = releasesByLocation.get(wh)!;
    perProduct.set(pid, Number(((perProduct.get(pid) || 0) + qty).toFixed(4)));
    const agg = reservedByProduct.get(pid) || { qty: 0, name: String(item.product_name || `#${pid}`) };
    agg.qty = Number((agg.qty + qty).toFixed(4));
    reservedByProduct.set(pid, agg);
  }

  // The permit must load exactly what the allocated orders reserved:
  // more would load unpromised stock under their names, less would
  // strand a promised order short on the van.
  const loadByProduct = new Map<number, number>();
  for (const item of params.itemsToLoad || []) {
    const pid = Number(item.productId);
    loadByProduct.set(pid, Number(((loadByProduct.get(pid) || 0) + Number(item.qty || 0)).toFixed(4)));
  }
  for (const [pid, reserved] of reservedByProduct) {
    const loadQty = loadByProduct.get(pid) || 0;
    if (Math.abs(loadQty - reserved.qty) > 0.0001) {
      throw new AppError(
        `كمية التحميل للصنف "${reserved.name}" في إذن التحميل (${loadQty}) لا تساوي الكمية المحجوزة لطلبات الحجز المجمعة (${reserved.qty})؛ عدّل الإذن ليطابق الحجز أو ارفض طلب الحجز أولاً`,
        'ALLOCATED_LOAD_QTY_MISMATCH',
        400,
      );
    }
  }

  for (const [locationId, perProduct] of Array.from(releasesByLocation.entries()).sort((a, b) => a[0] - b[0])) {
    await releaseLocationStock(trx, {
      tenantId: params.tenantId,
      accountId: params.accountId,
      locationId: locationId > 0 ? locationId : null,
      items: sortItemsByProductId(Array.from(perProduct.entries()).map(([productId, qty]) => ({ productId, qty }))),
    });
  }

  await trxAny
    .updateTable('sales_order_items')
    .set({ reserved_quantity: 0 })
    .where('sales_order_id', 'in', orderIds)
    .where('tenant_id', '=', params.tenantId)
    .execute();
}

export async function markAllocatedPreSalesOrdersLoaded(
  trx: any,
  params: { tenantId: string; requisitionId: number },
): Promise<number> {
  const trxAny = trx;
  const updated = await trxAny
    .updateTable('sales_orders')
    .set({ status: 'loaded', updated_at: sql`NOW()` })
    .where('tenant_id', '=', params.tenantId)
    .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
    .where('load_requisition_id', '=', params.requisitionId)
    .where('status', '=', 'allocated_for_load')
    .returning('id')
    .execute();
  return updated.length;
}

/**
 * Hand allocated orders back to 'approved' when their permit is
 * rejected/deleted/cancelled before dispatch. The reservation was
 * never released, so the hold survives whole; only the allocation
 * link and assigned rep are cleared. Runs on the caller's handle —
 * pass the transaction when the permit flip is transactional.
 */
export async function unallocatePreSalesOrders(
  dbHandle: any,
  params: { tenantId: string; requisitionId: number },
): Promise<number> {
  const updated = await dbHandle
    .updateTable('sales_orders')
    .set({ status: 'approved', load_requisition_id: null, assigned_rep_id: null, updated_at: sql`NOW()` })
    .where('tenant_id', '=', params.tenantId)
    .where('order_source', '=', PRE_SALES_ORDER_SOURCE)
    .where('load_requisition_id', '=', params.requisitionId)
    .where('status', '=', 'allocated_for_load')
    .returning('id')
    .execute();
  return updated.length;
}
