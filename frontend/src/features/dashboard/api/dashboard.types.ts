import type { Product, ReportSummary } from '@/types/domain';

export type DashboardSummarySnapshot = ReportSummary & {
  totalProducts: number;
  totalCustomers: number;
  totalSuppliers: number;
  lowStockCount: number;
  outOfStockCount: number;
  activeOffers: number;
};

export type DashboardTrendPoint = {
  key: string;
  value: number;
};

export type DashboardTopItem = {
  productId: string;
  name: string;
  qty: number;
  total: number;
};

export type DashboardPartnerItem = {
  key: string;
  name: string;
  total: number;
  count: number;
};

export type ManagerActionInsight = {
  id: string;
  domain:
    | 'products'
    | 'sales'
    | 'customers'
    | 'inventory'
    | 'purchases'
    | 'accounts'
    | 'pharmacy_expiry'
    | 'installments'
    | 'online_orders'
    | 'van_suspicion'
    | 'manager_actions';
  severity: 'info' | 'warning' | 'danger';
  title: string;
  message: string;
  actionLabel: string;
  actionHref: string;
  metrics?: Record<string, unknown>;
};

export type ManagerActionsPayload = {
  insights: ManagerActionInsight[];
};

export type DashboardMoneyInsight = {
  total: number;
  count: number;
  averageInvoice: number;
  previousTotal?: number;
  comparisonPercent?: number | null;
};

export type DashboardProfitSummary = {
  netSales: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
};

export type DashboardProfitItem = {
  productId?: string;
  categoryId?: string;
  name: string;
  categoryName?: string;
  qty?: number;
  revenue: number;
  cost: number;
  grossProfit: number;
  marginPercent: number;
};

export type DashboardStagnantItem = {
  productId: string;
  name: string;
  categoryName?: string;
  stockQty: number;
  costPrice: number;
  inventoryValue: number;
  daysWithoutSales: number | null;
};

export type DashboardBuyingItem = {
  productId: string;
  name: string;
  categoryName?: string;
  stockQty: number;
  minStockQty: number;
  soldQty30: number;
  daysToRunOut: number | null;
  grossProfit: number;
  marginPercent: number;
};

export type DashboardCollectionItem = {
  customerId: string;
  name: string;
  balance: number;
  creditLimit: number;
  creditUsagePercent: number | null;
};

export type DashboardManagerOverviewPayload = {
  salesLast30: DashboardMoneyInsight;
  profitSummary: DashboardProfitSummary;
  profitSources: {
    topProducts: DashboardProfitItem[];
    topCategories: DashboardProfitItem[];
    weakMarginHighSales: DashboardProfitItem[];
  };
  stagnant: {
    thresholdDays?: number;
    days30: number;
    days60: number;
    days90: number;
    daysConfigured?: number;
    inventoryValue: number;
    items: DashboardStagnantItem[];
    itemsTotal: number;
  };
  buying: {
    outOfStock: DashboardBuyingItem[];
    outOfStockTotal: number;
    lowStock: DashboardBuyingItem[];
    lowStockTotal: number;
    priority: DashboardBuyingItem[];
    priorityTotal: number;
  };
  collection: {
    topDebts: DashboardCollectionItem[];
    topDebtsTotal: number;
    aboveCreditLimit: DashboardCollectionItem[];
    aboveCreditLimitTotal: number;
    nearCreditLimit: DashboardCollectionItem[];
    nearCreditLimitTotal: number;
  };
};

export type DashboardTodayWindowMeta = {
  extendedByOpenShift: boolean;
  openShiftOpenedAt: string | null;
  openShiftAgeHours: number | null;
  isStaleOpenShift: boolean;
};

export type DashboardOverviewPayload = {
  range: { from: string; to: string; branchId?: string; locationId?: string };
  todayWindow?: DashboardTodayWindowMeta;
  summary: DashboardSummarySnapshot;
  /**
   * INV-DASHBOARD-TODAY-EXPENSES-WINDOW: the same reportSummary shape as
   * `summary`, but scoped to the today window (tenant-timezone day, open
   * shift included) instead of the requested 30-day range. The ONLY source
   * for money rendered under a "today"/"اليوم" label — `summary` stays the
   * 30-day range figure for every other card. Absent on stale cached
   * payloads; readers fall back to `summary` then.
   */
  todaySummary?: ReportSummary;
  /** Actual posting-time tender totals and remaining credit, for the selected period. */
  paymentBreakdown?: { cash: number; card: number; online: number; instapay: number; credit: number };
  stats: {
    productsCount: number;
    customersCount: number;
    suppliersCount: number;
    todaySalesCount: number;
    todaySalesAmount: number;
    todayPurchasesCount: number;
    todayPurchasesAmount: number;
    inventoryCost: number;
    inventorySaleValue: number;
    customerDebt: number;
    supplierDebt: number;
    nearCreditLimit: number;
    aboveCreditLimit: number;
    highSupplierBalances: number;
    activeOffers: number;
  };
  lowStock: Product[];
  topToday: DashboardTopItem[];
  topCustomers: DashboardPartnerItem[];
  topSuppliers: DashboardPartnerItem[];
  trends: {
    sales: DashboardTrendPoint[];
    purchases: DashboardTrendPoint[];
  };
};
