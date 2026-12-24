/*
 * F10 load-availability helpers (INV-VAN-LOAD-AVAILABLE-QTY): pure
 * row-grouping for the one canonical available quantity. This file
 * holds NO stock arithmetic — the available definition lives exactly
 * once in computeLocationAvailability / computeVanLoadAvailableQty
 * (location-stock-ledger.ts). What lives here is only the grouping
 * of raw balance rows and pending-permit rows into the shapes those
 * functions consume, shared by the load form
 * (van-requisitions.service.ts) and the trip-open pre-check
 * (trip-open-load.service.ts) so the two can never drift apart.
 */

import { AppError } from '../../../common/errors/app-error';
import { computeVanLoadAvailableQty, getLocationAvailability } from '../../../common/utils/location-stock-ledger';

/**
 * INV-VAN-LOAD-QTY-AVAILABILITY-GATE: every load line is checked
 * BEFORE the save against the canonical available (on-hand minus
 * reserved): qty <= 0 fails INVALID_LOAD_QTY, qty above available
 * fails INSUFFICIENT_SOURCE_STOCK naming both numbers. The dispatch
 * gate stays the authority under lock; this only stops an impossible
 * permit from being saved. Read-only on the caller's handle.
 */
export async function assertVanLoadItemsWithinAvailable(
  dbHandle: any,
  tenantId: string,
  accountId: string,
  items: { productId: number; qty: number; sourceWarehouseId?: number }[],
  resolveWarehouseId: (item: { productId: number; qty: number; sourceWarehouseId?: number }) => number,
): Promise<void> {
  // Refusals name the product, never a bare #id the rep/admin
  // cannot map back to a card on screen (owner photo 2026-12-24).
  const productIds = [...new Set(items.map((it) => Number(it.productId)).filter((id) => id > 0))];
  const nameById = new Map<number, string>();
  if (productIds.length > 0) {
    const rows = await dbHandle
      .selectFrom('products')
      .select(['id', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('account_id', '=', accountId)
      .where('id', 'in', productIds)
      .execute()
      .catch(() => []);
    for (const row of rows || []) nameById.set(Number(row.id), String(row.name || ''));
  }
  for (const item of items) {
    const pid = Number(item.productId);
    const qty = Number(item.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new AppError(
        `الكمية المطلوبة للصنف "${nameById.get(pid) || `#${pid}`}" يجب أن تكون أكبر من صفر`,
        'INVALID_LOAD_QTY',
        400,
      );
    }
    // Source row only: pool and drift units are not loadable from a
    // warehouse they do not physically sit in.
    const availability = await getLocationAvailability(dbHandle, {
      tenantId,
      accountId,
      productId: pid,
      locationId: resolveWarehouseId(item),
      poolExcluded: true,
    });
    const avail = computeVanLoadAvailableQty(availability);
    if (avail < qty) {
      const driftNote =
        Math.abs(availability.driftQty) > 0.001 ? `، فرق مخزني غير مخصص (drift): ${availability.driftQty}` : '';
      throw new AppError(
        `رصيد المستودع المصدر لا يكفي للصنف "${nameById.get(pid) || `#${pid}`}". المتوفر للتحميل: ${avail}، المطلوب: ${qty}${driftNote}`,
        'INSUFFICIENT_SOURCE_STOCK',
        400,
      );
    }
  }
}

/** A pending load permit that will draw stock from a warehouse. */
export interface VanLoadPendingHold {
  docNo: string;
  repId: number;
  repName: string;
  qty: number;
  sourceWarehouseId: number;
}

export function parseRequisitionItems(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export type ProductBalanceSummary = {
  byWarehouse: Map<number, { qty: number; reservedQty: number }>;
  unassignedQty: number;
  unassignedReserved: number;
  locatedSum: number;
};

/**
 * Groups raw product_location_stock rows per product: per-warehouse
 * on-hand/reserved, the unassigned leg (location and branch both
 * null), and the located sum the signed drift figure needs. The
 * van readers exclude the pool leg from availability; it is grouped
 * only so drift can be surfaced, never counted as loadable.
 */
export function summarizeProductBalances(balances: any[]): Map<number, ProductBalanceSummary> {
  const byProduct = new Map<number, ProductBalanceSummary>();
  for (const b of balances || []) {
    const pid = Number(b.product_id);
    let entry = byProduct.get(pid);
    if (!entry) {
      entry = { byWarehouse: new Map(), unassignedQty: 0, unassignedReserved: 0, locatedSum: 0 };
      byProduct.set(pid, entry);
    }
    const qty = Number(b.qty || 0);
    const reserved = Number(b.reserved_qty || 0);
    entry.locatedSum += qty;
    if (b.location_id == null && b.branch_id == null) {
      entry.unassignedQty += qty;
      entry.unassignedReserved += reserved;
    } else if (b.location_id != null) {
      const whId = Number(b.location_id);
      const prev = entry.byWarehouse.get(whId) || { qty: 0, reservedQty: 0 };
      entry.byWarehouse.set(whId, { qty: prev.qty + qty, reservedQty: prev.reservedQty + reserved });
    }
  }
  return byProduct;
}

/**
 * Groups pending load-permit rows per product. A pending permit
 * reserves NOTHING in the ledger (submit writes no reservation) —
 * the hold is informational only, so the rep/admin sees which permit
 * will draw from this stock when it is dispatched. The available
 * number never nets holds off.
 */
export function groupPendingHoldsByProduct(rows: any[]): Map<number, VanLoadPendingHold[]> {
  const holdsByProduct = new Map<number, VanLoadPendingHold[]>();
  for (const row of rows || []) {
    const requested = parseRequisitionItems(row.requestedItems);
    const useItems = requested.length > 0 ? requested : parseRequisitionItems(row.approvedItems);
    const byProduct = new Map<number, number>();
    for (const it of useItems || []) {
      const pid = Number(it.productId);
      if (!pid || Number(it.qty || 0) <= 0) continue;
      byProduct.set(pid, (byProduct.get(pid) || 0) + Number(it.qty || 0));
    }
    for (const [pid, qty] of byProduct) {
      const list = holdsByProduct.get(pid) || [];
      list.push({
        docNo: String(row.docNo),
        repId: Number(row.repId),
        repName: String(row.repName || ''),
        qty,
        sourceWarehouseId: Number(row.sourceWarehouseId || 0),
      });
      holdsByProduct.set(pid, list);
    }
  }
  return holdsByProduct;
}

/**
 * The qty one pending permit holds for a product at one warehouse
 * (requested items win over approved items; an item counts only when
 * its own source warehouse — or the permit's — is that warehouse).
 */
export function pendingHoldQtyFor(items: any[], productId: number, warehouseId: number): number {
  let qty = 0;
  for (const it of items || []) {
    if (Number(it.productId) !== Number(productId)) continue;
    const itemWh = Number(it.sourceWarehouseId || warehouseId);
    if (itemWh !== Number(warehouseId)) continue;
    qty += Number(it.qty || 0);
  }
  return qty;
}

/**
 * A sales order still holding reserved stock for a product.
 * INV-VAN-LOAD-RESERVED-HOLDS (Money-5): the reservation is written
 * at order creation, before approval, so a pending-approval order
 * holds exactly like an approved one. The order status is what
 * decides the hold — reject leaves the line's reserved quantity
 * stale by design (the lifecycle releases the ledger but never
 * zeroes the line), so a rejected/cancelled/converted/draft order
 * must never appear here however large its line qty still reads.
 * A hold names only part of the reserved total when other reservers
 * exist (sealed warehouse packages, or a reservation with no order
 * row): the reserved total is never recomputed from these holds.
 */
export interface VanLoadReservedHold {
  docNo: string;
  qty: number;
  status: string;
  customerName: string;
  orderSource: string;
  warehouseLocationId: number | null;
}

/**
 * Groups reserved-hold rows per product. One order's lines for the
 * same product collapse into a single hold (qty summed); rows arrive
 * ordered by order id, so the holds list in creation order.
 */
export function groupReservedHoldRows(rows: any[]): Map<number, VanLoadReservedHold[]> {
  const byProduct = new Map<number, Map<string, VanLoadReservedHold>>();
  for (const row of rows || []) {
    const pid = Number(row.productId);
    const qty = Number(row.qty || 0);
    const docNo = String(row.docNo || '');
    if (!pid || qty <= 0 || !docNo) continue;
    let perDoc = byProduct.get(pid);
    if (!perDoc) {
      perDoc = new Map();
      byProduct.set(pid, perDoc);
    }
    const prev = perDoc.get(docNo);
    if (prev) {
      prev.qty += qty;
    } else {
      perDoc.set(docNo, {
        docNo,
        qty,
        status: String(row.status || ''),
        customerName: String(row.customerName || ''),
        orderSource: String(row.orderSource || ''),
        warehouseLocationId: row.warehouseLocationId != null ? Number(row.warehouseLocationId) : null,
      });
    }
  }
  const out = new Map<number, VanLoadReservedHold[]>();
  for (const [pid, perDoc] of byProduct) out.set(pid, Array.from(perDoc.values()));
  return out;
}

/**
 * The orders still holding reserved stock for the given products:
 * lines carrying a reserved quantity whose order was never released
 * (converted / cancelled / rejected / draft orders are excluded —
 * see the interface note). One query for all products, shared by the
 * driver form, the admin review list and the pre-sales catalog so
 * the three screens can never disagree about which documents hold
 * the stock. Display only — no arithmetic or reservation changes.
 */
export async function queryReservedHoldsGrouped(
  anyDb: any,
  tenantId: string,
  productIds: number[],
): Promise<Map<number, VanLoadReservedHold[]>> {
  if (!productIds || productIds.length === 0) return new Map();
  const rows = await anyDb
    .selectFrom('sales_order_items as soi')
    .innerJoin('sales_orders as so', (join: any) =>
      join.onRef('so.id', '=', 'soi.sales_order_id').onRef('so.tenant_id', '=', 'soi.tenant_id'),
    )
    .select([
      'soi.product_id as productId',
      'so.order_number as docNo',
      'soi.reserved_quantity as qty',
      'so.status as status',
      'so.customer_name as customerName',
      'so.order_source as orderSource',
      'so.warehouse_location_id as warehouseLocationId',
    ])
    .where('soi.tenant_id', '=', tenantId)
    .where('so.tenant_id', '=', tenantId)
    .where('soi.product_id', 'in', productIds)
    .where('soi.reserved_quantity', '>', 0)
    .where('so.status', 'not in', ['converted', 'cancelled', 'rejected', 'draft'])
    .orderBy('so.id', 'asc')
    .execute()
    .catch(() => []);
  return groupReservedHoldRows(rows);
}

/**
 * The holds for one product at one warehouse. A hold with no
 * warehouse on its order (reserved against the unassigned leg) is
 * shown at every warehouse, because the unassigned leg feeds every
 * warehouse's available number. No warehouse filter means all holds.
 */
export function reservedHoldsFor(
  grouped: Map<number, VanLoadReservedHold[]>,
  productId: number,
  warehouseId?: number | null,
): VanLoadReservedHold[] {
  const holds = grouped.get(Number(productId)) || [];
  if (warehouseId == null) return holds;
  return holds.filter((h) => h.warehouseLocationId == null || h.warehouseLocationId === Number(warehouseId));
}
