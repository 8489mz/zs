import { type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { type Kysely, sql } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import {
  isBranchRestricted,
  reportBranchPredicate,
  type ReportBranchScope,
} from '../../../common/utils/report-branch-scope.util';
import { TrendPoint, buildLastNDays, dateKey, getBusinessDayBounds } from './reports-range.helper';
import { buildTenantPredicate } from './reports-query.helper';
import { buildTrendMap, sumMoney, toMoney } from './reports-math.helper';

type ProductRow = {
  id: number | string;
  name?: string | null;
  retail_price?: number | string | null;
  stock_qty?: number | string | null;
  min_stock_qty?: number | string | null;
  cost_price?: number | string | null;
};

type PartnerBalanceRow = {
  id: number | string;
  name?: string | null;
  balance: number | string | null;
};

type TodaySaleItemRow = {
  product_id?: number | string | null;
  product_name?: string | null;
  qty?: number | string | null;
  line_total?: number | string | null;
};

type TodayTopRow = {
  product_id?: number | string | null;
  product_name?: string | null;
  qty_total?: number | string | null;
  sales_total?: number | string | null;
};

type TimedMoneyRow = {
  created_at: Date | string;
  total?: number | string | null;
  // Present when rows are pre-aggregated by day in SQL (PERF optimization)
  invoice_count?: number | string | null;
};

export type DashboardScope = {
  businessTimezone: string;
  trendStart: Date;
  activeOfferDate: string;
  today: {
    key: string;
    start: Date;
    end: Date;
  };
};

export function buildDashboardScope(now: Date, businessTimezone: string): DashboardScope {
  const today = getBusinessDayBounds(now, businessTimezone);
  const trendStart = new Date(today.start);
  trendStart.setUTCDate(trendStart.getUTCDate() - 29);

  return {
    businessTimezone,
    trendStart,
    activeOfferDate: today.key,
    today,
  };
}

export type OpenShiftTodayWindow = {
  start: Date;
  end: Date;
  extended: boolean;
};

/**
 * INV-HOME-PROFITS-OPEN-SHIFT: the home "today" window follows the open
 * cashier shift. A shift opened before today's midnight extends "today"
 * back to the shift's open instant (its created_at — cashier_shifts has
 * no opened_at column), so sales from before midnight still count until
 * the shift closes. No open shift, or a shift opened after midnight,
 * keeps the plain calendar day. The end is always today's end.
 */
export function resolveOpenShiftTodayWindow(
  today: { start: Date; end: Date },
  openShiftOpenedAt: Date | null | undefined,
): OpenShiftTodayWindow {
  if (!openShiftOpenedAt || Number.isNaN(openShiftOpenedAt.getTime())) {
    return { start: today.start, end: today.end, extended: false };
  }
  if (openShiftOpenedAt.getTime() >= today.start.getTime()) {
    return { start: today.start, end: today.end, extended: false };
  }
  return { start: openShiftOpenedAt, end: today.end, extended: true };
}

export type DashboardTodayWindowMeta = {
  extendedByOpenShift: boolean;
  openShiftOpenedAt: string | null;
  openShiftAgeHours: number | null;
  isStaleOpenShift: boolean;
};

const STALE_OPEN_SHIFT_MS = 24 * 60 * 60 * 1000;

/**
 * Surfaces why "today" dashboard figures include prior-day sales when
 * INV-HOME-PROFITS-OPEN-SHIFT extends the window back to an open shift,
 * and flags shifts left open for 24+ hours so owners spot forgotten shifts.
 */
export function buildTodayWindowMeta(
  todayWindow: OpenShiftTodayWindow,
  now: Date = new Date(),
): DashboardTodayWindowMeta {
  if (!todayWindow.extended) {
    return {
      extendedByOpenShift: false,
      openShiftOpenedAt: null,
      openShiftAgeHours: null,
      isStaleOpenShift: false,
    };
  }
  const ageMs = Math.max(0, now.getTime() - todayWindow.start.getTime());
  return {
    extendedByOpenShift: true,
    openShiftOpenedAt: todayWindow.start.toISOString(),
    openShiftAgeHours: Math.floor(ageMs / (60 * 60 * 1000)),
    isStaleOpenShift: ageMs >= STALE_OPEN_SHIFT_MS,
  };
}

export type TodayWindowTotals = {
  salesCount: number;
  salesAmount: number;
  purchasesCount: number;
  purchasesAmount: number;
};

/**
 * INV-HOME-PROFITS-OPEN-SHIFT: the earliest open shift for the tenant,
 * as its open instant (cashier_shifts.created_at — there is no
 * opened_at column). The branch/location filter scopes the shift exactly
 * like the sales, so another branch's open shift does not extend this
 * view. Null when no open shift matches.
 */
export async function fetchEarliestOpenShiftOpenedAt(args: {
  db: Kysely<Database>;
  tenantId: string;
  branchId?: number | string | null;
  locationId?: number | string | null;
  branchScope?: ReportBranchScope & { branchId?: number | string | null };
}): Promise<Date | null> {
  const branchQuery = { ...args.branchScope, branchId: args.branchId };
  const row = await args.db
    .selectFrom('cashier_shifts')
    .select(sql<Date | null>`min(created_at)`.as('opened_at'))
    .where('status', '=', 'open')
    .where(buildTenantPredicate(args.tenantId))
    .$if(args.branchId != null || isBranchRestricted(branchQuery), (qb) =>
      qb.where(reportBranchPredicate(branchQuery, 'branch_id')),
    )
    .$if(args.locationId != null, (qb) => qb.where('location_id', '=', Number(args.locationId)))
    .executeTakeFirst();
  return row?.opened_at ? new Date(row.opened_at) : null;
}

/**
 * INV-HOME-PROFITS-OPEN-SHIFT: the extended "today" figures for a window
 * that reaches back before midnight. The trend rows are pre-aggregated
 * by calendar day, so they cannot carry the window — a prior-day sale's
 * dateKey is yesterday and the snapshot filter would drop it. These two
 * aggregates are the only source of the extended figures; the 30-day
 * trends keep the calendar-day rows, untouched.
 */
export async function fetchTodayWindowTotals(args: {
  db: Kysely<Database>;
  tenantId: string;
  branchId?: number | string | null;
  locationId?: number | string | null;
  start: Date;
  end: Date;
  branchScope?: ReportBranchScope & { branchId?: number | string | null };
}): Promise<TodayWindowTotals> {
  const branchQuery = { ...args.branchScope, branchId: args.branchId };
  const windowQuery = (table: 'sales' | 'purchases') =>
    args.db
      .selectFrom(table)
      .select([sql<number>`coalesce(sum(total), 0)`.as('total'), sql<number>`count(*)`.as('invoice_count')])
      .where('status', '=', 'posted')
      .where('created_at', '>=', args.start)
      .where('created_at', '<=', args.end)
      .where(buildTenantPredicate(args.tenantId))
      .$if(args.branchId != null || isBranchRestricted(branchQuery), (qb) =>
        qb.where(reportBranchPredicate(branchQuery, 'branch_id')),
      )
      .$if(args.locationId != null, (qb) => qb.where('location_id', '=', Number(args.locationId)))
      .executeTakeFirstOrThrow();
  const [salesWindowRow, purchasesWindowRow] = await Promise.all([windowQuery('sales'), windowQuery('purchases')]);
  return {
    salesCount: Number(salesWindowRow.invoice_count || 0),
    salesAmount: Number(salesWindowRow.total || 0),
    purchasesCount: Number(purchasesWindowRow.invoice_count || 0),
    purchasesAmount: Number(purchasesWindowRow.total || 0),
  };
}

export function buildDashboardComputedState(args: {
  recentSalesRows: TimedMoneyRow[];
  recentPurchasesRows: TimedMoneyRow[];
  topTodayRows: TodayTopRow[];
  businessTimezone: string;
  todayKey: string;
  moneyDigits?: MoneyDigits;
  todayWindowTotals?: TodayWindowTotals;
}) {
  const todaySalesRows = args.recentSalesRows.filter(
    (row) => dateKey(row.created_at, args.businessTimezone) === args.todayKey,
  );
  const todayPurchasesRows = args.recentPurchasesRows.filter(
    (row) => dateKey(row.created_at, args.businessTimezone) === args.todayKey,
  );
  const todayOperations = buildTodayOperationsSnapshot(
    todaySalesRows,
    todayPurchasesRows,
    args.topTodayRows,
    args.todayWindowTotals,
    args.moneyDigits,
  );
  const trends = buildSevenDayTrends(
    args.recentSalesRows,
    args.recentPurchasesRows,
    args.businessTimezone,
    args.moneyDigits,
  );

  return {
    todayOperations,
    trends,
  };
}

// PO-2 (PERFORMANCE_CONSTITUTION.md §5): this used to filter/reduce over every active product for
// the tenant in JS. `lowStockCount`, `outOfStockCount`, `inventoryCost` and `inventorySaleValue` are
// now computed in SQL (COUNT/SUM with FILTER) — this function only shapes the already-aggregated
// numbers and the already-limited (top 8) low-stock rows into the response, so it stays O(8) no
// matter how large the catalog is.
export function buildInventorySnapshot(
  args: {
    lowStockRows: ProductRow[];
    lowStockCount: number;
    outOfStockCount: number;
    inventoryCost: number;
    inventorySaleValue: number;
  },
  digits: MoneyDigits = 2,
) {
  const lowStock = args.lowStockRows.map((row) => ({
    id: String(row.id),
    name: row.name || '',
    retailPrice: Number(row.retail_price || 0),
    stockQty: Number(row.stock_qty || 0),
    minStockQty: Number(row.min_stock_qty || 0),
    costPrice: Number(row.cost_price || 0),
    status: Number(row.stock_qty || 0) <= 0 ? 'out' : 'low',
  }));

  return {
    lowStock,
    lowStockCount: args.lowStockCount,
    outOfStockCount: args.outOfStockCount,
    inventoryCost: toMoney(args.inventoryCost, digits),
    inventorySaleValue: toMoney(args.inventorySaleValue, digits),
  };
}

// PO-2: same shape change as buildInventorySnapshot — `customerDebt`/`supplierDebt`/`nearCreditLimit`/
// `aboveCreditLimit`/`highSupplierBalances` are now SQL aggregates (SUM/COUNT FILTER over the ledger
// tables, joined against active customers/suppliers only where the original JS did the same active
// filter), and `topCustomerRows`/`topSupplierRows` are already the top-5-by-balance SQL result — this
// function only shapes them, it does not scan every partner.
export function buildPartnerExposureSnapshot(
  args: {
    customerDebt: number;
    supplierDebt: number;
    nearCreditLimit: number;
    aboveCreditLimit: number;
    highSupplierBalances: number;
    topCustomerRows: PartnerBalanceRow[];
    topSupplierRows: PartnerBalanceRow[];
  },
  digits: MoneyDigits = 2,
) {
  const topCustomers = args.topCustomerRows.map((row) => ({
    key: String(row.id),
    name: row.name || '',
    total: Number(row.balance || 0),
    count: 1,
  }));

  const topSuppliers = args.topSupplierRows.map((row) => ({
    key: String(row.id),
    name: row.name || '',
    total: Number(row.balance || 0),
    count: 1,
  }));

  return {
    customerDebt: toMoney(args.customerDebt, digits),
    supplierDebt: toMoney(args.supplierDebt, digits),
    nearCreditLimit: args.nearCreditLimit,
    aboveCreditLimit: args.aboveCreditLimit,
    highSupplierBalances: args.highSupplierBalances,
    topCustomers,
    topSuppliers,
  };
}

export function mergeTopTodayRows(
  rows: Array<{ productId: string; name: string; qty: number; total: number }>,
): Array<{ productId: string; name: string; qty: number; total: number }> {
  const merged = new Map<string, { productId: string; name: string; qty: number; total: number }>();
  for (const row of rows) {
    const key = `${row.productId}\u0000${row.name}`;
    const existing = merged.get(key);
    if (existing) {
      existing.qty += row.qty;
      existing.total += row.total;
    } else {
      merged.set(key, { ...row });
    }
  }
  return [...merged.values()];
}

export function buildTodayOperationsSnapshot(
  todaySalesRows: Array<{ total?: number | string | null; invoice_count?: number | string | null }>,
  todayPurchasesRows: Array<{ total?: number | string | null; invoice_count?: number | string | null }>,
  topTodayRows: TodayTopRow[],
  // INV-HOME-PROFITS-OPEN-SHIFT: when the open shift extends "today"
  // back before midnight, the per-day pre-aggregated rows cannot carry
  // the window (a prior-day row's dateKey is yesterday), so the caller
  // passes the window aggregates instead. Trends never use these.
  windowTotals?: TodayWindowTotals,
  digits: MoneyDigits = 2,
) {
  // When pre-aggregated by day, invoice_count holds the real invoice count.
  // Fallback to 1 per row for backwards compat with raw row format.
  const todaySalesCount =
    windowTotals?.salesCount ?? todaySalesRows.reduce((sum, r) => sum + Number(r.invoice_count ?? 1), 0);
  const todayPurchasesCount =
    windowTotals?.purchasesCount ?? todayPurchasesRows.reduce((sum, r) => sum + Number(r.invoice_count ?? 1), 0);
  return {
    todaySalesCount,
    todaySalesAmount: windowTotals?.salesAmount ?? sumMoney(todaySalesRows, (row) => row.total, digits),
    todayPurchasesCount,
    todayPurchasesAmount: windowTotals?.purchasesAmount ?? sumMoney(todayPurchasesRows, (row) => row.total, digits),
    // The SQL rows are grouped by product AND branch/location, so the
    // same product sold under two branches/locations arrives as two
    // rows. The merge happens here, AFTER the service ran filterScope
    // on those rows, so a scoped view only ever merges in-scope rows —
    // aggregating in SQL instead would destroy the scope keys the
    // filter needs. The service fetches headroom rows for this merge;
    // the true top 5 is sliced after merging, below.
    topToday: mergeTopTodayRows(
      topTodayRows.map((row) => ({
        productId: String(row.product_id || ''),
        name: String(row.product_name || ''),
        qty: Number(row.qty_total || 0),
        total: Number(row.sales_total || 0),
      })),
    )
      .sort((a, b) => b.total - a.total)
      .slice(0, 5),
  };
}

export function buildSevenDayTrends(
  recentSalesRows: TimedMoneyRow[],
  recentPurchasesRows: TimedMoneyRow[],
  businessTimezone: string,
  moneyDigits: MoneyDigits = 2,
): { sales: TrendPoint[]; purchases: TrendPoint[] } {
  const dayKeys = buildLastNDays(30, businessTimezone, new Date());
  const sales: TrendPoint[] = buildTrendMap(
    recentSalesRows,
    dayKeys,
    (row) => dateKey(row.created_at, businessTimezone),
    (row) => row.total,
    moneyDigits,
  );
  const purchases: TrendPoint[] = buildTrendMap(
    recentPurchasesRows,
    dayKeys,
    (row) => dateKey(row.created_at, businessTimezone),
    (row) => row.total,
    moneyDigits,
  );
  return { sales, purchases };
}

type DashboardSummaryInput = {
  summary: Record<string, unknown>;
  productsCount: number;
  customersCount: number;
  suppliersCount: number;
  inventorySnapshot: {
    lowStockCount: number;
    outOfStockCount: number;
  };
  activeOffers: number;
};

type DashboardStatsInput = {
  productsCount: number;
  customersCount: number;
  suppliersCount: number;
  todayOperations: {
    todaySalesCount: number;
    todaySalesAmount: number;
    todayPurchasesCount: number;
    todayPurchasesAmount: number;
  };
  inventorySnapshot: {
    inventoryCost: number;
    inventorySaleValue: number;
  };
  partnerExposure: {
    customerDebt: number;
    supplierDebt: number;
    nearCreditLimit: number;
    aboveCreditLimit: number;
    highSupplierBalances: number;
  };
  activeOffers: number;
};

type DashboardOverviewPayloadInput = {
  range: { from: string; to: string };
  summary: Record<string, unknown>;
  // INV-DASHBOARD-TODAY-EXPENSES-WINDOW: the same reportSummary shape,
  // scoped to the today window (see reports.service.ts) — the only
  // source for figures rendered under a "today"/"اليوم" label.
  todaySummary: Record<string, unknown>;
  productsCount: number;
  customersCount: number;
  suppliersCount: number;
  inventorySnapshot: ReturnType<typeof buildInventorySnapshot>;
  partnerExposure: ReturnType<typeof buildPartnerExposureSnapshot>;
  todayOperations: ReturnType<typeof buildTodayOperationsSnapshot>;
  trends: { sales: TrendPoint[]; purchases: TrendPoint[] };
  activeOffers: number;
  todayWindow?: DashboardTodayWindowMeta;
};

export function buildDashboardSummary({
  summary,
  productsCount,
  customersCount,
  suppliersCount,
  inventorySnapshot,
  activeOffers,
}: DashboardSummaryInput) {
  return {
    ...summary,
    totalProducts: productsCount,
    totalCustomers: customersCount,
    totalSuppliers: suppliersCount,
    lowStockCount: inventorySnapshot.lowStockCount,
    outOfStockCount: inventorySnapshot.outOfStockCount,
    activeOffers,
  };
}

export function buildDashboardStats({
  productsCount,
  customersCount,
  suppliersCount,
  todayOperations,
  inventorySnapshot,
  partnerExposure,
  activeOffers,
}: DashboardStatsInput) {
  return {
    productsCount,
    customersCount,
    suppliersCount,
    todaySalesCount: todayOperations.todaySalesCount,
    todaySalesAmount: todayOperations.todaySalesAmount,
    todayPurchasesCount: todayOperations.todayPurchasesCount,
    todayPurchasesAmount: todayOperations.todayPurchasesAmount,
    inventoryCost: inventorySnapshot.inventoryCost,
    inventorySaleValue: inventorySnapshot.inventorySaleValue,
    customerDebt: partnerExposure.customerDebt,
    supplierDebt: partnerExposure.supplierDebt,
    nearCreditLimit: partnerExposure.nearCreditLimit,
    aboveCreditLimit: partnerExposure.aboveCreditLimit,
    highSupplierBalances: partnerExposure.highSupplierBalances,
    activeOffers,
  };
}

export function buildBlindedCashierDashboardOverview(range: { from: string; to: string }): Record<string, unknown> {
  // INV-DASHBOARD-CASHIER-BLINDED-SHAPE: the blinded view carries no
  // money at all, but it MUST carry the same nested summary shape the
  // manager overview returns (buildReportSummary in
  // reports-summary.helper.ts) — DashboardPage reads
  // summary.treasury.net and todaySummary.expenses.total directly, so
  // the old flat-only zero summary crashed the cashier home page with
  // "Cannot read properties of undefined (reading 'net')". The flat
  // fields stay for any consumer that already reads them.
  const zeroSummary = {
    totalSales: 0,
    totalPurchases: 0,
    totalExpenses: 0,
    netProfit: 0,
    grossProfit: 0,
    cashIn: 0,
    cashOut: 0,
    salesCount: 0,
    purchasesCount: 0,
    returnsTotal: 0,
    blindedForCashier: true,
    sales: {
      count: 0,
      invoiceCount: 0,
      servicesCount: 0,
      total: 0,
      merchandiseTotal: 0,
      servicesTotal: 0,
      netSales: 0,
    },
    services: { count: 0, total: 0 },
    purchases: { count: 0, total: 0, netPurchases: 0 },
    expenses: {
      count: 0,
      total: 0,
      recordedTotal: 0,
      operatingMaterialsTotal: 0,
    },
    returns: {
      count: 0,
      total: 0,
      salesCount: 0,
      purchasesCount: 0,
      salesTotal: 0,
      discountsTotal: 0,
      purchasesTotal: 0,
    },
    treasury: { cashIn: 0, cashOut: 0, net: 0 },
    commercial: {
      cogs: 0,
      grossProfit: 0,
      grossMarginPercent: 0,
      netOperatingProfit: 0,
      informationalOnlyPurchasesInPeriod: 0,
    },
    tax: { salesTaxTotal: 0, salesReturnTaxTotal: 0, returnsNetOfTax: 0 },
    delivery: {
      count: 0,
      total: 0,
      mode: 'freelance_courier',
      storeProfit: 0,
      freelanceCount: 0,
      freelanceTotal: 0,
      storeFleetCount: 0,
      storeFleetTotal: 0,
      storeFleetCourierShare: 0,
      commissionRate: 0,
    },
  };
  return {
    ...buildDashboardOverviewPayload({
      range,
      summary: zeroSummary,
      todaySummary: zeroSummary,
      productsCount: 0,
      customersCount: 0,
      suppliersCount: 0,
      inventorySnapshot: {
        lowStock: [],
        lowStockCount: 0,
        outOfStockCount: 0,
        inventoryCost: 0,
        inventorySaleValue: 0,
      },
      partnerExposure: {
        customerDebt: 0,
        supplierDebt: 0,
        nearCreditLimit: 0,
        aboveCreditLimit: 0,
        highSupplierBalances: 0,
        topCustomers: [],
        topSuppliers: [],
      },
      todayOperations: {
        todaySalesCount: 0,
        todaySalesAmount: 0,
        todayPurchasesCount: 0,
        todayPurchasesAmount: 0,
        topToday: [],
      },
      trends: { sales: [], purchases: [] },
      activeOffers: 0,
    }),
    paymentBreakdown: { cash: 0, card: 0, online: 0, instapay: 0, credit: 0 },
  };
}

export function buildDashboardOverviewPayload({
  range,
  summary,
  todaySummary,
  productsCount,
  customersCount,
  suppliersCount,
  inventorySnapshot,
  partnerExposure,
  todayOperations,
  trends,
  activeOffers,
  todayWindow,
}: DashboardOverviewPayloadInput): Record<string, unknown> {
  return {
    range,
    todayWindow: todayWindow ?? {
      extendedByOpenShift: false,
      openShiftOpenedAt: null,
      openShiftAgeHours: null,
      isStaleOpenShift: false,
    },
    summary: buildDashboardSummary({
      summary,
      productsCount,
      customersCount,
      suppliersCount,
      inventorySnapshot,
      activeOffers,
    }),
    // INV-DASHBOARD-TODAY-EXPENSES-WINDOW: raw reportSummary shape,
    // today-scoped — deliberately NOT merged with the counts above,
    // so a today-labeled card can never silently read a 30-day total.
    todaySummary,
    stats: buildDashboardStats({
      productsCount,
      customersCount,
      suppliersCount,
      todayOperations,
      inventorySnapshot,
      partnerExposure,
      activeOffers,
    }),
    lowStock: inventorySnapshot.lowStock,
    topToday: todayOperations.topToday,
    topCustomers: partnerExposure.topCustomers,
    topSuppliers: partnerExposure.topSuppliers,
    trends,
  };
}

/**
 * Total partner debt: positive balances only, netted per partner first,
 * over active partners. Same definition as the balances tab
 * (ledger sum, falling back to the stored partner balance).
 */
export async function fetchPositivePartnerDebt(
  db: Kysely<Database>,
  kind: 'customers' | 'suppliers',
  tenantId: string,
): Promise<{ total: number }> {
  const ledger = kind === 'customers' ? 'customer_ledger' : 'supplier_ledger';
  const partnerColumn = kind === 'customers' ? 'customer_id' : 'supplier_id';
  const result = await sql<{ total: number | string }>`
    select coalesce(sum(greatest(coalesce(l.balance_total, p.balance, 0), 0)), 0) as total
    from ${sql.table(kind)} p
    left join (
      select ${sql.ref(partnerColumn)} as partner_id, sum(amount) as balance_total
      from ${sql.table(ledger)} lt where lt.tenant_id = ${tenantId}
      group by ${sql.ref(partnerColumn)}
    ) l on l.partner_id = p.id
    where p.tenant_id = ${tenantId} and p.is_active = true
  `.execute(db);
  return { total: Number(result.rows[0]?.total || 0) };
}
