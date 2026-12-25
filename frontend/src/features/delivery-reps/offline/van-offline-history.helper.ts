import type { DriverSaleHistoryItem } from '../api/van-sales.api';
import { vanOfflineDb } from './van-sales-offline.db';
import { correctedNowIso } from '../utils/van-clock';

export interface OfflineHistoryFilter {
  selectedCustomerId?: number | '';
  paymentFilter?: string;
  searchQuery?: string;
  discountedOnly?: boolean;
  customers?: Array<{ id: number; name: string; phone?: string; customerCode?: string }>;
}

/**
 * Loads locally queued offline sales from IndexedDB formatted as
 * DriverSaleHistoryItem rows so VanSalesHistoryTab can display & reprint
 * them even when completely offline (INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING).
 */
export async function loadOfflinePendingHistorySales(
  filter: OfflineHistoryFilter,
): Promise<Array<DriverSaleHistoryItem & { isOffline?: boolean }>> {
  try {
    if (typeof vanOfflineDb.getPendingOutbox !== 'function') return [];
    const outbox = await vanOfflineDb.getPendingOutbox();
    const customers = filter.customers || [];
    return outbox
      .filter((item) => item.type === 'sale')
      .map((item, idx) => {
        const p = (item.payload || {}) as Record<string, any>;
        const rawItems = Array.isArray(p.items) ? p.items : [];
        const mappedItems = rawItems.map((it: any) => ({
          productId: Number(it.productId || 0),
          name: String(it.productName || it.name || 'صنف'),
          qty: Number(it.qty || 1),
          unitPrice: Number(it.unitPrice || 0),
          lineTotal: Number(
            it.lineTotal ??
              (it.isBonus ? 0 : Number(it.qty || 1) * Number(it.unitPrice || 0) - Number(it.lineDiscount || 0)),
          ),
          unitName: it.unitName,
          unitMultiplier: Number(it.unitMultiplier || 1),
          isBonus: Boolean(it.isBonus),
        }));
        const subtotal = Number(p.subtotal ?? mappedItems.reduce((s: number, it: any) => s + it.qty * it.unitPrice, 0));
        const discount = Number(p.discount ?? 0);
        const total = Math.max(0, subtotal - discount);
        const method = String(p.paymentMethod || 'cash');
        const paidAmount =
          method === 'cash' ? Number(p.paidAmount ?? total) : method === 'split' ? Number(p.paidAmount || 0) : 0;
        const remainingCredit =
          method === 'credit' ? total : method === 'split' ? Math.max(0, total - paidAmount) : 0;
        const cust = p.customerId ? customers.find((c) => Number(c.id) === Number(p.customerId)) : undefined;
        return {
          id: -(idx + 1),
          docNo: item.docNo,
          total,
          subtotal,
          discount,
          paymentMethod: method,
          paidAmount,
          remainingCredit,
          createdAt: item.createdAt,
          customerId: p.customerId ? Number(p.customerId) : undefined,
          customerName: String(p.customerName || cust?.name || 'عميل نقدي'),
          customerPhone: String(p.customerPhone || cust?.phone || ''),
          customerCode: cust?.customerCode,
          itemsCount: mappedItems.length || 1,
          packagingBreakdown: p.packagingBreakdown || null,
          deliveryProofPhoto: p.deliveryProofPhoto || null,
          items: mappedItems,
          repName: undefined,
          isOffline: true,
        } as DriverSaleHistoryItem & { isOffline?: boolean };
      })
      .filter((row) => {
        if (filter.selectedCustomerId && Number(row.customerId) !== Number(filter.selectedCustomerId)) return false;
        if (filter.paymentFilter && filter.paymentFilter !== 'all' && row.paymentMethod !== filter.paymentFilter) return false;
        if (filter.discountedOnly && Number(row.discount || 0) <= 0) return false;
        if (filter.searchQuery && filter.searchQuery.trim()) {
          const q = filter.searchQuery.trim().toLowerCase();
          if (!row.docNo.toLowerCase().includes(q) && !String(row.customerName || '').toLowerCase().includes(q)) return false;
        }
        return true;
      });
  } catch {
    return [];
  }
}

export async function loadOfflineSnapshotHistorySales(
  pendingLocal: Array<DriverSaleHistoryItem & { isOffline?: boolean }>,
): Promise<DriverSaleHistoryItem[]> {
  const seen = new Set(pendingLocal.map((s) => s.docNo));
  const offlineSnap =
    typeof vanOfflineDb.getOfflineActiveTrip === 'function'
      ? await vanOfflineDb.getOfflineActiveTrip().catch(() => null)
      : null;
  const snapSales = ((offlineSnap?.sales || []) as any[])
    .filter((s) => s?.docNo && !seen.has(String(s.docNo)))
    .map((s) => ({
      id: Number(s.id || 0),
      docNo: String(s.docNo),
      total: Number(s.total || 0),
      subtotal: Number(s.subtotal ?? s.total ?? 0),
      discount: Number(s.discount || 0),
      paymentMethod: String(s.paymentMethod || 'cash'),
      paidAmount: Number(s.paidAmount ?? (s.paymentMethod === 'cash' ? s.total : 0)),
      remainingCredit: Number(s.remainingCredit ?? (s.paymentMethod === 'credit' ? s.total : 0)),
      createdAt: String(s.createdAt || correctedNowIso()),
      customerName: String(s.customerName || 'عميل'),
      itemsCount: Number(s.itemsCount || 1),
      items: Array.isArray(s.items) ? s.items : [],
      isOffline: Boolean(s.isOffline || Number(s.id || 0) < 0),
    })) as DriverSaleHistoryItem[];
  return [...pendingLocal, ...snapSales];
}
