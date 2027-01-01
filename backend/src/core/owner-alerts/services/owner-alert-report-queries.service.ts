import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { tenantDayStartInstant } from '../../../common/utils/tenant-timezone.util';
import { addDaysToDateKey } from '../engines/owner-alert-schedule.engine';
import type { DailyDigestData, MorningBriefData, WeeklyPulseData } from '../engines/owner-alert-query.types';
import { num, runBoundedReadOnly, tenderRowsSql } from './owner-alert-sql.util';

type Row = Record<string, unknown>;

export interface OpenShiftActivity {
  shiftId: number;
  cashierName: string;
  openedAt: Date;
  lastSaleAt: Date | null;
}

/**
 * Read-only data for the scheduled reports and the two smart operational alerts. Same guarantees as the
 * instant queries: `SET TRANSACTION READ ONLY`, `statement_timeout = 2000ms`, tenant-scoped, bounded.
 * The scheduler calls these at most once per report per tenant per day (guarded by the outbox dedupe key).
 */
@Injectable()
export class OwnerAlertReportQueriesService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  /** `true` when at least one shift was opened since the tenant-local day started. */
  async hasShiftOpenedSince(tenantId: string, since: Date): Promise<boolean> {
    return runBoundedReadOnly(this.db, async (trx) => {
      const res = await sql<Row>`
        SELECT 1 AS present FROM cashier_shifts
        WHERE tenant_id = ${tenantId} AND created_at >= ${since}
        LIMIT 1
      `.execute(trx);
      return res.rows.length > 0;
    });
  }

  async openShiftActivity(tenantId: string, now = new Date()): Promise<OpenShiftActivity[]> {
    return runBoundedReadOnly(this.db, async (trx) => {
      const res = await sql<Row>`
        SELECT cs.id, cs.created_at,
               (SELECT u.username FROM users u WHERE u.id = cs.opened_by AND u.tenant_id = cs.tenant_id LIMIT 1) AS cashier_name,
               (SELECT MAX(s.created_at) FROM sales s
                 WHERE s.tenant_id = cs.tenant_id AND s.status = 'posted'
                   AND s.created_at >= cs.created_at AND s.created_at <= ${now}) AS last_sale_at
        FROM cashier_shifts cs
        WHERE cs.tenant_id = ${tenantId} AND cs.status = 'open' AND cs.created_at <= ${now}
        ORDER BY cs.id DESC
        LIMIT 5
      `.execute(trx);
      return res.rows.map((r) => ({
        shiftId: num(r.id),
        cashierName: String(r.cashier_name || '—'),
        openedAt: new Date(String(r.created_at)),
        lastSaleAt: r.last_sale_at ? new Date(String(r.last_sale_at)) : null,
      }));
    });
  }

  async dailyDigest(tenantId: string, timeZone: string, dateKey: string, now: Date): Promise<DailyDigestData> {
    const start = tenantDayStartInstant(dateKey, timeZone);
    const yStart = tenantDayStartInstant(addDaysToDateKey(dateKey, -1), timeZone);

    return runBoundedReadOnly(this.db, async (trx) => {
      const sales = await sql<Row>`
        SELECT
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${start}), 0) AS today_total,
          COALESCE(SUM(total) FILTER (WHERE created_at < ${start}), 0) AS y_total,
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${start} AND (payment_type = 'credit' OR payment_channel = 'credit')), 0) AS credit_total
        FROM sales
        WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${yStart} AND created_at <= ${now}
      `.execute(trx);

      const returns = await sql<Row>`
        SELECT
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${start}), 0) AS today_returns,
          COALESCE(SUM(total) FILTER (WHERE created_at < ${start}), 0) AS y_returns,
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${start} AND COALESCE(refund_method, 'cash') = 'cash'), 0) AS today_cash_refunds
        FROM return_documents
        WHERE tenant_id = ${tenantId} AND return_type = 'sale' AND created_at >= ${yStart} AND created_at <= ${now}
      `.execute(trx);

      const tender = await sql<Row>`
        WITH ts AS (
          SELECT id, paid_amount, payment_channel FROM sales
          WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${start} AND created_at <= ${now}
        ), pr AS (${tenderRowsSql(tenantId)})
        SELECT channel, COALESCE(SUM(amount), 0) AS amount FROM pr GROUP BY channel
      `.execute(trx);

      const expenses = await sql<Row>`
        SELECT COALESCE(SUM(amount), 0) AS total,
               COALESCE(SUM(amount) FILTER (WHERE COALESCE(cash_source, 'cash_drawer') = 'cash_drawer'), 0) AS drawer_total
        FROM expenses
        WHERE tenant_id = ${tenantId} AND created_at >= ${start} AND created_at <= ${now}
          AND NULLIF(to_jsonb(expenses)->>'cancelled_at', '') IS NULL
      `.execute(trx);

      const margin = await sql<Row>`
        SELECT COALESCE(SUM(COALESCE(si.net_line_total, si.line_total)), 0) AS revenue,
               COALESCE(SUM(si.qty * COALESCE(si.cost_price, 0)), 0) AS cogs
        FROM sale_items si
        INNER JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
        WHERE s.tenant_id = ${tenantId} AND s.status = 'posted' AND s.created_at >= ${start} AND s.created_at <= ${now}
      `.execute(trx);

      const top = await sql<Row>`
        SELECT si.product_name AS name, SUM(si.qty) AS qty, SUM(COALESCE(si.net_line_total, si.line_total)) AS revenue
        FROM sale_items si
        INNER JOIN sales s ON s.id = si.sale_id AND s.tenant_id = si.tenant_id
        WHERE s.tenant_id = ${tenantId} AND s.status = 'posted' AND s.created_at >= ${start} AND s.created_at <= ${now}
        GROUP BY si.product_id, si.product_name
        ORDER BY revenue DESC
        LIMIT 3
      `.execute(trx);

      const shifts = await sql<Row>`
        SELECT COUNT(*) AS n,
               COALESCE(SUM(variance), 0) AS variance_total,
               COALESCE(SUM(variance) FILTER (WHERE variance < 0), 0) AS shortage,
               COALESCE(SUM(variance) FILTER (WHERE variance > 0), 0) AS overage
        FROM cashier_shifts
        WHERE tenant_id = ${tenantId} AND status <> 'open' AND closed_at >= ${start} AND closed_at <= ${now}
      `.execute(trx);

      const overdueCutoff = new Date(now.getTime() - 4 * 3_600_000);
      const hasTransfersRes = await sql<{
        reg: string | null;
      }>`SELECT to_regclass('stock_transfers')::text AS reg`.execute(trx);
      const transfersAgg = hasTransfersRes.rows[0]?.reg
        ? await sql<Row>`
            SELECT
              COUNT(DISTINCT t.id) FILTER (WHERE t.created_at >= ${start} AND t.created_at <= ${now} AND COALESCE(t.status, '') <> 'cancelled') AS today_count,
              COALESCE(SUM(ti.qty) FILTER (WHERE t.created_at >= ${start} AND t.created_at <= ${now} AND COALESCE(t.status, '') <> 'cancelled'), 0) AS today_qty,
              COUNT(DISTINCT t.id) FILTER (WHERE t.status = 'sent' AND t.created_at <= ${overdueCutoff}) AS overdue_in_transit
            FROM stock_transfers t
            LEFT JOIN stock_transfer_items ti ON ti.transfer_id = t.id AND ti.tenant_id = t.tenant_id
            WHERE t.tenant_id = ${tenantId}
              AND (
                (t.created_at >= ${start} AND t.created_at <= ${now} AND COALESCE(t.status, '') <> 'cancelled')
                OR (t.status = 'sent' AND t.created_at <= ${overdueCutoff})
              )
          `.execute(trx)
        : { rows: [] as Row[] };

      const overdueDeferredVanCounts = await this.queryOverdueDeferredVanCounts(trx, tenantId, now);

      const byChannel = new Map<string, number>();
      for (const row of tender.rows) byChannel.set(String(row.channel), num(row.amount));
      const s = sales.rows[0] || {};
      const r = returns.rows[0] || {};
      const m = margin.rows[0] || {};
      const e = expenses.rows[0] || {};
      const cash = byChannel.get('cash') || 0;
      const revenue = num(m.revenue);
      const cogs = num(m.cogs);

      return {
        dateKey,
        netSales: num(s.today_total) - num(r.today_returns),
        yesterdayNetSales: num(s.y_total) - num(r.y_returns),
        tender: {
          cash,
          card: byChannel.get('card') || 0,
          wallet: (byChannel.get('wallet') || 0) + (byChannel.get('instapay') || 0),
          credit: num(s.credit_total),
        },
        expensesTotal: num(e.total),
        netCashIn: cash - num(r.today_cash_refunds) - num(e.drawer_total),
        estimatedMarginPct: cogs > 0 && revenue > 0 ? ((revenue - cogs) / revenue) * 100 : null,
        topItems: top.rows.map((row) => ({
          name: String(row.name || ''),
          qty: num(row.qty),
          revenue: num(row.revenue),
        })),
        shiftsClosedCount: num(shifts.rows[0]?.n),
        shiftVarianceTotal: num(shifts.rows[0]?.variance_total),
        shiftShortageTotal: Math.abs(num(shifts.rows[0]?.shortage)),
        shiftOverageTotal: num(shifts.rows[0]?.overage),
        transfersTodayCount: num(transfersAgg.rows[0]?.today_count),
        transfersTodayTotalQty: num(transfersAgg.rows[0]?.today_qty),
        overdueInTransitCount: num(transfersAgg.rows[0]?.overdue_in_transit),
        overdueDeferredVanCounts,
      };
    });
  }

  async morningBrief(
    tenantId: string,
    timeZone: string,
    dateKey: string,
    now: Date = new Date(),
  ): Promise<MorningBriefData> {
    const todayStart = tenantDayStartInstant(dateKey, timeZone);
    const yStart = tenantDayStartInstant(addDaysToDateKey(dateKey, -1), timeZone);
    const in2 = addDaysToDateKey(dateKey, 2);

    return runBoundedReadOnly(this.db, async (trx) => {
      const suppliers = await sql<Row>`
        SELECT
          COUNT(*) FILTER (WHERE due_date::date = ${dateKey}::date) AS today_n,
          COALESCE(SUM(amount - paid_amount) FILTER (WHERE due_date::date = ${dateKey}::date), 0) AS today_total,
          COUNT(*) FILTER (WHERE due_date::date > ${dateKey}::date) AS soon_n,
          COALESCE(SUM(amount - paid_amount) FILTER (WHERE due_date::date > ${dateKey}::date), 0) AS soon_total,
          COUNT(*) FILTER (WHERE due_date::date < ${dateKey}::date) AS late_n,
          COALESCE(SUM(amount - paid_amount) FILTER (WHERE due_date::date < ${dateKey}::date), 0) AS late_total
        FROM supplier_payment_schedules
        WHERE tenant_id = ${tenantId} AND due_date::date <= ${in2}::date
          AND COALESCE(status, '') NOT IN ('paid', 'cancelled') AND amount - paid_amount > 0.0001
      `.execute(trx);

      const customers = await sql<Row>`
        SELECT COUNT(*) AS n, COALESCE(SUM(balance), 0) AS total
        FROM customers WHERE tenant_id = ${tenantId} AND is_active = TRUE AND balance > 0
      `.execute(trx);
      const topCustomers = await sql<Row>`
        SELECT name, balance FROM customers
        WHERE tenant_id = ${tenantId} AND is_active = TRUE AND balance > 0
        ORDER BY balance DESC, id ASC
        LIMIT 5
      `.execute(trx);

      const outCount = await sql<Row>`
        SELECT COUNT(DISTINCT sm.product_id) AS n
        FROM stock_movements sm
        INNER JOIN products p ON p.id = sm.product_id AND p.tenant_id = sm.tenant_id
        WHERE sm.tenant_id = ${tenantId} AND sm.created_at >= ${yStart} AND sm.created_at < ${todayStart}
          AND sm.before_qty > 0 AND sm.after_qty <= 0 AND p.stock_qty <= 0 AND p.is_active = TRUE
      `.execute(trx);
      const outNames = await sql<Row>`
        SELECT p.name AS name, MAX(sm.created_at) AS last_at
        FROM stock_movements sm
        INNER JOIN products p ON p.id = sm.product_id AND p.tenant_id = sm.tenant_id
        WHERE sm.tenant_id = ${tenantId} AND sm.created_at >= ${yStart} AND sm.created_at < ${todayStart}
          AND sm.before_qty > 0 AND sm.after_qty <= 0 AND p.stock_qty <= 0 AND p.is_active = TRUE
        GROUP BY p.id, p.name
        ORDER BY last_at DESC
        LIMIT 10
      `.execute(trx);

      const overdueDeferredVanCounts = await this.queryOverdueDeferredVanCounts(trx, tenantId, now);
      const sup = suppliers.rows[0] || {};
      return {
        dateKey,
        suppliersDueToday: { count: num(sup.today_n), total: num(sup.today_total) },
        suppliersDue48h: { count: num(sup.soon_n), total: num(sup.soon_total) },
        suppliersOverdue: { count: num(sup.late_n), total: num(sup.late_total) },
        overdueCustomers: {
          count: num(customers.rows[0]?.n),
          total: num(customers.rows[0]?.total),
          top: topCustomers.rows.map((r) => ({ name: String(r.name || ''), balance: num(r.balance) })),
        },
        outOfStockYesterday: {
          totalCount: num(outCount.rows[0]?.n),
          names: outNames.rows.map((r) => String(r.name || '')),
        },
        overdueDeferredVanCounts,
      };
    });
  }

  private async queryOverdueDeferredVanCounts(
    trx: Kysely<Database>,
    tenantId: string,
    now: Date,
  ): Promise<{
    count: number;
    thresholdDays: number;
    reps: Array<{ repName: string; ageDays: number; tripId: number }>;
  }> {
    const empty = { count: 0, thresholdDays: 2, reps: [] };
    const hasColRes = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'van_sales_trips'
          AND column_name = 'stock_count_deferred_at'
      ) AS exists
    `
      .execute(trx)
      .catch(() => ({ rows: [{ exists: false }] }));
    if (hasColRes.rows[0]?.exists !== true) return empty;

    const settingRow = await sql<{ value: string | null }>`
      SELECT value FROM settings
      WHERE tenant_id = ${tenantId} AND key = 'van_deferred_count_alert_days'
      LIMIT 1
    `
      .execute(trx)
      .catch(() => ({ rows: [] as Array<{ value: string | null }> }));
    const parsedDays = Number(settingRow.rows[0]?.value);
    const thresholdDays = Number.isFinite(parsedDays) && parsedDays >= 1 ? Math.min(30, Math.floor(parsedDays)) : 2;
    const cutoff = new Date(now.getTime() - thresholdDays * 86_400_000);

    const rowsRes = await sql<{ trip_id: number; rep_name: string; deferred_at: Date | string }>`
      SELECT DISTINCT ON (t.rep_id)
        t.id AS trip_id,
        COALESCE(dr.name, CONCAT('مندوب #', t.rep_id)) AS rep_name,
        t.stock_count_deferred_at AS deferred_at
      FROM van_sales_trips t
      LEFT JOIN delivery_representatives dr
        ON dr.id = t.rep_id AND dr.tenant_id = t.tenant_id
      WHERE t.tenant_id = ${tenantId}
        AND t.stock_count_deferred_at IS NOT NULL
        AND t.stock_count_resolved_at IS NULL
        AND t.stock_count_deferred_at <= ${cutoff}
      ORDER BY t.rep_id, t.stock_count_deferred_at ASC
    `
      .execute(trx)
      .catch(() => ({ rows: [] as Array<{ trip_id: number; rep_name: string; deferred_at: Date | string }> }));

    const nowMs = now.getTime();
    const reps = rowsRes.rows
      .map((r) => {
        const ms = new Date(r.deferred_at).getTime();
        const ageDays = Number.isFinite(ms)
          ? Math.max(thresholdDays, Math.floor((nowMs - ms) / 86_400_000))
          : thresholdDays;
        return {
          tripId: Number(r.trip_id),
          repName: String(r.rep_name || ''),
          ageDays,
        };
      })
      .sort((a, b) => b.ageDays - a.ageDays || a.tripId - b.tripId);

    return {
      count: reps.length,
      thresholdDays,
      reps: reps.slice(0, 10),
    };
  }

  async weeklyPulse(tenantId: string, timeZone: string, toDateKey: string, now: Date): Promise<WeeklyPulseData> {
    const fromDateKey = addDaysToDateKey(toDateKey, -6);
    const prevFromKey = addDaysToDateKey(toDateKey, -13);
    const weekStart = tenantDayStartInstant(fromDateKey, timeZone);
    const prevStart = tenantDayStartInstant(prevFromKey, timeZone);

    return runBoundedReadOnly(this.db, async (trx) => {
      const daily = await sql<Row>`
        SELECT to_char(created_at AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day, COALESCE(SUM(total), 0) AS total
        FROM sales
        WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${prevStart} AND created_at <= ${now}
        GROUP BY 1
        LIMIT 20
      `.execute(trx);

      const returns = await sql<Row>`
        SELECT
          COALESCE(SUM(total) FILTER (WHERE created_at >= ${weekStart}), 0) AS week_returns,
          COALESCE(SUM(total) FILTER (WHERE created_at < ${weekStart}), 0) AS prev_returns
        FROM return_documents
        WHERE tenant_id = ${tenantId} AND return_type = 'sale' AND created_at >= ${prevStart} AND created_at <= ${now}
      `.execute(trx);

      const discounts = await sql<Row>`
        SELECT COALESCE(SUM(discount), 0) AS total FROM sales
        WHERE tenant_id = ${tenantId} AND status = 'posted' AND created_at >= ${weekStart} AND created_at <= ${now}
      `.execute(trx);

      const cashier = await sql<Row>`
        SELECT s.created_by AS user_id, COALESCE(SUM(s.total), 0) AS total,
               (SELECT u.username FROM users u WHERE u.id = s.created_by AND u.tenant_id = s.tenant_id LIMIT 1) AS name
        FROM sales s
        WHERE s.tenant_id = ${tenantId} AND s.status = 'posted' AND s.created_by IS NOT NULL
          AND s.created_at >= ${weekStart} AND s.created_at <= ${now}
        GROUP BY s.created_by, s.tenant_id
        ORDER BY total DESC
        LIMIT 1
      `.execute(trx);

      const perDay = new Map<string, number>();
      for (const row of daily.rows) perDay.set(String(row.day), num(row.total));
      const weekDays: Array<{ dateKey: string; total: number }> = [];
      for (let i = 0; i < 7; i += 1) {
        const key = addDaysToDateKey(fromDateKey, i);
        weekDays.push({ dateKey: key, total: perDay.get(key) || 0 });
      }
      let prevTotal = 0;
      for (let i = 0; i < 7; i += 1) prevTotal += perDay.get(addDaysToDateKey(prevFromKey, i)) || 0;
      const weekGross = weekDays.reduce((sum, d) => sum + d.total, 0);
      const weekReturns = num(returns.rows[0]?.week_returns);
      const best = weekDays.reduce((a, b) => (b.total > a.total ? b : a), weekDays[0]);
      const worst = weekDays.reduce((a, b) => (b.total < a.total ? b : a), weekDays[0]);
      const c = cashier.rows[0];

      return {
        fromDateKey,
        toDateKey,
        weekTotal: weekGross - weekReturns,
        previousWeekTotal: prevTotal - num(returns.rows[0]?.prev_returns),
        bestDay: weekGross > 0 ? best : null,
        worstDay: weekGross > 0 ? worst : null,
        topCashier: c ? { name: String(c.name || `#${num(c.user_id)}`), total: num(c.total) } : null,
        discountsTotal: num(discounts.rows[0]?.total),
        returnsTotal: weekReturns,
      };
    });
  }
}
