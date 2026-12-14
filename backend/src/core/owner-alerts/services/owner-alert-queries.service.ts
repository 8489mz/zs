import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { tenantDayStartInstant } from '../../../common/utils/tenant-timezone.util';
import { addDaysToDateKey, getLocalClock } from '../engines/owner-alert-schedule.engine';
import type {
  CashShiftData,
  CreditSuppliersData,
  OpenShiftSnapshot,
  RadarTodayData,
  SalesTodayData,
  StockLowData,
} from '../engines/owner-alert-query.types';
import { num, runBoundedReadOnly, tenderRowsSql } from './owner-alert-sql.util';

type Row = Record<string, unknown>;

/**
 * Read-only data for the five Telegram instant-query buttons. Every statement is indexed by
 * `tenant_id`, bounded by `LIMIT 10` / `LIMIT 5`, and runs under `SET TRANSACTION READ ONLY` +
 * `statement_timeout = 2000ms` (see `runBoundedReadOnly`). Results are cached 45s upstream.
 */
@Injectable()
export class OwnerAlertQueriesService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async salesToday(tenantId: string, timeZone: string, now = new Date()): Promise<SalesTodayData> {
    const clock = getLocalClock(now, timeZone);
    const todayStart = tenantDayStartInstant(clock.dateKey, timeZone);
    const yStart = tenantDayStartInstant(addDaysToDateKey(clock.dateKey, -1), timeZone);
    const yEnd = new Date(yStart.getTime() + (now.getTime() - todayStart.getTime()));

    return runBoundedReadOnly(this.db, async (trx) => {
      const agg = await sql<Row>`
        SELECT
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${todayStart}), 0) AS today_total,
          COUNT(*) FILTER (WHERE created_at >= ${todayStart}) AS today_count,
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${todayStart} AND (payment_type = 'credit' OR payment_channel = 'credit')), 0) AS today_credit,
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${yStart} AND created_at <= ${yEnd}), 0) AS y_total
        FROM sales
        WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${yStart} AND created_at <= ${now}
      `.execute(trx);

      const returns = await sql<Row>`
        SELECT
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${todayStart}), 0) AS today_returns,
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${yStart} AND created_at <= ${yEnd}), 0) AS y_returns
        FROM return_documents
        WHERE tenant_id = ${tenantId} AND return_type = 'sale' AND created_at >= ${yStart} AND created_at <= ${now}
      `.execute(trx);

      const tender = await sql<Row>`
        WITH ts AS (
          SELECT id, paid_amount, payment_channel FROM sales
          WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${todayStart} AND created_at <= ${now}
        ), pr AS (${tenderRowsSql(tenantId)})
        SELECT channel, COALESCE(SUM(amount), 0) AS amount FROM pr GROUP BY channel
      `.execute(trx);

      const a = agg.rows[0] || {};
      const r = returns.rows[0] || {};
      const grossSales = num(a.today_total);
      const returnsTotal = num(r.today_returns);
      const invoiceCount = num(a.today_count);
      const byChannel = new Map<string, number>();
      for (const row of tender.rows) byChannel.set(String(row.channel), num(row.amount));

      return {
        netSales: grossSales - returnsTotal,
        grossSales,
        returnsTotal,
        invoiceCount,
        avgInvoice: invoiceCount > 0 ? grossSales / invoiceCount : 0,
        tender: {
          cash: byChannel.get('cash') || 0,
          card: byChannel.get('card') || 0,
          wallet: (byChannel.get('wallet') || 0) + (byChannel.get('instapay') || 0),
          credit: num(a.today_credit),
        },
        yesterdayNetSameTime: num(a.y_total) - num(r.y_returns),
      };
    });
  }

  async cashAndShift(tenantId: string): Promise<CashShiftData> {
    return runBoundedReadOnly(this.db, async (trx) => {
      const shifts = await sql<Row>`
        SELECT cs.id, cs.created_at, cs.opened_by, COALESCE(cs.opening_cash, 0) AS opening_cash,
               (SELECT u.username FROM users u WHERE u.id = cs.opened_by AND u.tenant_id = cs.tenant_id LIMIT 1) AS cashier_name
        FROM cashier_shifts cs
        WHERE cs.tenant_id = ${tenantId} AND cs.status = 'open'
        ORDER BY cs.id DESC
        LIMIT 3
      `.execute(trx);

      const openShifts: OpenShiftSnapshot[] = [];
      for (const shift of shifts.rows) {
        const openedAt = new Date(String(shift.created_at));
        const openerId = num(shift.opened_by);

        const tender = await sql<Row>`
          WITH ts AS (
            SELECT id, paid_amount, payment_channel FROM sales
            WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_by = ${openerId} AND created_at >= ${openedAt}
          ), pr AS (${tenderRowsSql(tenantId)})
          SELECT
            COALESCE(SUM(amount) FILTER (WHERE channel = 'cash'), 0) AS cash_sales,
            COALESCE(SUM(amount) FILTER (WHERE channel <> 'cash'), 0) AS electronic_sales
          FROM pr
        `.execute(trx);

        const refunds = await sql<Row>`
          SELECT COALESCE(SUM(total), 0) AS cash_refunds
          FROM return_documents
          WHERE tenant_id = ${tenantId} AND return_type = 'sale' AND created_by = ${openerId}
            AND created_at >= ${openedAt} AND COALESCE(refund_method, 'cash') = 'cash'
        `.execute(trx);

        const expenses = await sql<Row>`
          SELECT COALESCE(SUM(amount), 0) AS total
          FROM expenses
          WHERE tenant_id = ${tenantId} AND created_by = ${openerId} AND created_at >= ${openedAt}
            AND NULLIF(to_jsonb(expenses)->>'cancelled_at', '') IS NULL
            AND COALESCE(cash_source, 'cash_drawer') <> 'main_treasury'
        `.execute(trx);

        const openingCash = num(shift.opening_cash);
        const cashSales = num(tender.rows[0]?.cash_sales);
        const cashRefunds = num(refunds.rows[0]?.cash_refunds);
        const expensesTotal = num(expenses.rows[0]?.total);
        openShifts.push({
          shiftId: num(shift.id),
          cashierName: String(shift.cashier_name || `#${openerId}`),
          openedAt,
          openingCash,
          cashSales,
          electronicSales: num(tender.rows[0]?.electronic_sales),
          cashRefunds,
          expenses: expensesTotal,
          expectedDrawer: openingCash + cashSales - cashRefunds - expensesTotal,
        });
      }

      let lastClosed: CashShiftData['lastClosed'] = null;
      if (openShifts.length === 0) {
        const last = await sql<Row>`
          SELECT cs.id, cs.closed_at,
                 (SELECT u.username FROM users u WHERE u.id = cs.opened_by AND u.tenant_id = cs.tenant_id LIMIT 1) AS cashier_name
          FROM cashier_shifts cs
          WHERE cs.tenant_id = ${tenantId} AND cs.status <> 'open'
          ORDER BY cs.id DESC
          LIMIT 1
        `.execute(trx);
        const row = last.rows[0];
        if (row) {
          lastClosed = {
            shiftId: num(row.id),
            cashierName: String(row.cashier_name || '—'),
            closedAt: row.closed_at ? new Date(String(row.closed_at)) : null,
          };
        }
      }
      return { openShifts, lastClosed };
    });
  }

  async radarToday(
    tenantId: string,
    timeZone: string,
    discountAlertPct: number,
    now = new Date(),
  ): Promise<RadarTodayData> {
    const todayStart = tenantDayStartInstant(getLocalClock(now, timeZone).dateKey, timeZone);
    return runBoundedReadOnly(this.db, async (trx) => {
      const cancelled = await sql<Row>`
        SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS total
        FROM sales
        WHERE tenant_id = ${tenantId} AND status = 'cancelled' AND cancelled_at >= ${todayStart}
      `.execute(trx);

      const discounts = await sql<Row>`
        SELECT COUNT(*) AS n
        FROM sales
        WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${todayStart}
          AND discount > 0 AND subtotal > 0 AND discount * 100 >= ${discountAlertPct} * subtotal
      `.execute(trx);

      const returns = await sql<Row>`
        SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS total
        FROM return_documents
        WHERE tenant_id = ${tenantId} AND return_type = 'sale' AND created_at >= ${todayStart}
      `.execute(trx);

      // Event counts come from the outbox (distinct per event, regardless of how many chats got it).
      const events = await sql<Row>`
        SELECT event_type,
               COUNT(DISTINCT split_part(dedupe_key, ':chat:', 1)) AS n,
               COUNT(DISTINCT split_part(dedupe_key, ':chat:', 1)) FILTER (WHERE payload_json->>'isEdit' = 'true') AS edits
        FROM owner_alert_outbox
        WHERE tenant_id = ${tenantId} AND created_at >= ${todayStart}
          AND event_type IN ('manual_discount_above_pct', 'sale_below_cost', 'negative_stock_adjustment')
        GROUP BY event_type
      `.execute(trx);

      let editsCount = 0;
      let belowCostCount = 0;
      let stockAdjustmentCount = 0;
      for (const row of events.rows) {
        editsCount += num(row.edits);
        if (row.event_type === 'sale_below_cost') belowCostCount = num(row.n);
        if (row.event_type === 'negative_stock_adjustment') stockAdjustmentCount = num(row.n);
      }

      return {
        cancelledCount: num(cancelled.rows[0]?.n),
        cancelledTotal: num(cancelled.rows[0]?.total),
        discountOverLimitCount: num(discounts.rows[0]?.n),
        discountAlertPct,
        returnsCount: num(returns.rows[0]?.n),
        returnsTotal: num(returns.rows[0]?.total),
        editsCount,
        belowCostCount,
        stockAdjustmentCount,
      };
    });
  }

  async stockLow(tenantId: string): Promise<StockLowData> {
    return runBoundedReadOnly(this.db, async (trx) => {
      const total = await sql<Row>`
        SELECT COUNT(*) AS n FROM products
        WHERE tenant_id = ${tenantId} AND is_active = TRUE AND item_type = 'product'
          AND (stock_qty <= 0 OR (min_stock_qty > 0 AND stock_qty <= min_stock_qty))
      `.execute(trx);
      const items = await sql<Row>`
        SELECT name, stock_qty, min_stock_qty FROM products
        WHERE tenant_id = ${tenantId} AND is_active = TRUE AND item_type = 'product'
          AND (stock_qty <= 0 OR (min_stock_qty > 0 AND stock_qty <= min_stock_qty))
        ORDER BY (stock_qty - min_stock_qty) ASC, stock_qty ASC, id ASC
        LIMIT 10
      `.execute(trx);
      return {
        totalCount: num(total.rows[0]?.n),
        items: items.rows.map((r) => ({
          name: String(r.name || ''),
          stockQty: num(r.stock_qty),
          minStockQty: num(r.min_stock_qty),
        })),
      };
    });
  }

  async creditAndSuppliers(tenantId: string, timeZone: string, now = new Date()): Promise<CreditSuppliersData> {
    const todayKey = getLocalClock(now, timeZone).dateKey;
    const in7 = addDaysToDateKey(todayKey, 7);
    return runBoundedReadOnly(this.db, async (trx) => {
      const customers = await sql<Row>`
        SELECT COUNT(*) AS n, COALESCE(SUM(balance), 0) AS total
        FROM customers WHERE tenant_id = ${tenantId} AND is_active = TRUE AND balance > 0
      `.execute(trx);
      const top = await sql<Row>`
        SELECT name, balance FROM customers
        WHERE tenant_id = ${tenantId} AND is_active = TRUE AND balance > 0
        ORDER BY balance DESC, id ASC
        LIMIT 5
      `.execute(trx);
      const suppliers = await sql<Row>`
        SELECT
          COUNT(*) FILTER (WHERE due_date::date >= ${todayKey}::date) AS due_n,
          COALESCE(SUM(amount - paid_amount) FILTER (WHERE due_date::date >= ${todayKey}::date), 0) AS due_total,
          COALESCE(SUM(amount - paid_amount) FILTER (WHERE due_date::date < ${todayKey}::date), 0) AS overdue_total
        FROM supplier_payment_schedules
        WHERE tenant_id = ${tenantId} AND due_date::date <= ${in7}::date
          AND COALESCE(status, '') NOT IN ('paid', 'cancelled') AND amount - paid_amount > 0.0001
      `.execute(trx);
      return {
        customersTotal: num(customers.rows[0]?.total),
        customersCount: num(customers.rows[0]?.n),
        topCustomers: top.rows.map((r) => ({ name: String(r.name || ''), balance: num(r.balance) })),
        suppliersDue7dTotal: num(suppliers.rows[0]?.due_total),
        suppliersDue7dCount: num(suppliers.rows[0]?.due_n),
        suppliersOverdueTotal: num(suppliers.rows[0]?.overdue_total),
      };
    });
  }
}
