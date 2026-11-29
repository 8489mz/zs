import type { ShiftRow } from '../cash-drawer.types';

export interface ShiftSoldItemRow {
  product_name?: string | null;
  qty?: number | string | null;
  revenue?: number | string | null;
  orders_count?: number | string | null;
}

export interface ShiftSoldItem {
  name: string;
  qty: number;
  revenue: number;
  ordersCount: number;
}

export interface ShiftSoldItemsPayload {
  shift: {
    id: string;
    docNo: string;
    status: string;
    openedAt: string;
    closedAt: string | null;
    openedByName: string;
    closedByName: string;
    branchName: string;
    locationName: string;
  };
  summary: {
    invoiceCount: number;
    salesTotal: number;
    discountsTotal: number;
    returnsTotal: number;
    netSales: number;
    itemsCount: number;
    totalQty: number;
    itemsRevenueTotal: number;
  };
  items: ShiftSoldItem[];
}

export function buildShiftSoldItemsPayload(args: {
  shift: ShiftRow;
  rawItems: ShiftSoldItemRow[];
  invoiceCount: number;
  salesTotal: number;
  discountsTotal: number;
  returnsTotal: number;
  digits?: 2 | 3;
  roundAmount?: (value: unknown) => number;
}): ShiftSoldItemsPayload {
  const { shift, rawItems, digits = 2, roundAmount } = args;
  const factor = 10 ** digits;
  const toMoney =
    roundAmount ??
    ((value: unknown) => {
      const n = Number(value || 0);
      return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * factor) / factor : 0;
    });

  const items: ShiftSoldItem[] = (rawItems || [])
    .map((row) => {
      const name = String(row.product_name || '').trim() || 'صنف غير محدد';
      const qty = Number(Number(row.qty || 0).toFixed(3));
      const revenue = toMoney(row.revenue || 0);
      const ordersCount = Math.max(0, Math.floor(Number(row.orders_count || 0)));
      return { name, qty, revenue, ordersCount };
    })
    .filter((item) => item.qty > 0 || item.revenue > 0)
    .sort((a, b) => b.revenue - a.revenue || b.qty - a.qty || a.name.localeCompare(b.name, 'ar'));

  const totalQty = Number(items.reduce((sum, item) => sum + item.qty, 0).toFixed(3));
  const itemsRevenueTotal = toMoney(items.reduce((sum, item) => sum + item.revenue, 0));
  const salesTotal = toMoney(args.salesTotal);
  const discountsTotal = toMoney(args.discountsTotal);
  const returnsTotal = toMoney(args.returnsTotal);
  const netSales = toMoney(salesTotal - returnsTotal);

  const openedAt =
    shift.created_at instanceof Date
      ? shift.created_at.toISOString()
      : shift.created_at
        ? String(shift.created_at)
        : '';
  const closedAt =
    shift.closed_at instanceof Date ? shift.closed_at.toISOString() : shift.closed_at ? String(shift.closed_at) : null;

  return {
    shift: {
      id: String(shift.id ?? ''),
      docNo: String(shift.doc_no || shift.id || ''),
      status: String(shift.status || 'open'),
      openedAt,
      closedAt,
      openedByName: String(shift.opened_by_name || ''),
      closedByName: String(shift.closed_by_name || ''),
      branchName: String(shift.branch_name || ''),
      locationName: String(shift.location_name || ''),
    },
    summary: {
      invoiceCount: Math.max(0, Math.floor(Number(args.invoiceCount || 0))),
      salesTotal,
      discountsTotal,
      returnsTotal,
      netSales,
      itemsCount: items.length,
      totalQty,
      itemsRevenueTotal,
    },
    items,
  };
}
