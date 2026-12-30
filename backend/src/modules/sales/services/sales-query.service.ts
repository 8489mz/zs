import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { mapHeldSalesRows, mapSaleRows, filterSales, summarizeSales } from '../helpers/sales-query.helper';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import { getTenantTimezone, todayTenantDate } from '../../../common/utils/tenant-timezone.util';
import { resolveTenantDayRange } from '../../reports/helpers/reports-range.helper';
import { resolveRestrictedRepId } from '../../../common/utils/rep-linked-user.util';
import { SalesAuthorizationService } from './sales-authorization.service';
import { resolveCashVanSalePaidDisplay } from '../../../common/utils/cash-van-sale-paid.util';

@Injectable()
export class SalesQueryService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly authz: SalesAuthorizationService,
  ) {}

  private tenantPredicate(auth: AuthContext, alias?: string) {
    const { tenantId } = requireTenantScope(auth);
    return alias ? sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${tenantId}` : sql<boolean>`tenant_id = ${tenantId}`;
  }

  private async fetchSaleBaseRows(
    auth: AuthContext,
    query?: Record<string, unknown>,
  ): Promise<{
    rows: Array<Record<string, unknown>>;
    totalItems: number;
    nextCursor: string | null;
    todayKey: string;
  }> {
    const search =
      typeof query?.search === 'string' ? query.search.trim() : typeof query?.q === 'string' ? query.q.trim() : '';
    const numericId = Number(search);
    const hasNumericId = Number.isInteger(numericId) && numericId > 0;

    const filter = String(query?.paymentChannel || query?.filter || query?.view || 'all').toLowerCase();
    const cashier = String(query?.cashier || query?.createdBy || 'all').trim();
    const cashierLower = cashier.toLowerCase();

    const page = Math.max(1, Number(query?.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(query?.pageSize || 30)));
    const lastSeenId = Number(query?.lastSeenId || query?.lastId || query?.cursor || 0);

    // NEW-G (clock B6-P2): the "today" aggregates key on the tenant day,
    // not the DB host's UTC day — CURRENT_DATE starts the bucket at 02:00
    // Cairo and misses the tenant day's first hours (and includes the
    // next tenant day's first hours). Resolved once per call.
    const { tenantId } = requireTenantScope(auth);
    const tenantTz = await getTenantTimezone(this.db, tenantId);
    const todayKey = todayTenantDate(tenantTz);

    // INV-VAN-SALES-LIST-DATE-FILTER: optional tenant-day date filter on
    // created_at (the business instant: online = server NOW(), offline =
    // the original offline instant kept by P2). A bare date means the
    // whole tenant day; garbage or from-after-to is a 400. The agg_*
    // window selects below run over this same filtered query, so the
    // summary totals follow the filter by construction.
    const dateRange = resolveTenantDayRange(query?.from ?? query?.dateFrom, query?.to ?? query?.dateTo, tenantTz);

    const aggTodaySalesCountExpr = sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' AND DATE(s.created_at AT TIME ZONE ${tenantTz}) = ${todayKey} THEN 1 ELSE 0 END) OVER(), 0)`;
    const aggTodaySalesTotalExpr = sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' AND DATE(s.created_at AT TIME ZONE ${tenantTz}) = ${todayKey} THEN s.total ELSE 0 END) OVER(), 0)`;

    const hasSalePaymentsTable = Boolean(
      (await sql<{ tbl: string | null }>`SELECT to_regclass('public.sale_payments')::text AS tbl`.execute(this.db))
        .rows[0]?.tbl,
    );

    const postedCashExpr = hasSalePaymentsTable
      ? sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' THEN CASE WHEN sp_agg.sale_id IS NOT NULL THEN COALESCE(sp_agg.cash_amount, 0) WHEN s.payment_type = 'cash' OR s.payment_channel = 'cash' THEN s.total ELSE 0 END ELSE 0 END) OVER(), 0)`
      : sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' AND (s.payment_type = 'cash' OR s.payment_channel = 'cash') THEN s.total ELSE 0 END) OVER(), 0)`;
    const postedCreditExpr = hasSalePaymentsTable
      ? sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' THEN CASE WHEN sp_agg.sale_id IS NOT NULL THEN GREATEST(0, s.total - COALESCE(s.store_credit_used, 0) - COALESCE(sp_agg.paid_total, 0)) WHEN s.payment_type = 'credit' OR s.payment_channel = 'credit' THEN GREATEST(0, s.total - COALESCE(s.paid_amount, 0) - COALESCE(s.store_credit_used, 0)) ELSE 0 END ELSE 0 END) OVER(), 0)`
      : sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' AND (s.payment_type = 'credit' OR s.payment_channel = 'credit') THEN GREATEST(0, s.total - COALESCE(s.paid_amount, 0) - COALESCE(s.store_credit_used, 0)) ELSE 0 END) OVER(), 0)`;
    const postedInstapayExpr = hasSalePaymentsTable
      ? sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' THEN CASE WHEN sp_agg.sale_id IS NOT NULL THEN COALESCE(sp_agg.instapay_amount, 0) WHEN s.payment_channel IN ('instapay', 'bank_transfer') OR s.payment_type = 'instapay' THEN s.total ELSE 0 END ELSE 0 END) OVER(), 0)`
      : sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' AND (s.payment_channel IN ('instapay', 'bank_transfer') OR s.payment_type = 'instapay') THEN s.total ELSE 0 END) OVER(), 0)`;

    const spAggSubquery = this.db
      .selectFrom('sale_payments')
      .select([
        'sale_id',
        sql<number>`COALESCE(SUM(amount), 0)`.as('paid_total'),
        sql<number>`COALESCE(SUM(CASE WHEN payment_channel = 'cash' THEN amount ELSE 0 END), 0)`.as('cash_amount'),
        sql<number>`COALESCE(SUM(CASE WHEN payment_channel IN ('instapay', 'bank_transfer') THEN amount ELSE 0 END), 0)`.as(
          'instapay_amount',
        ),
      ])
      .where('tenant_id', '=', tenantId)
      .groupBy('sale_id')
      .as('sp_agg');

    let qb = this.db
      .selectFrom('sales as s')
      .leftJoin('customers as c', (j) => j.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'))
      .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 's.branch_id').onRef('b.tenant_id', '=', 's.tenant_id'))
      .leftJoin('stock_locations as l', (j) =>
        j.onRef('l.id', '=', 's.location_id').onRef('l.tenant_id', '=', 's.tenant_id'),
      )
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 's.created_by').onRef('u.tenant_id', '=', 's.tenant_id'))
      .leftJoin('delivery_representatives as dr', (j) =>
        j.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
      )
      .$if(hasSalePaymentsTable, (q) => q.leftJoin(spAggSubquery, (j) => j.onRef('sp_agg.sale_id', '=', 's.id')))
      .select([
        's.id',
        's.doc_no',
        's.customer_id',
        'c.name as customer_name_ref',
        'c.phone as customer_phone_ref',
        'c.address as customer_address_ref',
        's.customer_name',
        's.customer_phone',
        's.customer_address',
        's.payment_type',
        's.payment_channel',
        's.subtotal',
        's.discount',
        's.tax_rate',
        's.tax_amount',
        's.prices_include_tax',
        's.total',
        's.paid_amount',
        's.tendered_amount',
        's.change_amount',
        's.store_credit_used',
        sql<unknown>`to_jsonb(s)->'customer_balance_snapshot'`.as('customer_balance_snapshot'),
        sql<string | null>`to_jsonb(s)->>'account_excess_amount'`.as('account_excess_amount'),
        's.delivery_fee',
        's.status',
        's.note',
        's.table_number',
        's.order_type',
        's.branch_id',
        's.location_id',
        's.created_by as created_by_id',
        's.created_at',
        'b.name as branch_name',
        'l.name as location_name',
        'u.username as created_by_name',
        'u.username as created_by_username',
        's.delivery_rep_id',
        's.van_trip_id',
        'dr.name as delivery_rep_name',
        // INV-REST-COD-UNPAID-POST-TRUTH (T12-H1): the mapper reads
        // collection_status / delivery_status / delivery_fee_mode off
        // the row — omitting them here made every sale render
        // collectionStatus null and the dialogs claim prepaid.
        's.collection_status',
        's.delivery_status',
        's.delivery_fee_mode',
        sql<number>`COUNT(*) OVER()`.as('total_count'),
        sql<number>`COALESCE(SUM(CASE WHEN s.status = 'posted' THEN s.total ELSE 0 END) OVER(), 0)`.as(
          'agg_total_sales',
        ),
        postedCashExpr.as('agg_cash_total'),
        postedCreditExpr.as('agg_credit_total'),
        postedInstapayExpr.as('agg_instapay_total'),
        sql<number>`COALESCE(SUM(CASE WHEN s.status = 'cancelled' THEN 1 ELSE 0 END) OVER(), 0)`.as(
          'agg_cancelled_count',
        ),
        aggTodaySalesCountExpr.as('agg_today_sales_count'),
        aggTodaySalesTotalExpr.as('agg_today_sales_total'),
      ])
      .where(this.tenantPredicate(auth, 's'));

    if (dateRange.from) qb = qb.where('s.created_at', '>=', dateRange.from);
    if (dateRange.to) qb = qb.where('s.created_at', '<=', dateRange.to);

    const restrictedRepId = await resolveRestrictedRepId(this.db, tenantId, auth);
    if (restrictedRepId !== null) {
      qb = qb.where((eb) =>
        eb.or([
          eb('s.delivery_rep_id', '=', restrictedRepId),
          ...(auth.userId ? [eb('s.created_by', '=', Number(auth.userId))] : []),
        ]),
      );
    }

    if (search) {
      const cleanSearch = search.replace(/[-\/_.\s]/g, '');
      const cleanAmount = search.replace(/[,\s]/g, '');
      const parsedAmount = /^\d+(?:\.\d{1,3})?$/.test(cleanAmount) ? Number(cleanAmount) : NaN;
      qb = qb.where((eb) => {
        const clauses: any[] = [
          eb('s.doc_no', 'ilike', `%${search}%`),
          sql<boolean>`REPLACE(REPLACE(s.doc_no, '-', ''), '/', '') ILIKE ${'%' + cleanSearch + '%'}`,
          eb('c.name', 'ilike', `%${search}%`),
          eb('c.phone', 'ilike', `%${search}%`),
          eb('s.customer_name', 'ilike', `%${search}%`),
          eb('s.customer_phone', 'ilike', `%${search}%`),
          eb('s.note', 'ilike', `%${search}%`),
        ];
        if (hasNumericId && search.length <= 6) {
          clauses.push(eb('s.id', '=', numericId));
        }
        if (Number.isFinite(parsedAmount) && parsedAmount > 0) {
          clauses.push(sql<boolean>`ABS(COALESCE(s.total, 0) - ${parsedAmount}) < 0.005`);
        }
        return eb.or(clauses);
      });
    }

    if (filter !== 'all') {
      if (filter === 'cash') {
        qb = qb.where((eb) =>
          eb.or([
            eb('s.payment_channel', '=', 'cash'),
            eb.and([eb('s.payment_type', '=', 'cash'), eb('s.payment_channel', 'is', null)]),
          ]),
        );
      } else if (filter === 'card') {
        qb = qb.where('s.payment_channel', '=', 'card');
      } else if (filter === 'credit') {
        qb = qb.where((eb) => eb.or([eb('s.payment_type', '=', 'credit'), eb('s.payment_channel', '=', 'credit')]));
      } else if (filter === 'instapay') {
        qb = qb.where((eb) =>
          eb.or([eb('s.payment_channel', 'in', ['instapay', 'bank_transfer']), eb('s.payment_type', '=', 'instapay')]),
        );
      } else if (filter === 'wallet') {
        qb = qb.where((eb) =>
          eb.or([
            eb('s.payment_channel', 'in', ['wallet', 'vodafone_cash']),
            eb('s.payment_type', 'in', ['wallet', 'vodafone_cash']),
          ]),
        );
      } else if (filter === 'mixed') {
        qb = qb.where('s.payment_channel', '=', filter);
      } else if (filter === 'cancelled') {
        qb = qb.where('s.status', '=', 'cancelled');
      }
    }

    if (cashierLower !== 'all') {
      qb = qb.where((eb) =>
        eb.or([sql<boolean>`CAST(s.created_by AS TEXT) = ${cashier}`, eb('u.username', '=', cashierLower)]),
      );
    }

    if (lastSeenId > 0) {
      qb = qb.where('s.id', '<', lastSeenId);
    }

    const rows = (await qb
      .orderBy('s.id', 'desc')
      .limit(pageSize)
      .offset(lastSeenId > 0 ? 0 : (page - 1) * pageSize)
      .execute()) as unknown as Array<Record<string, unknown>>;

    const totalItems = rows.length > 0 ? Number(rows[0].total_count) : 0;
    const nextCursor = rows.length === pageSize ? String(rows[rows.length - 1].id) : null;
    return { rows, totalItems, nextCursor, todayKey };
  }

  private mapSaleShells(sales: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    return sales.map((sale) => ({
      id: String(sale.id),
      docNo: sale.doc_no || `Z-${sale.id}`,
      createdById: sale.created_by_id ? String(sale.created_by_id) : '',
      customerId: sale.customer_id ? String(sale.customer_id) : '',
      customerName: sale.customer_name_ref || sale.customer_name || 'عميل نقدي',
      customerPhone: sale.customer_phone || sale.customer_phone_ref || '',
      customerAddress: sale.customer_address || sale.customer_address_ref || '',
      paymentType: sale.payment_type || 'cash',
      paymentChannel: sale.payment_channel || 'cash',
      subTotal: Number(sale.subtotal || 0),
      discount: Number(sale.discount || 0),
      deliveryFee: Number(sale.delivery_fee || 0),
      taxRate: Number(sale.tax_rate || 0),
      taxAmount: Number(sale.tax_amount || 0),
      pricesIncludeTax: Boolean(sale.prices_include_tax),
      total: Number(sale.total || 0),
      paidAmount: resolveCashVanSalePaidDisplay({
        paymentType: sale.payment_type,
        vanTripId: sale.van_trip_id,
        total: sale.total,
        paidAmount: sale.paid_amount,
      }).paidAmount,
      remaining: resolveCashVanSalePaidDisplay({
        paymentType: sale.payment_type,
        vanTripId: sale.van_trip_id,
        total: sale.total,
        paidAmount: sale.paid_amount,
      }).remaining,
      vanTripId: sale.van_trip_id ?? null,
      tenderedAmount: Number(sale.tendered_amount || 0),
      changeAmount: Number(sale.change_amount || 0),
      storeCreditUsed: Number(sale.store_credit_used || 0),
      customerBalanceSnapshot: sale.customer_balance_snapshot ?? null,
      accountExcessAmount: Number(sale.account_excess_amount || 0),
      status: sale.status || 'posted',
      note: sale.note || '',
      tableNumber: sale.table_number || '',
      orderType: sale.order_type || 'takeaway',
      deliveryRepId: sale.delivery_rep_id || null,
      deliveryRepName: sale.delivery_rep_name || null,
      delivery_rep_name: sale.delivery_rep_name || null,
      createdBy: sale.created_by_name || sale.created_by_username || '',
      createdByUsername: sale.created_by_username || '',
      date: sale.created_at,
      branchId: sale.branch_id ? String(sale.branch_id) : '',
      locationId: sale.location_id ? String(sale.location_id) : '',
      branchName: sale.branch_name || '',
      locationName: sale.location_name || '',
      items: [],
      payments: [],
    }));
  }

  private async hydrateSales(
    sales: Array<Record<string, unknown>>,
    auth: AuthContext,
    options?: {
      skipLinkedReturns?: boolean;
      prefetchedItems?: Array<Record<string, unknown>>;
      prefetchedPayments?: Array<Record<string, unknown>>;
      prefetchedLinkedReturns?: Array<Record<string, unknown>>;
    },
  ): Promise<Array<Record<string, unknown>>> {
    const saleIds = sales.map((sale) => Number(sale.id)).filter((id) => Number.isFinite(id) && id > 0);
    if (!saleIds.length) return [];

    const [items, payments, linkedReturns] = await Promise.all([
      options?.prefetchedItems
        ? Promise.resolve(options.prefetchedItems)
        : this.db
            .selectFrom('sale_items')
            .select([
              'id',
              'sale_id',
              'product_id',
              'product_name',
              'product_name_en',
              'qty',
              'unit_price',
              'line_total',
              'line_discount',
              'net_line_total',
              'allocated_tax',
              'unit_name',
              'unit_multiplier',
              'cost_price',
              'price_type',
              'modifiers',
              'serials',
            ])
            .where('sale_id', 'in', saleIds)
            .where(this.tenantPredicate(auth))
            .orderBy('sale_id', 'asc')
            .orderBy('id', 'asc')
            .execute(),
      options?.prefetchedPayments
        ? Promise.resolve(options.prefetchedPayments)
        : this.db
            .selectFrom('sale_payments')
            .select([
              'id',
              'sale_id',
              'payment_channel',
              'amount',
              sql<string | null>`to_jsonb(sale_payments)->>'applied_amount'`.as('applied_amount'),
              sql<string | null>`to_jsonb(sale_payments)->>'account_excess_amount'`.as('account_excess_amount'),
            ])
            .where('sale_id', 'in', saleIds)
            .where(this.tenantPredicate(auth))
            .orderBy('sale_id', 'asc')
            .orderBy('id', 'asc')
            .execute(),
      options?.skipLinkedReturns
        ? Promise.resolve([])
        : options?.prefetchedLinkedReturns
          ? Promise.resolve(options.prefetchedLinkedReturns)
          : this.db
              .selectFrom('return_documents')
              .select(['id', 'doc_no', 'invoice_id', 'total', 'created_at', 'settlement_mode', 'refund_method'])
              .where('invoice_id', 'in', saleIds)
              .where('return_type', '=', 'sale')
              .where(this.tenantPredicate(auth))
              .orderBy('id', 'desc')
              .execute(),
    ]);

    const canViewCostPrice =
      auth.role === 'super_admin' ||
      auth.role === 'admin' ||
      (auth.permissions &&
        (auth.permissions.includes('canViewProfit') ||
          auth.permissions.includes('reports') ||
          auth.permissions.includes('purchases')));

    return mapSaleRows(
      sales,
      items as unknown as Array<Record<string, unknown>>,
      payments as unknown as Array<Record<string, unknown>>,
      Boolean(canViewCostPrice),
      linkedReturns as unknown as Array<Record<string, unknown>>,
    );
  }

  async listSales(query: Record<string, unknown>, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    this.authz.assertCanViewSales(auth);

    const { rows: baseSales, totalItems, nextCursor, todayKey } = await this.fetchSaleBaseRows(auth, query);
    const shells = this.mapSaleShells(baseSales);
    const firstRow = (baseSales[0] || {}) as Record<string, unknown>;
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    // INV-MONEY-4-INDICATORS (4a): the tenant day resolved above is
    // passed through — without it the helper falls back to the UTC day
    // (pinned legacy behaviour) and a sale issued 00:25 EET counts as
    // yesterday. The response's today figures come from the SQL
    // agg_today_* window aggregates on the same tenant day; passing
    // the key keeps the helper's own today fields on that day too,
    // so no reader of the summary can UTC-bucket again. Live case on
    // emad 2026-12-03: home 1,820/3 vs log 2,680/4 — the 860 invoice
    // issued 00:25 EET (Dec 2 22:25 UTC) dropped out of "today".
    const baseSummary = summarizeSales(shells, digits, todayKey);
    const isBlindCashier = auth.role === 'cashier';
    const summary = {
      ...baseSummary,
      totalItems,
      totalSales: isBlindCashier
        ? 0
        : baseSales.length > 0
          ? roundMoney(Number(firstRow.agg_total_sales || 0), digits)
          : 0,
      todaySalesCount: isBlindCashier ? 0 : baseSales.length > 0 ? Number(firstRow.agg_today_sales_count || 0) : 0,
      todaySalesTotal: isBlindCashier
        ? 0
        : baseSales.length > 0
          ? roundMoney(Number(firstRow.agg_today_sales_total || 0), digits)
          : 0,
      cashTotal: isBlindCashier
        ? 0
        : baseSales.length > 0
          ? roundMoney(Number(firstRow.agg_cash_total || 0), digits)
          : 0,
      creditTotal: isBlindCashier
        ? 0
        : baseSales.length > 0
          ? roundMoney(Number(firstRow.agg_credit_total || 0), digits)
          : 0,
      instapayTotal: isBlindCashier
        ? 0
        : baseSales.length > 0
          ? roundMoney(Number(firstRow.agg_instapay_total || 0), digits)
          : 0,
      cancelledCount: isBlindCashier ? 0 : baseSales.length > 0 ? Number(firstRow.agg_cancelled_count || 0) : 0,
    };

    const page = Math.max(1, Number(query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize || 30)));
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const rangeStart = totalItems > 0 ? (page - 1) * pageSize + 1 : 0;
    const rangeEnd = totalItems > 0 ? Math.min(page * pageSize, totalItems) : 0;

    const hydratedSales = await this.hydrateSales(baseSales, auth);

    return {
      sales: hydratedSales,
      pagination: { page, pageSize, totalItems, totalPages, rangeStart, rangeEnd, nextCursor },
      summary,
      scope,
    };
  }

  private async fetchSaleDetailItems(id: number, auth: AuthContext) {
    try {
      const schemaProbe = await sql<{ has_categories: boolean }>`
        select (
          to_regclass('public.product_categories') is not null
          and exists (
            select 1
            from information_schema.columns
            where table_schema = 'public'
              and table_name = 'products'
              and column_name = 'category_id'
          )
        ) as has_categories
      `.execute(this.db);
      if (schemaProbe.rows?.[0]?.has_categories) {
        return (
          this.db
            .selectFrom('sale_items as si')
            /* INV-INVOICE-PARITY-A4-ITEM-CODE-1: the A4 invoice prints an
             * item code and a type per line. The code is the product's
             * manually-entered style_code (barcode is the fallback, in
             * mapSaleRows); the type is the product's category name. Both
             * joins are tenant-scoped, so a product of another tenant can
             * never leak onto this sale's lines. Detail path only — the
             * list path (hydrateSales) keeps its plain sale_items select. */
            .leftJoin('products as p', (join) =>
              join.onRef('p.id', '=', 'si.product_id').onRef('p.tenant_id', '=', 'si.tenant_id'),
            )
            .leftJoin('product_categories as pc', (join) =>
              join.onRef('pc.id', '=', 'p.category_id').onRef('pc.tenant_id', '=', 'si.tenant_id'),
            )
            .select([
              'si.id',
              'si.sale_id',
              'si.product_id',
              'si.product_name',
              'si.product_name_en',
              'si.qty',
              'si.unit_price',
              'si.line_total',
              'si.line_discount',
              'si.net_line_total',
              'si.allocated_tax',
              'si.unit_name',
              'si.unit_multiplier',
              'si.cost_price',
              'si.price_type',
              'si.modifiers',
              'si.serials',
              'p.style_code',
              'p.barcode',
              'pc.name as category_name',
            ])
            .where('si.sale_id', '=', id)
            .where(this.tenantPredicate(auth, 'si'))
            .orderBy('si.id', 'asc')
            .execute()
        );
      }
    } catch {
      // Minimal PGlite test schemas without product_categories fall back cleanly below.
    }

    return this.db
      .selectFrom('sale_items')
      .select([
        'id',
        'sale_id',
        'product_id',
        'product_name',
        'product_name_en',
        'qty',
        'unit_price',
        'line_total',
        'line_discount',
        'net_line_total',
        'allocated_tax',
        'unit_name',
        'unit_multiplier',
        'cost_price',
        'price_type',
        'modifiers',
        'serials',
      ])
      .where('sale_id', '=', id)
      .where(this.tenantPredicate(auth))
      .orderBy('id', 'asc')
      .execute();
  }

  async getSaleById(
    id: number,
    auth: AuthContext,
    options?: { skipLinkedReturns?: boolean },
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    this.authz.assertCanViewSales(auth);

    const [sale, items, payments, linkedReturns] = await Promise.all([
      this.db
        .selectFrom('sales as s')
        .leftJoin('customers as c', (j) =>
          j.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('branches as b', (j) => j.onRef('b.id', '=', 's.branch_id').onRef('b.tenant_id', '=', 's.tenant_id'))
        .leftJoin('stock_locations as l', (j) =>
          j.onRef('l.id', '=', 's.location_id').onRef('l.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('users as u', (j) => j.onRef('u.id', '=', 's.created_by').onRef('u.tenant_id', '=', 's.tenant_id'))
        .leftJoin('delivery_representatives as dr', (j) =>
          j.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
        )
        .select([
          's.id',
          's.doc_no',
          's.customer_id',
          'c.name as customer_name_ref',
          'c.phone as customer_phone_ref',
          'c.address as customer_address_ref',
          's.customer_name',
          's.customer_phone',
          's.customer_address',
          's.payment_type',
          's.payment_channel',
          's.subtotal',
          's.discount',
          's.tax_rate',
          's.tax_amount',
          's.prices_include_tax',
          's.total',
          's.paid_amount',
          's.tendered_amount',
          's.change_amount',
          's.store_credit_used',
          sql<unknown>`to_jsonb(s)->'customer_balance_snapshot'`.as('customer_balance_snapshot'),
          sql<string | null>`to_jsonb(s)->>'account_excess_amount'`.as('account_excess_amount'),
          's.delivery_fee',
          's.status',
          's.note',
          's.table_number',
          's.order_type',
          's.branch_id',
          's.location_id',
          's.created_by as created_by_id',
          's.created_at',
          'b.name as branch_name',
          'l.name as location_name',
          'u.username as created_by_name',
          'u.username as created_by_username',
          's.delivery_rep_id',
          's.van_trip_id',
          'dr.name as delivery_rep_name',
          // INV-REST-COD-UNPAID-POST-TRUTH (T12-H1): same read as the
          // list query above — getSaleById must return the stored
          // collection_status or every sale renders prepaid.
          's.collection_status',
          's.delivery_status',
          's.delivery_fee_mode',
        ])
        .where('s.id', '=', id)
        .where(this.tenantPredicate(auth, 's'))
        .executeTakeFirst(),
      this.fetchSaleDetailItems(id, auth),
      this.db
        .selectFrom('sale_payments')
        .select([
          'id',
          'sale_id',
          'payment_channel',
          'amount',
          sql<string | null>`to_jsonb(sale_payments)->>'applied_amount'`.as('applied_amount'),
          sql<string | null>`to_jsonb(sale_payments)->>'account_excess_amount'`.as('account_excess_amount'),
        ])
        .where('sale_id', '=', id)
        .where(this.tenantPredicate(auth))
        .orderBy('id', 'asc')
        .execute(),
      options?.skipLinkedReturns
        ? Promise.resolve([])
        : this.db
            .selectFrom('return_documents')
            .select(['id', 'doc_no', 'invoice_id', 'total', 'created_at', 'settlement_mode', 'refund_method'])
            .where('invoice_id', '=', id)
            .where('return_type', '=', 'sale')
            .where(this.tenantPredicate(auth))
            .orderBy('id', 'desc')
            .execute(),
    ]);

    if (!sale) throw new AppError('Sale not found', 'SALE_NOT_FOUND', 404);

    const restrictedRepId = await resolveRestrictedRepId(this.db, scope.tenantId, auth);
    if (restrictedRepId !== null) {
      const saleRepId = Number(sale.delivery_rep_id || 0);
      const saleCreatedBy = Number(sale.created_by_id || 0);
      const actorUserId = Number(auth.userId || 0);
      if (saleRepId !== restrictedRepId && !(actorUserId > 0 && saleCreatedBy === actorUserId)) {
        throw new AppError('غير مصرح لك بالاطلاع على فاتورة مندوب آخر', 'REP_SALE_SCOPE_FORBIDDEN', 403);
      }
    }

    const [mappedSale] = await this.hydrateSales([sale as unknown as Record<string, unknown>], auth, {
      skipLinkedReturns: options?.skipLinkedReturns,
      prefetchedItems: items as unknown as Array<Record<string, unknown>>,
      prefetchedPayments: payments as unknown as Array<Record<string, unknown>>,
      prefetchedLinkedReturns: linkedReturns as unknown as Array<Record<string, unknown>>,
    });

    // Wave 3 #20: Quick Sell A4 invoice customer account balance parity.
    // Query customer_ledger (guarded for minimal test schemas) to expose
    // customerPreviousBalance and customerCurrentBalance without adding any
    // new HTTP route. Cash walk-in customers with no customer_id omit them.
    const customerIdNum = Number(sale.customer_id || 0);
    if (mappedSale && customerIdNum > 0) {
      try {
        const saleLedgerRows = await this.db
          .selectFrom('customer_ledger')
          .select(['id', 'amount', 'balance_after'])
          .where('tenant_id', '=', scope.tenantId)
          .where('customer_id', '=', customerIdNum)
          .where('reference_type', '=', 'sale')
          .where('reference_id', '=', Number(sale.id))
          .orderBy('id', 'asc')
          .execute();
        const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
        if (saleLedgerRows.length > 0) {
          const lastRow = saleLedgerRows[saleLedgerRows.length - 1];
          const netDelta = saleLedgerRows.reduce((s, r) => s + Number(r.amount || 0), 0);
          const afterSaleBalance = roundMoney(Number(lastRow.balance_after || 0), digits);
          mappedSale.customerCurrentBalance = afterSaleBalance;
          mappedSale.customerPreviousBalance = roundMoney(afterSaleBalance - netDelta, digits);
        } else {
          const custRow = await this.db
            .selectFrom('customers')
            .select(['balance'])
            .where('tenant_id', '=', scope.tenantId)
            .where('id', '=', customerIdNum)
            .executeTakeFirst();
          if (custRow) {
            const currentBal = roundMoney(Number(custRow.balance || 0), digits);
            const unpaidOnSale = resolveCashVanSalePaidDisplay({
              paymentType: sale.payment_type,
              vanTripId: sale.van_trip_id,
              total: sale.total,
              paidAmount: sale.paid_amount,
            }).remaining;
            mappedSale.customerCurrentBalance = currentBal;
            mappedSale.customerPreviousBalance = roundMoney(currentBal - unpaidOnSale, digits);
          }
        }
      } catch {
        // Minimal test schemas may omit customer_ledger / customers.balance;
        // degrade cleanly so sale reads never fail.
      }
    }

    // INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: a frozen snapshot is
    // the only source for the printed previous/ending balances —
    // later payments must never rewrite a reprint.
    const frozenSnapshot = (mappedSale as { customerBalanceSnapshot?: unknown })?.customerBalanceSnapshot;
    if (mappedSale && frozenSnapshot && typeof frozenSnapshot === 'object') {
      const snap = frozenSnapshot as { priorBalance?: unknown; endingBalance?: unknown };
      if (snap.priorBalance != null) mappedSale.customerPreviousBalance = Number(snap.priorBalance);
      if (snap.endingBalance != null) mappedSale.customerCurrentBalance = Number(snap.endingBalance);
    }

    return { sale: mappedSale, scope };
  }

  async listHeldSales(auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const canManageHeldSales = this.authz.canManageHeldSales(auth);
    const ownerUserId = this.authz.heldSaleOwnerUserId(auth);
    const rows = await this.db
      .selectFrom('held_sales as hs')
      .leftJoin('customers as c', (join) =>
        join.onRef('c.id', '=', 'hs.customer_id').onRef('c.tenant_id', '=', 'hs.tenant_id'),
      )
      .select([
        'hs.id',
        'hs.customer_id',
        'hs.payment_type',
        'hs.payment_channel',
        'hs.paid_amount',
        'hs.cash_amount',
        'hs.card_amount',
        'hs.discount',
        'hs.delivery_fee',
        'hs.delivery_rep_id',
        'hs.collection_status',
        'hs.note',
        'hs.search',
        'hs.table_number',
        'hs.order_type',
        'hs.price_type',
        'hs.branch_id',
        'hs.location_id',
        'hs.created_by',
        'hs.created_at',
        /* INV-REST-HOLD-RECALL-TRUTH (R5-B, 0310 columns): the header
         * fields mapHeldSalesRows returns. Without them in the select the
         * mapper reads undefined and recall restores defaults. */
        'hs.tip_amount',
        'hs.loyalty_points_redeemed',
        'hs.pager_number',
        'hs.delivery_fee_mode',
        'hs.online_order_id',
        'hs.dining_course',
        'hs.guest_count',
        'hs.guest_check_printed_at',
        'c.name as customer_name',
      ])
      .where(this.tenantPredicate(auth, 'hs'))
      .$if(!canManageHeldSales, (qb) => qb.where('hs.created_by', '=', ownerUserId ?? -1))
      .orderBy('hs.id', 'desc')
      .execute();

    const heldSaleIds = rows.map((row) => Number(row.id || 0)).filter((id) => Number.isFinite(id) && id > 0);
    const items = heldSaleIds.length
      ? await this.db
          .selectFrom('held_sale_items')
          .select([
            'id',
            'held_sale_id',
            'product_id',
            'product_name',
            'qty',
            'unit_price',
            'unit_name',
            'unit_multiplier',
            'price_type',
            'modifiers',
            'notes',
          ])
          .where('held_sale_id', 'in', heldSaleIds)
          .where(this.tenantPredicate(auth))
          .orderBy('held_sale_id', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : [];

    return {
      heldSales: mapHeldSalesRows(
        rows as unknown as Array<Record<string, unknown>>,
        items as unknown as Array<Record<string, unknown>>,
      ),
      scope,
    };
  }
}
