import type { VanActiveTripResponse, VanStockItem } from '../api/van-sales.api';
import type { OfflineOutboxItem } from './van-offline-outbox';
import { aggregateVanSaleBaseQty } from './van-offline-serializers';

/**
 * Pure helper (INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING):
 * Overlays unsynced pending offline sales & collections for the active trip
 * on top of a freshly fetched server snapshot so a brief network flicker can
 * never resurrect already-sold van stock or erase local customer balance deltas.
 */
export function overlayPendingOutboxOnSnapshot(
  data: VanActiveTripResponse,
  pendingItems: OfflineOutboxItem[],
): {
  snapshot: VanActiveTripResponse;
  inventory: VanStockItem[];
  customers: any[];
} {
  const activeTripId = data.trip?.id != null ? Number(data.trip.id) : null;
  const inventoryMap = new Map<number, VanStockItem>();
  if (Array.isArray(data.inventory)) {
    for (const item of data.inventory) {
      inventoryMap.set(Number(item.productId), { ...item });
    }
  }
  const customerMap = new Map<number, any>();
  if (Array.isArray(data.customers)) {
    for (const cust of data.customers) {
      customerMap.set(Number(cust.id), { ...cust });
    }
  }

  const relevantPending = pendingItems.filter((it) => {
    if (it.type !== 'sale' && it.type !== 'collection') return false;
    if (activeTripId != null && it.payload?.tripId != null) {
      return Number(it.payload.tripId) === activeTripId;
    }
    return true;
  });

  if (relevantPending.length === 0) {
    return {
      snapshot: data,
      inventory: Array.from(inventoryMap.values()),
      customers: Array.from(customerMap.values()),
    };
  }

  let salesDelta = 0;
  let cashDelta = 0;
  let creditDelta = 0;
  const pendingSaleEntries: any[] = [];
  const pendingColEntries: any[] = [];
  const existingSaleDocs = new Set((data.sales || []).map((s: any) => String(s.docNo || '')));

  for (const item of relevantPending) {
    if (item.type === 'sale') {
      const p = item.payload || {};
      if (Array.isArray(p.items)) {
        for (const [productId, baseQty] of aggregateVanSaleBaseQty(p.items)) {
          const existing = inventoryMap.get(productId);
          if (existing) {
            existing.qty = Math.max(0, Number(existing.qty || 0) - baseQty);
          }
        }
      }
      const computedItemsTotal = Array.isArray(p.items)
        ? p.items.reduce(
            (s: number, it: any) =>
              s + (it.isBonus ? 0 : Number(it.qty || 0) * Number(it.unitPrice || 0) - Number(it.lineDiscount || 0)),
            0,
          )
        : 0;
      const saleTotal = Math.max(0, Number(p.subtotal || 0) - Number(p.discount || 0) || computedItemsTotal);
      const method = String(p.paymentMethod || 'cash');
      const cashPaid =
        method === 'cash'
          ? Number(p.paidAmount ?? saleTotal)
          : method === 'split'
            ? Number(p.paidAmount || 0)
            : 0;
      const creditAmt =
        method === 'credit'
          ? saleTotal
          : method === 'split'
            ? Math.max(0, saleTotal - cashPaid)
            : 0;
      salesDelta += saleTotal;
      cashDelta += cashPaid;
      creditDelta += creditAmt;
      if (p.customerId && creditAmt > 0) {
        const cust = customerMap.get(Number(p.customerId));
        if (cust) {
          cust.balance = Number(cust.balance || 0) + creditAmt;
          if (cust.availableCredit != null) {
            cust.availableCredit = Math.max(0, Number(cust.availableCredit) - creditAmt);
          }
          if (cust.totalCompanyBalance != null) {
            cust.totalCompanyBalance = Number(cust.totalCompanyBalance) + creditAmt;
          }
        }
      }
      if (!existingSaleDocs.has(item.docNo)) {
        pendingSaleEntries.push({
          id: -Math.max(1, Date.parse(item.createdAt) || Date.now()),
          docNo: item.docNo,
          total: saleTotal,
          paymentMethod: method,
          createdAt: item.createdAt,
          customerName: p.customerName || 'عميل نقدي سريع',
          isOffline: true,
        });
      }
    } else if (item.type === 'collection') {
      const p = item.payload || {};
      const amt = Number(p.amount || 0);
      const colMethod = String(p.paymentMethod || 'cash');
      if (colMethod === 'cash') cashDelta += amt;
      if (p.customerId && amt > 0) {
        const cust = customerMap.get(Number(p.customerId));
        if (cust) {
          // Advance payment: balance may go negative = customer credit ("له"), never clamp to 0
          // (mirrors van-sales-offline.db.ts INV-VAN-OFFLINE-ADVANCE-CREDIT-VISIBLE).
          cust.balance = Number(cust.balance || 0) - amt;
          if (cust.availableCredit != null) {
            cust.availableCredit = Number(cust.availableCredit) + amt;
          }
          if (cust.totalCompanyBalance != null) {
            cust.totalCompanyBalance = Number(cust.totalCompanyBalance) - amt;
          }
        }
      }
      pendingColEntries.push({
        id: -Math.max(1, Date.parse(item.createdAt) || Date.now()),
        amount: amt,
        createdAt: item.createdAt,
        customerName: customerMap.get(Number(p.customerId))?.name || 'عميل',
        note: p.notes || p.note,
      });
    }
  }

  const inventory = Array.from(inventoryMap.values());
  const customers = Array.from(customerMap.values());
  const mergedSales = [...pendingSaleEntries, ...(data.sales || [])];
  const mergedCols = [...pendingColEntries, ...(data.collections || [])];
  const snapshot: VanActiveTripResponse = {
    ...data,
    ...(data.trip
      ? {
          trip: {
            ...data.trip,
            salesAmount: Number(data.trip.salesAmount || 0) + salesDelta,
            cashCollected: Number(data.trip.cashCollected || 0) + cashDelta,
            creditSales: Number(data.trip.creditSales || 0) + creditDelta,
          },
        }
      : {}),
    inventory,
    customers,
    sales: mergedSales,
    recentSales: mergedSales,
    collections: mergedCols,
  };
  return { snapshot, inventory, customers };
}
