import { Inject, Injectable } from '@nestjs/common';
import { type Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { toMoney } from '../helpers/reports-math.helper';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { ReportRangeQueryDto } from '../dto/report-query.dto';
import { buildPagination } from '../helpers/reports-range.helper';
import { buildCustomerRfmPayload } from '../helpers/reports-summary.helper';
import { buildReportListState } from '../helpers/reports-query.helper';
import { getTenantTimezone, todayTenantDate } from '../../../common/utils/tenant-timezone.util';
import {
  isBranchRestricted,
  reportBranchPredicate,
  scopeReportQuery,
} from '../../../common/utils/report-branch-scope.util';
import { applyPartnerLedgerSearch, applySignedAmountFilter } from '../helpers/reports-query-pipeline.helper';
import {
  buildCustomerBalancesPayload,
  buildCustomerLedgerPayload,
  buildSupplierBalancesPayload,
  buildSupplierLedgerPayload,
  LedgerSummaryRow,
  PartnerLedgerEntryRow,
} from '../helpers/reports-ledger.helper';
import { buildCustomerLedgerTotals, buildSupplierLedgerTotals } from '../helpers/reports-partner-ledger.helper';
import { AppError } from '../../../common/errors/app-error';

@Injectable()
export class ReportsSummaryService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private scope(auth: AuthContext) {
    return requireTenantScope(auth);
  }

  private tenantId(auth: AuthContext): string {
    return this.scope(auth).tenantId;
  }

  private tenantPredicate(auth: AuthContext, alias?: string) {
    const { tenantId } = this.scope(auth);
    return alias ? sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${tenantId}` : sql<boolean>`tenant_id = ${tenantId}`;
  }

  private withScope(payload: Record<string, unknown>, auth: AuthContext): Record<string, unknown> {
    return {
      ...payload,
      scope: this.scope(auth),
    };
  }

  /**
   * Aging as in accounting/aged-debts: the balance is the ledger sum, spread
   * newest-first over the positive ledger charges (payments settle the oldest
   * first), aged in tenant calendar days. Cumulative rounding keeps the four
   * buckets adding up exactly to the balance.
   */
  private async agingRows(
    type: 'customer' | 'supplier',
    tenantId: string,
    digits: number,
    timezone: string,
    asOfDay: string,
  ) {
    const isCust = type === 'customer';
    const partnerTable = sql.table(isCust ? 'customers' : 'suppliers');
    const ledgerTable = sql.table(isCust ? 'customer_ledger' : 'supplier_ledger');
    const partnerFk = sql.ref(isCust ? 'l.customer_id' : 'l.supplier_id');
    const metadata = isCust ? sql`p.metadata` : sql`null`;
    const result = await sql<{
      id: number;
      name: string | null;
      phone: string | null;
      metadata: unknown;
      total_balance: number | string;
      current_amount: number | string;
      days_31_to_60: number | string;
      days_61_to_90: number | string;
      days_over_90: number | string;
    }>`
      with movements as (
        select l.id, ${partnerFk} as partner_id, l.created_at, l.amount::numeric as amount
        from ${ledgerTable} l
        where l.tenant_id = ${tenantId}
      ), balances as (
        select partner_id, sum(amount) as balance from movements group by partner_id
      ), partners as (
        select p.id, p.name, p.phone, ${metadata} as metadata, b.balance
        from ${partnerTable} p join balances b on b.partner_id = p.id
        where p.tenant_id = ${tenantId} and round(b.balance, ${digits}) > 0
        order by b.balance desc, p.id asc
        limit 1000
      ), charges as (
        select m.partner_id, m.amount, p.balance,
               ${asOfDay}::date - (m.created_at at time zone ${timezone})::date as days_old,
               coalesce(sum(m.amount) over (
                 partition by m.partner_id order by m.created_at desc, m.id desc
                 rows between unbounded preceding and 1 preceding
               ), 0) as prior_total
        from movements m join partners p on p.id = m.partner_id
        where m.amount > 0
      ), allocated as (
        select partner_id, days_old, greatest(0, least(amount, balance - prior_total)) as amount from charges
      ), buckets as (
        select partner_id,
               coalesce(sum(amount) filter (where days_old <= 30), 0) as to_30,
               coalesce(sum(amount) filter (where days_old <= 60), 0) as to_60,
               coalesce(sum(amount) filter (where days_old <= 90), 0) as to_90
        from allocated group by partner_id
      )
      select p.id, p.name, p.phone, p.metadata,
             round(p.balance, ${digits}) as total_balance,
             round(coalesce(b.to_30, 0), ${digits}) as current_amount,
             round(coalesce(b.to_60, 0), ${digits}) - round(coalesce(b.to_30, 0), ${digits}) as days_31_to_60,
             round(coalesce(b.to_90, 0), ${digits}) - round(coalesce(b.to_60, 0), ${digits}) as days_61_to_90,
             round(p.balance, ${digits}) - round(coalesce(b.to_90, 0), ${digits}) as days_over_90
      from partners p left join buckets b on b.partner_id = p.id
      order by p.balance desc, p.id asc
    `.execute(this.db);
    return result.rows;
  }

  async debtAgingReport(auth: AuthContext, deliveryRepId?: number): Promise<Record<string, unknown>> {
    const tenantId = this.tenantId(auth);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));
    const toAgingMoney = (amount: number) => toMoney(amount, digits);
    const timezone = await getTenantTimezone(this.db, tenantId);
    const asOfDay = todayTenantDate(timezone);

    const rawCustomerRows = await this.agingRows('customer', tenantId, digits, timezone, asOfDay);

    // Optional rep/route scoping (Wave 3 #16): keep only customers whose
    // metadata assigns them to deliveryRepId OR who have posted credit
    // invoices with that rep. When omitted, return all indebted customers.
    let customerRows = rawCustomerRows;
    if (deliveryRepId && deliveryRepId > 0) {
      const servedRows = await this.db
        .selectFrom('sales')
        .select(['customer_id'])
        .where('tenant_id', '=', tenantId)
        .where('delivery_rep_id', '=', deliveryRepId)
        .where('customer_id', 'is not', null)
        .distinct()
        .limit(5000)
        .execute();
      const servedIds = new Set(servedRows.map((r) => Number(r.customer_id)));
      customerRows = rawCustomerRows.filter((cust) => {
        if (servedIds.has(Number(cust.id))) return true;
        let meta: Record<string, unknown> = {};
        try {
          meta =
            typeof cust.metadata === 'string'
              ? JSON.parse(cust.metadata)
              : (cust.metadata as Record<string, unknown>) || {};
        } catch {
          meta = {};
        }
        if (Number(meta.assigned_rep_id || 0) === deliveryRepId) return true;
        if (Array.isArray(meta.assigned_rep_ids)) {
          return meta.assigned_rep_ids.some((id) => Number(id) === deliveryRepId);
        }
        return false;
      });
    }

    const receivables = customerRows.map((cust) => {
      const balance = Number(cust.total_balance || 0);
      const current = Number(cust.current_amount || 0);
      const days31To60 = Number(cust.days_31_to_60 || 0);
      const days61To90 = Number(cust.days_61_to_90 || 0);
      const over90 = Number(cust.days_over_90 || 0);

      return {
        id: String(cust.id),
        name: cust.name || 'عميل',
        phone: cust.phone || '',
        totalBalance: toAgingMoney(balance),
        current: toAgingMoney(current),
        days31To60: toAgingMoney(days31To60),
        days61To90: toAgingMoney(days61To90),
        over90: toAgingMoney(over90),
      };
    });

    const supplierRows = await this.agingRows('supplier', tenantId, digits, timezone, asOfDay);

    const payables = supplierRows.map((sup) => {
      const balance = Number(sup.total_balance || 0);
      const current = Number(sup.current_amount || 0);
      const days31To60 = Number(sup.days_31_to_60 || 0);
      const days61To90 = Number(sup.days_61_to_90 || 0);
      const over90 = Number(sup.days_over_90 || 0);

      return {
        id: String(sup.id),
        name: sup.name || 'مورد',
        phone: sup.phone || '',
        totalBalance: toAgingMoney(balance),
        current: toAgingMoney(current),
        days31To60: toAgingMoney(days31To60),
        days61To90: toAgingMoney(days61To90),
        over90: toAgingMoney(over90),
      };
    });

    const totalReceivables = toAgingMoney(receivables.reduce((sum, r) => sum + r.totalBalance, 0));
    const totalPayables = toAgingMoney(payables.reduce((sum, p) => sum + p.totalBalance, 0));

    const receivablesSummary = {
      total: totalReceivables,
      current: toAgingMoney(receivables.reduce((sum, r) => sum + r.current, 0)),
      days31To60: toAgingMoney(receivables.reduce((sum, r) => sum + r.days31To60, 0)),
      days61To90: toAgingMoney(receivables.reduce((sum, r) => sum + r.days61To90, 0)),
      over90: toAgingMoney(receivables.reduce((sum, r) => sum + r.over90, 0)),
    };

    const payablesSummary = {
      total: totalPayables,
      current: toAgingMoney(payables.reduce((sum, p) => sum + p.current, 0)),
      days31To60: toAgingMoney(payables.reduce((sum, p) => sum + p.days31To60, 0)),
      days61To90: toAgingMoney(payables.reduce((sum, p) => sum + p.days61To90, 0)),
      over90: toAgingMoney(payables.reduce((sum, p) => sum + p.over90, 0)),
    };

    return {
      receivablesSummary,
      payablesSummary,
      receivables,
      payables,
      // Prompt 9 ceiling: largest 1000 balances per side; flag when hit.
      truncated: receivables.length >= 1000 || payables.length >= 1000,
      limit: 1000,
    };
  }

  async demandForecastingReport(auth: AuthContext): Promise<Record<string, unknown>> {
    const tenantId = this.tenantId(auth);
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const products = await this.db
      .selectFrom('products')
      .select(['id', 'name', 'barcode', 'stock_qty', 'min_stock_qty', 'cost_price', 'retail_price'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .orderBy('stock_qty', 'asc')
      .limit(2000)
      .execute();

    const recentSales = await this.db
      .selectFrom('sale_items as si')
      .innerJoin('sales as s', (join: any) =>
        join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
      )
      .select([
        'si.product_id',
        sql<number>`SUM(si.qty * coalesce(si.unit_multiplier, 1))`.as('qty_sold_30d'),
        sql<number>`COUNT(DISTINCT s.id)`.as('orders_count_30d'),
      ])
      .where('s.tenant_id', '=', tenantId)
      .where('si.tenant_id', '=', tenantId)
      .where('s.status', '=', 'posted')
      .where('s.created_at', '>=', thirtyDaysAgo)
      .groupBy('si.product_id')
      .limit(5000)
      .execute();

    const salesMap = new Map<number, { qtySold: number; ordersCount: number }>();
    for (const s of recentSales) {
      salesMap.set(Number(s.product_id), {
        qtySold: Number(s.qty_sold_30d || 0),
        ordersCount: Number(s.orders_count_30d || 0),
      });
    }

    const items = products.map((p) => {
      const stock = Number(p.stock_qty || 0);
      const minStock = Number(p.min_stock_qty || 0);
      const saleInfo = salesMap.get(Number(p.id)) || { qtySold: 0, ordersCount: 0 };
      const dailyBurnRate = Number((saleInfo.qtySold / 30).toFixed(2));

      let runwayDays = 999;
      if (dailyBurnRate > 0) {
        runwayDays = Math.max(0, Math.round(stock / dailyBurnRate));
      } else if (stock <= 0) {
        runwayDays = 0;
      }

      let urgency: 'out_of_stock' | 'critical' | 'warning' | 'healthy' | 'overstocked' = 'healthy';
      if (stock <= 0) {
        urgency = 'out_of_stock';
      } else if (runwayDays <= 7 || stock <= minStock) {
        urgency = 'critical';
      } else if (runwayDays <= 15) {
        urgency = 'warning';
      } else if (runwayDays > 60 && stock > 50) {
        urgency = 'overstocked';
      }

      const targetBuffer = dailyBurnRate * 30 + minStock;
      const suggestedReorderQty = Math.max(0, Math.ceil(targetBuffer - stock));

      return {
        productId: String(p.id),
        name: p.name || '',
        barcode: p.barcode || '',
        sku: '',
        stock,
        minStock,
        costPrice: Number(p.cost_price || 0),
        soldLast30Days: saleInfo.qtySold,
        dailyBurnRate,
        runwayDays: runwayDays > 365 ? 365 : runwayDays,
        urgency,
        suggestedReorderQty,
      };
    });

    items.sort((a, b) => {
      const order = { out_of_stock: 0, critical: 1, warning: 2, healthy: 3, overstocked: 4 };
      if (order[a.urgency] !== order[b.urgency]) {
        return order[a.urgency] - order[b.urgency];
      }
      return a.runwayDays - b.runwayDays;
    });

    const summary = {
      totalMonitoredProducts: items.length,
      outOfStockCount: items.filter((i) => i.urgency === 'out_of_stock').length,
      criticalCount: items.filter((i) => i.urgency === 'critical').length,
      warningCount: items.filter((i) => i.urgency === 'warning').length,
      healthyCount: items.filter((i) => i.urgency === 'healthy').length,
      overstockedCount: items.filter((i) => i.urgency === 'overstocked').length,
    };

    return {
      summary,
      items,
    };
  }

  async deadStockReport(query: ReportRangeQueryDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = this.scope(auth);
    const scoped = await scopeReportQuery(this.db, auth, query);
    const days = Math.max(7, Math.min(365, Number(query.days || 60)));
    const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const { search, searchPattern, page, pageSize, offset } = buildReportListState(query, 20, { includeRange: false });

    // products.stock_qty is company-wide; a branch-restricted user sums their own locations.
    const stockExpr = query.locationId
      ? sql<number>`coalesce(pls.qty, 0)`
      : isBranchRestricted(scoped)
        ? sql<number>`coalesce((select sum(bs.qty) from product_location_stock bs
            where bs.product_id = p.id and bs.tenant_id = p.tenant_id
              and ${reportBranchPredicate(scoped, 'bs.branch_id')}), 0)`
        : sql<number>`p.stock_qty`;

    let baseQuery: any = this.db
      .selectFrom('products as p')
      .leftJoin('product_categories as c', (join: any) =>
        join.onRef('c.id', '=', 'p.category_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('suppliers as s', (join: any) =>
        join.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'),
      )
      .where('p.is_active', '=', true)
      .where(this.tenantPredicate(auth, 'p'));

    if (query.locationId) {
      baseQuery = baseQuery
        .innerJoin('product_location_stock as pls', (join: any) =>
          join.onRef('pls.product_id', '=', 'p.id').onRef('pls.tenant_id', '=', 'p.tenant_id'),
        )
        .where('pls.location_id', '=', query.locationId)
        .where(reportBranchPredicate(scoped, 'pls.branch_id'))
        .where('pls.qty', '>', 0);
    } else {
      baseQuery = baseQuery.where(sql<boolean>`${stockExpr} > 0`);
    }

    baseQuery = baseQuery.where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM sale_items si
      INNER JOIN sales sa ON sa.id = si.sale_id AND si.tenant_id = sa.tenant_id
      WHERE si.product_id = p.id
        AND sa.status = 'posted'
        AND sa.created_at >= ${cutoffDate}
        AND sa.tenant_id = ${scope.tenantId}
        AND ${reportBranchPredicate(scoped, 'sa.branch_id')}
    )`);

    if (search) {
      baseQuery = baseQuery.where((eb: any) =>
        eb.or([
          eb(sql`lower(p.name)`, 'like', searchPattern!),
          eb(sql`lower(coalesce(c.name, ''))`, 'like', searchPattern!),
          eb(sql`lower(coalesce(s.name, ''))`, 'like', searchPattern!),
        ]),
      );
    }

    const countRow = await baseQuery.select(sql<number>`count(*)`.as('count')).executeTakeFirst();
    const totalItems = Number(countRow?.count || 0);
    const pagination = buildPagination(page, pageSize, totalItems);

    const stockCol = stockExpr.as('stock_qty');
    const rows = await baseQuery
      .select([
        'p.id',
        'p.name',
        'p.barcode',
        stockCol,
        'p.cost_price',
        'p.retail_price',
        'c.name as category_name',
        's.name as supplier_name',
        sql<string | null>`(
          SELECT max(sa.created_at) FROM sale_items si
          INNER JOIN sales sa ON sa.id = si.sale_id AND si.tenant_id = sa.tenant_id
          WHERE si.product_id = p.id
            AND sa.status = 'posted'
            AND sa.tenant_id = ${scope.tenantId}
            AND ${reportBranchPredicate(scoped, 'sa.branch_id')}
        )`.as('last_sale_date'),
      ])
      .orderBy(stockExpr, 'desc')
      .orderBy('p.id', 'asc')
      .limit(pageSize)
      .offset(offset)
      .execute();

    const nowMs = Date.now();
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    const items = rows.map((r: any) => {
      const stock = Number(r.stock_qty || 0);
      const cost = Number(r.cost_price || 0);
      const tiedCapital = roundMoney(stock * cost, digits);
      const lastSale = r.last_sale_date ? new Date(r.last_sale_date) : null;
      const daysWithoutSale = lastSale
        ? Math.max(0, Math.floor((nowMs - lastSale.getTime()) / (1000 * 60 * 60 * 24)))
        : null;

      return {
        id: Number(r.id),
        name: r.name,
        barcode: r.barcode || '',
        categoryName: r.category_name || 'بدون قسم',
        supplierName: r.supplier_name || 'بدون مورد',
        stock,
        costPrice: cost,
        retailPrice: Number(r.retail_price || 0),
        tiedCapital,
        lastSaleDate: lastSale ? lastSale.toISOString() : null,
        daysWithoutSale,
      };
    });

    const summaryAgg = await baseQuery
      .select([
        sql<number>`coalesce(sum(${stockExpr}), 0)`.as('total_qty'),
        sql<number>`coalesce(sum((${stockExpr}) * coalesce(p.cost_price, 0)), 0)`.as('total_tied_capital'),
        sql<number>`coalesce(sum((${stockExpr}) * coalesce(p.retail_price, 0)), 0)`.as('total_retail_value'),
      ])
      .executeTakeFirst();

    return this.withScope(
      {
        items,
        pagination,
        summary: {
          totalDeadItems: totalItems,
          totalDeadStockQty: Number(Number(summaryAgg?.total_qty || 0).toFixed(2)),
          totalTiedCapital: roundMoney(Number(summaryAgg?.total_tied_capital || 0), digits),
          totalRetailValue: roundMoney(Number(summaryAgg?.total_retail_value || 0), digits),
          daysThreshold: days,
        },
      },
      auth,
    );
  }

  async customerRfmReport(query: ReportRangeQueryDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const { search, searchPattern } = buildReportListState(query, 50, { includeRange: false });
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, this.tenantId(auth)));

    const scoped = await scopeReportQuery(this.db, auth, query);
    const twoYearsAgo = new Date();
    twoYearsAgo.setUTCFullYear(twoYearsAgo.getUTCFullYear() - 2);

    let baseQuery = this.db
      .selectFrom('sales as s')
      .innerJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        'c.id as customerId',
        'c.name as customerName',
        'c.phone as customerPhone',
        'c.balance as currentBalance',
        'c.loyalty_points as loyaltyPoints',
        sql<number>`count(s.id)`.as('frequency'),
        sql<number>`coalesce(sum(s.total), 0)`.as('monetary'),
        sql<string>`max(s.created_at)`.as('lastSaleDate'),
      ])
      .where('s.status', '=', 'posted')
      .where('s.created_at', '>=', twoYearsAgo)
      .where(reportBranchPredicate(scoped, 's.branch_id'))
      .where(this.tenantPredicate(auth, 's'))
      .where(this.tenantPredicate(auth, 'c'))
      .groupBy(['c.id', 'c.name', 'c.phone', 'c.balance', 'c.loyalty_points']);

    if (search && searchPattern) {
      baseQuery = baseQuery.where((eb: any) =>
        eb.or([
          eb(sql`lower(c.name)`, 'like', searchPattern),
          eb(sql`lower(coalesce(c.phone, ''))`, 'like', searchPattern),
        ]),
      );
    }

    const rows = await baseQuery.limit(500).execute();
    return this.withScope(buildCustomerRfmPayload(rows, (query as any).segment, digits), auth);
  }

  private async partnerBalances(
    type: 'customer' | 'supplier',
    query: ReportRangeQueryDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const isCust = type === 'customer';
    const table = isCust ? 'customers' : 'suppliers';
    const ledgerTable = isCust ? 'customer_ledger' : 'supplier_ledger';
    const partnerIdCol = isCust ? 'customer_id' : 'supplier_id';
    const tenantId = this.tenantId(auth);
    const digits =
      typeof this.db.getExecutor === 'function' ? currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId)) : 2;

    // INV-BALANCES-REP-VEHICLE-SCOPE: selecting a rep vehicle location
    // (or a deliveryRepId) scopes customer balances to that rep's
    // customers — assigned in metadata or served on his sales — never
    // the whole tenant. A location with no rep scopes to nobody rather
    // than silently showing everyone.
    let repScopeIds: number[] | null = null;
    if (isCust && (query.deliveryRepId || query.locationId)) {
      if (query.deliveryRepId) {
        repScopeIds = [Number(query.deliveryRepId)];
      } else {
        const reps = await this.db
          .selectFrom('delivery_representatives')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('van_location_id', '=', Number(query.locationId))
          .execute();
        repScopeIds = reps.map((r: any) => Number(r.id));
      }
    }

    if (typeof this.db.getExecutor !== 'function') {
      let partners = await this.db
        .selectFrom(table)
        .select(
          isCust
            ? ['id', 'name', 'phone', 'balance', 'credit_limit', 'metadata']
            : ['id', 'name', 'phone', 'balance'],
        )
        .where('is_active', '=', true)
        .where(this.tenantPredicate(auth))
        .orderBy('name', 'asc')
        .limit(5000)
        .execute();

      const ledgerRows = await this.db
        .selectFrom(ledgerTable)
        .select([partnerIdCol, sql<number>`coalesce(sum(amount), 0)`.as('balance_total')])
        .where(this.tenantPredicate(auth))
        .groupBy(partnerIdCol)
        .limit(5000)
        .execute();

      const totals = isCust
        ? buildCustomerLedgerTotals(
            ledgerRows as Array<{ customer_id?: number | string | null; balance_total?: number | string | null }>,
            digits,
          )
        : buildSupplierLedgerTotals(
            ledgerRows as Array<{ supplier_id?: number | string | null; balance_total?: number | string | null }>,
            digits,
          );

      if (repScopeIds) {
        const served = await this.db
          .selectFrom('sales')
          .select(['customer_id', 'delivery_rep_id'])
          .where('tenant_id', '=', tenantId)
          .execute();
        const servedIds = new Set(
          served
            .filter((s: any) => repScopeIds!.includes(Number(s.delivery_rep_id)))
            .map((s: any) => Number(s.customer_id)),
        );
        partners = partners.filter((p: any) => {
          if (servedIds.has(Number(p.id))) return true;
          let meta: Record<string, unknown> = {};
          try {
            meta = typeof p.metadata === 'string' ? JSON.parse(p.metadata) : p.metadata || {};
          } catch {
            meta = {};
          }
          if (repScopeIds!.includes(Number(meta.assigned_rep_id || 0))) return true;
          return (
            Array.isArray(meta.assigned_rep_ids) &&
            meta.assigned_rep_ids.some((id) => repScopeIds!.includes(Number(id)))
          );
        });
      }

      const payload = isCust
        ? buildCustomerBalancesPayload(partners, totals, query as Record<string, unknown>, digits)
        : buildSupplierBalancesPayload(partners, totals, query as Record<string, unknown>, digits);

      return this.withScope(payload, auth);
    }

    const { page, pageSize } = buildReportListState(query, 20, { includeRange: false });
    const search = String(query.search || '').trim();
    const filter = String(query.filter || 'all').toLowerCase();
    const creditLimit = isCust ? sql`coalesce(p.credit_limit, 0)` : sql`0::numeric`;
    const balances = sql`
      select p.id, p.name, p.phone, ${creditLimit} as credit_limit,
             coalesce(l.balance_total, p.balance, 0) as balance
      from ${sql.table(table)} p
      left join (
        select ${sql.ref(partnerIdCol)} as partner_id, sum(amount) as balance_total
        from ${sql.table(ledgerTable)} lt where lt.tenant_id = ${tenantId}
        group by ${sql.ref(partnerIdCol)}
      ) l on l.partner_id = p.id
      where p.tenant_id = ${tenantId} and p.is_active = true
      ${
        repScopeIds
          ? sql`and (
              exists (
                select 1 from sales s
                where s.tenant_id = ${tenantId} and s.customer_id = p.id
                  and s.delivery_rep_id = any(${repScopeIds}::int[])
              )
              or coalesce((p.metadata->>'assigned_rep_id')::int, 0) = any(${repScopeIds}::int[])
              or exists (
                select 1 from jsonb_array_elements_text(
                  case when jsonb_typeof(p.metadata->'assigned_rep_ids') = 'array'
                    then p.metadata->'assigned_rep_ids' else '[]'::jsonb end
                ) as rid(value)
                where rid.value::int = any(${repScopeIds}::int[])
              )
            )`
          : sql``
      }
    `;
    const searchClause = search ? sql`and (b.name ilike ${`%${search}%`} or b.phone ilike ${`%${search}%`})` : sql``;
    const filterClause =
      filter === 'high-balance'
        ? sql`and b.balance >= 1000`
        : isCust && filter === 'over-limit'
          ? sql`and b.credit_limit > 0 and b.balance > b.credit_limit`
          : sql``;
    const filtered = sql`select * from (${balances}) b where b.balance > 0 ${searchClause} ${filterClause}`;
    const summaryResult = await sql<{ total_items: number; total_balance: number; over_limit: number }>`
      select count(*)::int as total_items, coalesce(sum(balance), 0) as total_balance,
             count(*) filter (where credit_limit > 0 and balance > credit_limit)::int as over_limit
      from (${filtered}) f
    `.execute(this.db);
    const summaryRow = summaryResult.rows[0];
    const totalItems = Number(summaryRow?.total_items || 0);
    const pagination = buildPagination(page, pageSize, totalItems);
    const offset = (pagination.page - 1) * pageSize;
    const pageResult = await sql<{
      id: number;
      name: string | null;
      phone: string | null;
      balance: number;
      credit_limit: number;
    }>`
      select id, name, phone, balance, credit_limit from (${filtered}) f
      order by name asc, id asc limit ${pageSize} offset ${offset}
    `.execute(this.db);
    const rows = pageResult.rows.map((row) => {
      const balance = Number(row.balance || 0);
      const base = { id: String(row.id), name: row.name || '', phone: row.phone || '', balance };
      return isCust
        ? {
            ...base,
            creditLimit: Number(row.credit_limit || 0),
            availableCredit: toMoney(Number(row.credit_limit || 0) - balance, digits),
          }
        : base;
    });
    return this.withScope(
      {
        [isCust ? 'customers' : 'suppliers']: rows,
        pagination,
        summary: {
          totalItems,
          totalBalance: toMoney(summaryRow?.total_balance || 0, digits),
          ...(isCust ? { overLimit: Number(summaryRow?.over_limit || 0) } : {}),
        },
      },
      auth,
    );
  }

  private async partnerLedger(
    type: 'customer' | 'supplier',
    partnerId: number,
    query: ReportRangeQueryDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const isCust = type === 'customer';
    const table = isCust ? 'customers' : 'suppliers';
    const ledgerTable = isCust ? 'customer_ledger' : 'supplier_ledger';
    const partnerIdCol = isCust ? 'customer_id' : 'supplier_id';
    const digits =
      typeof this.db.getExecutor === 'function'
        ? currencyMoneyDigits(await tenantBaseCurrency(this.db, this.tenantId(auth)))
        : 2;

    const partner = await this.db
      .selectFrom(table)
      .select(isCust ? ['id', 'name', 'phone', 'balance', 'credit_limit'] : ['id', 'name', 'phone', 'balance'])
      .where('id', '=', partnerId)
      .where('is_active', '=', true)
      .where(this.tenantPredicate(auth))
      .executeTakeFirst();
    if (!partner)
      throw new AppError(
        isCust ? 'Customer not found' : 'Supplier not found',
        isCust ? 'CUSTOMER_NOT_FOUND' : 'SUPPLIER_NOT_FOUND',
        404,
      );

    const { fromDate, toDate, searchPattern, filter, page, pageSize, offset } = buildReportListState(query, 25, {
      timezone: await getTenantTimezone(this.db, this.tenantId(auth)),
      // The since-the-beginning statement stays available: entries are
      // one bounded page (pageSize capped at 200) and opening/totals
      // aggregate in SQL, so the wide range is not a memory scan.
      allowFullHistoryRange: true,
    });

    let countQuery = this.db
      .selectFrom(ledgerTable)
      .where(partnerIdCol, '=', partnerId)
      .where('created_at', '>=', fromDate!)
      .where('created_at', '<=', toDate!)
      .where(this.tenantPredicate(auth));

    let entriesQuery = this.db
      .selectFrom(ledgerTable)
      .select(['id', 'entry_type', 'amount', 'balance_after', 'note', 'reference_type', 'reference_id', 'created_at'])
      .where(partnerIdCol, '=', partnerId)
      .where('created_at', '>=', fromDate!)
      .where('created_at', '<=', toDate!)
      .where(this.tenantPredicate(auth));

    countQuery = applySignedAmountFilter(applyPartnerLedgerSearch(countQuery, searchPattern), 'amount', filter);
    entriesQuery = applySignedAmountFilter(applyPartnerLedgerSearch(entriesQuery, searchPattern), 'amount', filter);

    const totalRow = await countQuery.select(sql<number>`count(*)`.as('count')).executeTakeFirst();
    const totalItems = Number((totalRow as { count?: number | string | null } | undefined)?.count || 0);
    const rows = await entriesQuery
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(pageSize)
      .offset(offset)
      .execute();

    /* INV-SUPPLIER-ADVANCE-OVERDRAFT-LIMIT: an advance leaves a
     * zero-amount marker row in supplier_ledger (so the ledger sums
     * still equal the balance); the cash amount lives on the payment.
     * Attach it here with a second query instead of a join:
     * supplier_payments shares note/amount/created_at/id with the
     * ledger, and a join would make those columns ambiguous in the
     * shared search/filter/order/totals pipeline below. Only
     * 'supplier_advance' marker rows ever expose an advance amount. */
    if (!isCust) {
      const markerIds = (rows as PartnerLedgerEntryRow[])
        .filter((row) => row.entry_type === 'supplier_advance' && row.reference_id != null)
        .map((row) => Number(row.reference_id));
      if (markerIds.length > 0) {
        const payments = await this.db
          .selectFrom('supplier_payments')
          .select(['id', 'amount'])
          .where('id', 'in', markerIds)
          .where(this.tenantPredicate(auth))
          .execute();
        const amounts = new Map<number, number>(
          payments.map((payment: any) => [Number(payment.id), Number(payment.amount || 0)]),
        );
        for (const row of rows as PartnerLedgerEntryRow[]) {
          if (row.entry_type === 'supplier_advance' && row.reference_id != null) {
            row.advance_amount = amounts.get(Number(row.reference_id)) ?? null;
          }
        }
      }
    }

    const hasSupplierAdvanceColumns = !isCust
      ? Boolean(
          (
            await sql<{ has_cols: boolean }>`
          select (
            exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'supplier_payments' and column_name = 'is_advance')
            and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'supplier_payments' and column_name = 'applied_amount')
          ) as has_cols
        `.execute(this.db)
          ).rows[0]?.has_cols,
        )
      : false;

    const [totalsRow, openingRow, openAdvanceRow] = await Promise.all([
      entriesQuery
        .clearSelect()
        .select([
          sql<number>`coalesce(sum(case when amount > 0 then amount else 0 end), 0)`.as('debits_total'),
          sql<number>`coalesce(sum(case when amount < 0 then amount else 0 end), 0)`.as('credits_total'),
        ])
        .executeTakeFirst(),
      fromDate
        ? this.db
            .selectFrom(ledgerTable)
            .select(sql<number>`coalesce(sum(amount), 0)`.as('opening_balance'))
            .where(partnerIdCol, '=', partnerId)
            .where('created_at', '<', fromDate)
            .where(this.tenantPredicate(auth))
            .executeTakeFirst()
        : Promise.resolve(null),
      !isCust && hasSupplierAdvanceColumns
        ? this.db
            .selectFrom('supplier_payments')
            .select(sql<number>`coalesce(sum(greatest(amount - coalesce(applied_amount, 0), 0)), 0)`.as('open_advance'))
            .where('supplier_id', '=', partnerId)
            .where('is_advance', '=', true)
            .where(this.tenantPredicate(auth))
            .executeTakeFirst()
        : Promise.resolve(null),
    ]);

    const openingBalance = Number(openingRow?.opening_balance || 0);
    const openAdvanceBalance =
      !isCust && hasSupplierAdvanceColumns ? Number(openAdvanceRow?.open_advance || 0) : undefined;

    const payload = isCust
      ? buildCustomerLedgerPayload({
          customer: partner,
          rows: rows as PartnerLedgerEntryRow[],
          page,
          pageSize,
          totalItems,
          totalsRow: totalsRow as LedgerSummaryRow | undefined,
          openingBalance,
          digits,
        })
      : buildSupplierLedgerPayload({
          supplier: partner,
          rows: rows as PartnerLedgerEntryRow[],
          page,
          pageSize,
          totalItems,
          totalsRow: totalsRow as LedgerSummaryRow | undefined,
          openingBalance,
          openAdvanceBalance,
          digits,
        });

    return this.withScope(payload, auth);
  }

  async customerBalances(query: ReportRangeQueryDto, auth: AuthContext): Promise<Record<string, unknown>> {
    return this.partnerBalances('customer', query, auth);
  }

  async customerLedger(
    customerId: number,
    query: ReportRangeQueryDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    return this.partnerLedger('customer', customerId, query, auth);
  }

  async supplierBalances(query: ReportRangeQueryDto, auth: AuthContext): Promise<Record<string, unknown>> {
    return this.partnerBalances('supplier', query, auth);
  }

  async supplierLedger(
    supplierId: number,
    query: ReportRangeQueryDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    return this.partnerLedger('supplier', supplierId, query, auth);
  }
}
