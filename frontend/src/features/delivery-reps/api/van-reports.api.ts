import { http } from '@/lib/http';

// Van distribution reports V1 — read-only reporting surface over the
// van-sales module. The backend owns every date boundary: the page
// sends a preset NAME (never browser-computed dates) and the server
// resolves it in the tenant timezone / week-start setting. Custom
// ranges send plain YYYY-MM-DD day keys exactly as picked.

export type VanReportPreset =
  | 'today'
  | 'yesterday'
  | 'current_week'
  | 'last_7_days'
  | 'current_month'
  | 'last_30_days'
  | 'custom';

export type VanReportTabKey = 'sales' | 'items' | 'collections' | 'returns' | 'visits' | 'trips';

export interface VanReportNamedRef {
  id: number;
  name: string;
}

export interface VanReportFiltersMeta {
  reps: VanReportNamedRef[];
  warehouses: VanReportNamedRef[];
  showWarehouseFilter: boolean;
  vehicles: VanReportNamedRef[];
  branches: VanReportNamedRef[];
  routes: string[];
  timezone: string;
  weekStartDay: string;
  canManageReturns: boolean;
}

export interface VanReportQuery {
  preset: VanReportPreset;
  fromDate?: string;
  toDate?: string;
  repId?: number;
  warehouseId?: number;
  vehicleId?: number;
  branchId?: number;
}

export interface VanReportRange {
  preset: string;
  fromDate: string;
  toDate: string;
  timezone: string;
  weekStartDay: string;
}

export interface VanReportExceptions {
  unsettledTrips: { total: number; submitted: number; runningToday: number; overdue: number };
  pendingReturns: { count: number; amount: number };
  outstandingShortage: { repCount: number; amount: number; pushedToPayrollCount: number };
  inactiveRepsToday: { count: number; repNames: string[] } | null;
}

export interface VanReportVisitsSummary {
  sale: number;
  collectionOnly: number;
  negative: number;
  total: number;
  saleRate: number;
  productiveRate: number;
}

export interface VanReportCards {
  netSales: {
    netSalesInclTax: number;
    grossSales: number;
    approvedReturns: number;
    invoiceCount: number;
    netBeforeTax: number;
    taxAmount: number;
    unverifiedSplitAmount: number;
    posOnTripCount: number;
  };
  paymentMix: {
    cashSales: number;
    creditSales: number;
    electronicSales: number;
    unverifiedSplitAmount: number;
  };
  receipts: {
    total: number;
    cashInHand: number;
    electronic: number;
    cashSales: number;
    electronicSales: number;
    creditCollectionsCash: number;
    creditCollectionsElectronic: number;
  };
  cashToHandOver: {
    expectedCashToHandOver: number;
    expenseReimbursementDue: number;
    expenses: number;
    shortage: number;
    overage: number;
  };
  visits: VanReportVisitsSummary;
}

export interface VanReportRepRow {
  repId: number;
  repName: string;
  tripCount: number;
  hasOpenTrip: boolean;
  netSalesInclTax: number;
  grossSales: number;
  netBeforeTax: number;
  taxAmount: number;
  cashSales: number;
  creditSales: number;
  electronicSales: number;
  unverifiedSplitAmount: number;
  invoiceCount: number;
  approvedReturns: number;
  returnsPct: number;
  pendingReturnsCount: number;
  creditCollections: number;
  creditCollectionsCash: number;
  creditCollectionsElectronic: number;
  netCreditMovement: number;
  swapPriceDiff: number;
  expenses: number;
  expectedCashToHandOver: number;
  expenseReimbursementDue: number;
  shortage: number;
  overage: number;
  hasSettledTrip: boolean;
  visits: VanReportVisitsSummary;
}

export interface VanReportOverview {
  range: VanReportRange;
  exceptions: VanReportExceptions;
  cards: VanReportCards;
  reps: VanReportRepRow[];
  totals: VanReportRepRow;
  unlinkedCount: number;
}

export interface VanReportSaleRow {
  id: number;
  invoiceNumber: string;
  createdAt: string;
  customerName: string;
  repName: string;
  paymentType: string;
  total: number;
  cashLeg: number;
  creditLeg: number;
  electronicLeg: number;
  unverifiedSplit: boolean;
  route: string | null;
  tripId: number | null;
}

export interface VanReportItemRow {
  productId: number;
  productName: string;
  unitName: string;
  repName: string;
  vehicleName: string;
  openingQty: number;
  loadedQty: number;
  soldQty: number;
  returnedQty: number;
  remainingQty: number;
}

export interface VanReportCollectionRow {
  id: number;
  createdAt: string;
  customerName: string;
  repName: string;
  paymentChannel: string;
  amount: number;
  tripId: number | null;
}

export interface VanReportReturnRow {
  id: number;
  createdAt: string;
  approvedAt: string | null;
  customerName: string;
  repName: string;
  status: string;
  refundMethod: string | null;
  reason: string | null;
  totalAmount: number;
  source?: 'field' | 'invoice';
  tripId: number | null;
}

export interface VanReportVisitRow {
  repId: number;
  repName: string;
  customerId: number;
  customerName: string;
  day: string;
  result: string;
  reason: string | null;
  route: string | null;
  saleId: number | null;
  paymentId: number | null;
}

export interface VanReportTripRow {
  id: number;
  repName: string;
  businessDay: string;
  status: string;
  settlementStatus: string | null;
  cashCollected: number;
  expenses: number;
  expectedCashToHandOver: number;
  expenseReimbursementDue: number;
  shortage: number;
  overage: number;
  vehicleName: string | null;
  warehouseName: string | null;
}

export interface VanReportCustodyRow {
  locationId: number;
  vehicleName: string;
  openingQty: number;
  loadedQty: number;
  soldQty: number;
  returnedQty: number;
  swapOutQty: number;
  unloadedQty: number;
  adjustmentQty: number;
  expectedQty: number;
  actualQty: number;
  varianceQty: number;
  damagedToQuarantineQty: number;
}

export type VanReportTabRow =
  | VanReportSaleRow
  | VanReportItemRow
  | VanReportCollectionRow
  | VanReportReturnRow
  | VanReportVisitRow
  | VanReportTripRow;

export interface VanReportTabQuery extends VanReportQuery {
  page: number;
  pageSize: number;
  route?: string;
  search?: string;
  paymentType?: string;
  paymentChannel?: string;
  status?: string;
  refundMethod?: string;
  result?: string;
  reason?: string;
}

export interface VanReportTabResult<Row> {
  rows: Row[];
  total: number;
  page: number;
  pageSize: number;
  unlinkedCount: number;
  custody?: VanReportCustodyRow[];
}

export interface VanReportExport {
  summary: VanReportRepRow[];
  totals?: VanReportRepRow;
  tabRows: Array<Record<string, string | number | boolean | null>>;
  custody?: VanReportCustodyRow[];
  tabName: string;
  range: VanReportRange;
  truncated?: boolean;
}

// Raw wire shapes: the tab endpoint nests paging under `pagination`
// and the export endpoint returns the full overview as `summary`
// with the tab rows under `tab.rows`. The client normalizes both
// (and the flat contract shape) into the types above so components
// never branch on wire details.
interface VanReportTabWire<Row> {
  rows?: Row[];
  total?: number;
  page?: number;
  pageSize?: number;
  unlinkedCount?: number;
  pagination?: { page: number; pageSize: number; totalItems: number; totalPages: number };
  custody?: VanReportCustodyRow[];
}

interface VanReportExportWire {
  summary?: VanReportOverview | VanReportRepRow[];
  tabRows?: Array<Record<string, string | number | boolean | null>>;
  tab?: { name: string; rows: Array<Record<string, string | number | boolean | null>>; custody?: VanReportCustodyRow[] };
  tabName?: string;
  range: VanReportRange;
  truncated?: boolean;
}

function buildParams(query: VanReportQuery): URLSearchParams {
  const params = new URLSearchParams();
  params.set('preset', query.preset);
  if (query.preset === 'custom') {
    if (query.fromDate) params.set('fromDate', query.fromDate);
    if (query.toDate) params.set('toDate', query.toDate);
  }
  if (query.repId) params.set('repId', String(query.repId));
  if (query.warehouseId) params.set('warehouseId', String(query.warehouseId));
  if (query.vehicleId) params.set('vehicleId', String(query.vehicleId));
  if (query.branchId) params.set('branchId', String(query.branchId));
  return params;
}

export const vanReportsApi = {
  filters: (): Promise<VanReportFiltersMeta> =>
    http<VanReportFiltersMeta>('/api/van-sales/reports/filters'),

  overview: (query: VanReportQuery): Promise<VanReportOverview> =>
    http<VanReportOverview>(`/api/van-sales/reports/overview?${buildParams(query).toString()}`),

  tab: async <Row>(tab: VanReportTabKey, query: VanReportTabQuery): Promise<VanReportTabResult<Row>> => {
    const params = buildParams(query);
    params.set('page', String(query.page));
    params.set('pageSize', String(query.pageSize));
    if (query.route) params.set('route', query.route);
    if (query.search) params.set('search', query.search);
    if (query.paymentType) params.set('paymentType', query.paymentType);
    if (query.paymentChannel) params.set('paymentChannel', query.paymentChannel);
    if (query.status) params.set('status', query.status);
    if (query.refundMethod) params.set('refundMethod', query.refundMethod);
    if (query.result) params.set('result', query.result);
    if (query.reason) params.set('reason', query.reason);
    const wire = await http<VanReportTabWire<Row>>(`/api/van-sales/reports/tab/${tab}?${params.toString()}`);
    return {
      rows: wire.rows || [],
      total: wire.pagination?.totalItems ?? wire.total ?? (wire.rows || []).length,
      page: wire.pagination?.page ?? wire.page ?? query.page,
      pageSize: wire.pagination?.pageSize ?? wire.pageSize ?? query.pageSize,
      unlinkedCount: wire.unlinkedCount ?? 0,
      custody: wire.custody,
    };
  },

  exportData: async (
    query: VanReportQuery & Partial<VanReportTabQuery>,
    tab: VanReportTabKey,
  ): Promise<VanReportExport> => {
    const params = buildParams(query);
    params.set('tab', tab);
    // Tab filters travel to the export summary + tab sheet alike.
    if (query.route) params.set('route', query.route);
    if (query.search) params.set('search', query.search);
    if (query.paymentType) params.set('paymentType', query.paymentType);
    if (query.paymentChannel) params.set('paymentChannel', query.paymentChannel);
    if (query.status) params.set('status', query.status);
    if (query.refundMethod) params.set('refundMethod', query.refundMethod);
    if (query.result) params.set('result', query.result);
    if (query.reason) params.set('reason', query.reason);
    const wire = await http<VanReportExportWire>(`/api/van-sales/reports/export?${params.toString()}`);
    const summary = Array.isArray(wire.summary) ? wire.summary : wire.summary?.reps || [];
    const totals = Array.isArray(wire.summary) ? undefined : wire.summary?.totals;
    return {
      summary,
      totals,
      tabRows: wire.tab?.rows || wire.tabRows || [],
      custody: wire.tab?.custody,
      tabName: wire.tabName || tab,
      range: wire.range,
      truncated: wire.truncated === true,
    };
  },
};
