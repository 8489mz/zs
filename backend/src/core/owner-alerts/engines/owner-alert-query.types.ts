/**
 * Plain data shapes returned by the read-only Owner Radar query services and consumed by the
 * pure formatter engines. Keeping them in one dependency-free file lets the formatter engines be
 * unit-tested without any database.
 */

export interface TenderBreakdown {
  cash: number;
  card: number;
  wallet: number;
  credit: number;
}

export interface SalesTodayData {
  netSales: number;
  grossSales: number;
  returnsTotal: number;
  invoiceCount: number;
  avgInvoice: number;
  tender: TenderBreakdown;
  /** Net sales of yesterday over the SAME elapsed window, for the like-for-like % change. */
  yesterdayNetSameTime: number;
}

export interface OpenShiftSnapshot {
  shiftId: number;
  cashierName: string;
  openedAt: Date;
  openingCash: number;
  cashSales: number;
  electronicSales: number;
  cashRefunds: number;
  expenses: number;
  expectedDrawer: number;
}

export interface CashShiftData {
  openShifts: OpenShiftSnapshot[];
  lastClosed: { shiftId: number; cashierName: string; closedAt: Date | null } | null;
}

export interface RadarTodayData {
  cancelledCount: number;
  cancelledTotal: number;
  discountOverLimitCount: number;
  discountAlertPct: number;
  returnsCount: number;
  returnsTotal: number;
  editsCount: number;
  belowCostCount: number;
  stockAdjustmentCount: number;
}

export interface LowStockItem {
  name: string;
  stockQty: number;
  minStockQty: number;
}

export interface StockLowData {
  totalCount: number;
  items: LowStockItem[];
}

export interface CreditCustomerRow {
  name: string;
  balance: number;
}

export interface CreditSuppliersData {
  customersTotal: number;
  customersCount: number;
  topCustomers: CreditCustomerRow[];
  suppliersDue7dTotal: number;
  suppliersDue7dCount: number;
  suppliersOverdueTotal: number;
}

export interface OverdueDeferredVanCountItem {
  repName: string;
  ageDays: number;
  tripId: number;
}

export interface OverdueDeferredVanCountsSummary {
  count: number;
  thresholdDays: number;
  reps: OverdueDeferredVanCountItem[];
}

export interface DailyDigestData {
  dateKey: string;
  netSales: number;
  yesterdayNetSales: number;
  tender: TenderBreakdown;
  expensesTotal: number;
  /** Cash tendered − cash refunds − drawer expenses. */
  netCashIn: number;
  /** null when no cost data is available for the day's items. */
  estimatedMarginPct: number | null;
  topItems: Array<{ name: string; qty: number; revenue: number }>;
  shiftsClosedCount: number;
  shiftVarianceTotal: number;
  shiftShortageTotal: number;
  shiftOverageTotal: number;
  /** Aggregated today's stock transfers (0 N+1) + overdue in-transit transfers count. */
  transfersTodayCount?: number;
  transfersTodayTotalQty?: number;
  overdueInTransitCount?: number;
  overdueDeferredVanCounts?: OverdueDeferredVanCountsSummary;
}

export interface MorningBriefData {
  dateKey: string;
  suppliersDueToday: { count: number; total: number };
  suppliersDue48h: { count: number; total: number };
  suppliersOverdue: { count: number; total: number };
  overdueCustomers: { count: number; total: number; top: CreditCustomerRow[] };
  outOfStockYesterday: { totalCount: number; names: string[] };
  overdueDeferredVanCounts?: OverdueDeferredVanCountsSummary;
}

export interface WeeklyPulseData {
  fromDateKey: string;
  toDateKey: string;
  weekTotal: number;
  previousWeekTotal: number;
  bestDay: { dateKey: string; total: number } | null;
  worstDay: { dateKey: string; total: number } | null;
  topCashier: { name: string; total: number } | null;
  discountsTotal: number;
  returnsTotal: number;
}

export interface LateShiftOpenData {
  dateKey: string;
  expectedOpenTime: string;
  graceMinutes: number;
}

export interface ZeroSaleGapData {
  shiftId: number;
  cashierName: string;
  gapMinutes: number;
  thresholdMinutes: number;
  anchorAt: Date;
  anchorIsLastSale: boolean;
}
