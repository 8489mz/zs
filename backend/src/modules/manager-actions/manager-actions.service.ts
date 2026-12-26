import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../database/database.constants';
import { Database } from '../../database/database.types';
import { Kysely, sql } from '../../database/kysely';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import {
  ReportBranchScope,
  isBranchRestricted,
  reportBranchPredicate,
  scopeReportQuery,
} from '../../common/utils/report-branch-scope.util';
import { AUDIT_EVENT_CODES } from '../../core/audit/audit.service';
import {
  ManagerActionCustomerBalanceRow,
  ManagerActionCustomerRow,
  ManagerActionInsight,
  ManagerActionInstallmentRow,
  ManagerActionLastSaleRow,
  ManagerActionOnlineOrderRow,
  ManagerActionPharmacyBatchRow,
  ManagerActionProductRow,
  ManagerActionSaleMarginRow,
  ManagerActionSaleRow,
  ManagerActionVanSuspicionRow,
  buildManagerActionInsights,
} from './helpers/manager-actions.helper';

const VAN_SUSPICION_EVENT_CODES: string[] = [
  AUDIT_EVENT_CODES.VAN_SUSPICION_PRICE_MANIPULATION,
  AUDIT_EVENT_CODES.VAN_SUSPICION_UNAUTHORIZED_BONUS,
  AUDIT_EVENT_CODES.VAN_SUSPICION_CREDIT_BYPASS,
  AUDIT_EVENT_CODES.VAN_SUSPICION_CROSS_REP_COLLECTION,
  AUDIT_EVENT_CODES.VAN_SUSPICION_CROSS_REP_SALE,
  AUDIT_EVENT_CODES.VAN_SUSPICION_FAKE_CARD_PAYMENT,
  AUDIT_EVENT_CODES.VAN_SUSPICION_FRAUDULENT_RETURN,
  AUDIT_EVENT_CODES.VAN_SUSPICION_EXPENSE_ABUSE,
  AUDIT_EVENT_CODES.VAN_SUSPICION_ODOMETER_ROLLBACK,
  AUDIT_EVENT_CODES.VAN_SUSPICION_GEOFENCE_VIOLATION,
  AUDIT_EVENT_CODES.VAN_SUSPICION_SELF_APPROVAL,
  AUDIT_EVENT_CODES.VAN_SUSPICION_INVALID_PIN,
  AUDIT_EVENT_CODES.VAN_SUSPICION_UNAUTHORIZED_LOAD_OR_SETTLE,
  AUDIT_EVENT_CODES.VAN_SUSPICION_SETTLEMENT_SHORTAGE,
  AUDIT_EVENT_CODES.VAN_SUSPICION_FAKE_CUSTOMER,
  AUDIT_EVENT_CODES.VAN_SUSPICION_LOCATION_CLUSTER,
];

@Injectable()
export class ManagerActionsService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async list(
    limit = 8,
    auth: AuthContext,
  ): Promise<{ insights: ManagerActionInsight[]; scope: ReturnType<typeof requireTenantScope> }> {
    const scope = requireTenantScope(auth);
    const safeLimit = Math.max(1, Math.min(25, Math.floor(Number(limit) || 8)));
    const branchScope: ReportBranchScope = await scopeReportQuery(this.db, auth, {});
    // Same rule as the dashboard: partner balances are company-wide figures.
    const restricted = isBranchRestricted(branchScope);
    const [
      products,
      productLastSales,
      sales,
      saleMargins,
      customers,
      customerBalances,
      pharmacyBatches,
      installments,
      onlineOrders,
      vanSuspicionAlerts,
      settingsRows,
    ] = await Promise.all([
      this.safeQuery(() => this.loadProducts(scope.tenantId)),
      this.safeQuery(() => this.loadProductLastSales(scope.tenantId)),
      this.safeQuery(() => this.loadRecentSales(scope.tenantId, branchScope)),
      // Profit/under-cost alerts must not disappear silently if their SQL fails.
      this.loadSaleMargins(scope.tenantId, branchScope),
      restricted ? Promise.resolve([]) : this.safeQuery(() => this.loadCustomers(scope.tenantId)),
      restricted ? Promise.resolve([]) : this.safeQuery(() => this.loadCustomerBalances(scope.tenantId)),
      this.safeQuery(() => this.loadPharmacyBatches(scope.tenantId, branchScope)),
      this.safeQuery(() => this.loadOverdueInstallments(scope.tenantId, branchScope)),
      this.safeQuery(() => this.loadPendingOnlineOrders(scope.tenantId, branchScope)),
      this.safeQuery(() => this.loadVanSuspicionAlerts(scope.tenantId)),
      this.safeQuery(() => this.loadSettings(scope.tenantId)),
    ]);

    const settingsMap = settingsRows.reduce<Record<string, any>>((acc, row) => {
      try {
        acc[row.key] = JSON.parse(row.value);
      } catch {
        acc[row.key] = row.value;
      }
      return acc;
    }, {});

    return {
      insights: buildManagerActionInsights({
        products,
        productLastSales,
        sales,
        saleMargins,
        customers,
        customerBalances,
        pharmacyBatches,
        installments,
        onlineOrders,
        vanSuspicionAlerts,
        stagnantThresholdDays:
          Number(settingsMap.stagnantProductDays) > 0 ? Number(settingsMap.stagnantProductDays) : 60,
        expiryAlertDays: Number(settingsMap.expiryAlertDays) > 0 ? Number(settingsMap.expiryAlertDays) : 60,
        limit: safeLimit,
      }),
      scope,
    };
  }

  private async safeQuery<T>(loader: () => Promise<T[]>): Promise<T[]> {
    try {
      return await loader();
    } catch {
      return [];
    }
  }

  /** Narrows a read to the caller's branches; unrestricted callers keep the query as is. */
  private inBranchScope<Q extends { where: (predicate: any) => Q }>(
    query: Q,
    scope: ReportBranchScope,
    column: string,
  ): Q {
    return isBranchRestricted(scope) ? query.where(reportBranchPredicate(scope, column)) : query;
  }

  private loadSettings(tenantId: string): Promise<Array<{ key: string; value: string }>> {
    return this.db
      .selectFrom('settings')
      .select(['key', 'value'])
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .limit(500)
      .execute();
  }

  private loadProducts(tenantId: string): Promise<ManagerActionProductRow[]> {
    return this.db
      .selectFrom('products')
      .select(['id', 'name', 'retail_price', 'cost_price', 'stock_qty', 'min_stock_qty', 'created_at', 'metadata'])
      .where('is_active', '=', true)
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .orderBy('stock_qty', 'asc')
      .limit(5000)
      .execute();
  }

  // Company-wide on purpose: product stock is company-wide, so the last sale must be too.
  private loadProductLastSales(tenantId: string): Promise<ManagerActionLastSaleRow[]> {
    const oneYearAgo = new Date();
    oneYearAgo.setUTCFullYear(oneYearAgo.getUTCFullYear() - 1);
    return this.db
      .selectFrom('sale_items as si')
      .innerJoin('sales as s', (join: any) =>
        join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
      )
      .select(['si.product_id', sql<Date>`max(s.created_at)`.as('last_sold_at')])
      .where('s.status', '=', 'posted')
      .where('s.created_at', '>=', oneYearAgo)
      .where('si.product_id', 'is not', null)
      .where(sql<boolean>`s.tenant_id = ${tenantId}`)
      .where(sql<boolean>`si.tenant_id = ${tenantId}`)
      .groupBy('si.product_id')
      .limit(5000)
      .execute();
  }

  private loadRecentSales(tenantId: string, scope: ReportBranchScope): Promise<ManagerActionSaleRow[]> {
    const query = this.db
      .selectFrom('sales')
      .select(['id', 'doc_no', 'subtotal', 'discount', 'total', 'created_at'])
      .where('status', '=', 'posted')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .orderBy('created_at', 'desc')
      .limit(100);
    return this.inBranchScope(query, scope, 'branch_id').execute();
  }

  private loadSaleMargins(tenantId: string, scope: ReportBranchScope): Promise<ManagerActionSaleMarginRow[]> {
    const query = this.db
      .selectFrom('sale_items as si')
      .innerJoin('sales as s', (join: any) =>
        join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
      )
      .select([
        'si.sale_id',
        's.doc_no',
        // Original sale-line cost_price is per SOLD UNIT: do not multiply by
        // unit_multiplier a second time (carton invoices showed fake losses).
        // net_line_total already excludes VAT/discounts for recent invoices.
        sql<number>`coalesce(sum(coalesce(si.net_line_total, si.line_total)), 0)`.as('revenue'),
        sql<number>`coalesce(sum(coalesce(si.cost_price, 0) * si.qty), 0)`.as('cost'),
        sql<number>`coalesce(sum(case when coalesce(si.net_line_total, si.line_total) <
          (coalesce(si.cost_price, 0) * si.qty) then 1 else 0 end), 0)`.as('below_cost_lines'),
      ])
      .where('s.status', '=', 'posted')
      .where(sql<boolean>`s.tenant_id = ${tenantId}`)
      .where(sql<boolean>`si.tenant_id = ${tenantId}`)
      .groupBy(['si.sale_id', 's.doc_no', 's.created_at'])
      .orderBy('s.created_at', 'desc')
      .limit(100);
    return this.inBranchScope(query, scope, 's.branch_id').execute();
  }

  private loadCustomers(tenantId: string): Promise<ManagerActionCustomerRow[]> {
    return this.db
      .selectFrom('customers')
      .select(['id', 'name', 'balance', 'credit_limit'])
      .where('is_active', '=', true)
      .where('balance', '>', 0)
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .orderBy('balance', 'desc')
      .limit(1000)
      .execute();
  }

  private loadCustomerBalances(tenantId: string): Promise<ManagerActionCustomerBalanceRow[]> {
    return this.db
      .selectFrom('customer_ledger')
      .select(['customer_id', sql<number>`coalesce(sum(amount), 0)`.as('balance_total')])
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .groupBy('customer_id')
      .limit(5000)
      .execute();
  }

  private loadPharmacyBatches(tenantId: string, scope: ReportBranchScope): Promise<ManagerActionPharmacyBatchRow[]> {
    let query = this.db
      .selectFrom('pharmacy_batches as pb')
      .leftJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'pb.product_id').onRef('p.tenant_id', '=', 'pb.tenant_id'),
      )
      .select(['pb.id', 'p.name as product_name', 'pb.batch_number', 'pb.expiry_date', 'pb.quantity'])
      .where(sql<boolean>`pb.tenant_id = ${tenantId}`)
      .where('pb.status', '=', 'active')
      .where(sql<boolean>`cast(pb.quantity as numeric) > 0`)
      .orderBy('pb.expiry_date', 'asc');
    if (isBranchRestricted(scope)) {
      // A batch belongs to a branch through its stock location.
      query = query
        .leftJoin('stock_locations as loc', (join: any) =>
          join.onRef('loc.id', '=', 'pb.location_id').onRef('loc.tenant_id', '=', 'pb.tenant_id'),
        )
        .where(reportBranchPredicate(scope, 'loc.branch_id')) as typeof query;
    }
    return query.limit(30).execute();
  }

  private loadOverdueInstallments(tenantId: string, scope: ReportBranchScope): Promise<ManagerActionInstallmentRow[]> {
    const query = this.db
      .selectFrom('customer_installments as ci')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'ci.customer_id').onRef('c.tenant_id', '=', 'ci.tenant_id'),
      )
      .select([
        'ci.id',
        'c.name as customer_name',
        'ci.customer_id',
        'ci.amount',
        'ci.due_date',
        'ci.installment_number',
      ])
      .where(sql<boolean>`ci.tenant_id = ${tenantId}`)
      .where(sql<boolean>`ci.status in ('pending', 'partially_paid')`)
      .where(sql<boolean>`cast(ci.amount as numeric) > cast(coalesce(ci.paid_amount, 0) as numeric)`)
      .orderBy('ci.due_date', 'asc')
      .limit(30);
    return this.inBranchScope(query, scope, 'ci.branch_id').execute();
  }

  private loadPendingOnlineOrders(tenantId: string, scope: ReportBranchScope): Promise<ManagerActionOnlineOrderRow[]> {
    const query = this.db
      .selectFrom('online_orders')
      .select(['id', 'order_number', 'customer_name', 'total_amount as total', 'created_at'])
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where('status', '=', 'pending')
      .orderBy('created_at', 'desc')
      .limit(20);
    return this.inBranchScope(query, scope, 'branch_id').execute();
  }

  private async loadVanSuspicionAlerts(tenantId: string): Promise<ManagerActionVanSuspicionRow[]> {
    const cutoff = new Date(Date.now() - 48 * 3600 * 1000);
    const load = (codes: string[]) =>
      this.db
        .selectFrom('audit_logs')
        .select(['id', 'event_code', 'details', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('event_code', 'in', codes)
        .where('created_at', '>=', cutoff)
        .orderBy('created_at', 'desc')
        .limit(15)
        .execute();
    // Read apart so that neither kind pushes the other out of its limit.
    const [suspicions, oldPriceSales] = await Promise.all([
      load(VAN_SUSPICION_EVENT_CODES),
      load([AUDIT_EVENT_CODES.VAN_OFFLINE_OLD_PRICE_SALE]),
    ]);
    return [...suspicions, ...oldPriceSales];
  }
}
