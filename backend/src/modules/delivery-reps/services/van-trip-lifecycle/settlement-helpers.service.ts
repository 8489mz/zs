import { Injectable } from '@nestjs/common';
import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { requireMainTreasuryAccountId } from '../../../../common/utils/main-treasury-account.util';
import { recordTreasuryTransaction } from '../../../../common/utils/treasury-transaction-writer';
import { bucketTripCashByDay, cashPortionOfSale, type DayBucket } from '../../van-settlement-split.engine';
import { roundMoney, type MoneyDigits } from '../../../accounting/engines/money-minor-units.engine';

/**
 * Resolves the branchId for trip settlement from the van location first,
 * falling back to the trip's source warehouse location when the fleet vehicle
 * was created without a branch binding.
 */
export async function resolveSettlementBranchId(
  queryable: any,
  tenantId: string,
  vanLocationId: number,
  sourceWarehouseId: number,
): Promise<number | null> {
  const vanLocRow = await queryable
    .selectFrom('stock_locations')
    .select(['branch_id'])
    .where('id', '=', vanLocationId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (vanLocRow?.branch_id) return Number(vanLocRow.branch_id);
  if (sourceWarehouseId > 0) {
    const srcLocRow = await queryable
      .selectFrom('stock_locations')
      .select(['branch_id'])
      .where('id', '=', sourceWarehouseId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (srcLocRow?.branch_id) return Number(srcLocRow.branch_id);
  }
  return null;
}

/**
 * Ordinary (/returns) cash refunds sourced from rep custody on an
 * open trip: the returns writer deducts the custody part from
 * trip cash_collected and writes NO treasury row for it (only the
 * drawer remainder above the custody cap gets one), so a stored
 * cash allocation minus the document's treasury refund rows is
 * exactly the custody part. Those refunds reduce the rep's
 * per-day due exactly like approved field cash refunds;
 * drawer-sourced ordinary refunds (treasury row covers the whole
 * cash allocation, including every pre-fix document) never enter
 * the buckets, so the same money is never deducted twice.
 * Minimal schemas without the linkage tables/columns return [].
 */
export async function loadOrdinaryCustodyRefundRows(
  queryable: any,
  tenantId: string,
  scope: { tripId?: number; repId?: number; businessDay?: string; timezone?: string },
  bookDigits: MoneyDigits,
): Promise<Array<{ id: number; repId: number; createdAt: Date | string; cashAmount: number }>> {
  try {
    const regs = await sql<{ rd: string | null; tt: string | null; vt: string | null }>`
      select to_regclass('public.return_documents')::text as rd,
             to_regclass('public.treasury_transactions')::text as tt,
             to_regclass('public.van_sales_trips')::text as vt`.execute(queryable);
    const reg = regs.rows?.[0];
    if (!reg?.rd || !reg?.tt || !reg?.vt) return [];
    const cols = await sql<{ n: string }>`
      select count(*)::text as n from information_schema.columns
      where table_schema = 'public'
        and ((table_name = 'return_documents' and column_name = 'refund_allocations')
          or (table_name = 'treasury_transactions' and column_name = 'return_document_id'))`.execute(queryable);
    if (Number(cols.rows?.[0]?.n || 0) < 2) return [];
    const result = await sql<{
      id: string | number;
      rep_id: string | number;
      created_at: Date | string;
      refund_allocations: unknown;
      treasury_refund: string | number | null;
    }>`
      select rd.id, vt.rep_id, rd.created_at, rd.refund_allocations,
        coalesce((
          select sum(abs(tt.amount)) from treasury_transactions tt
          where tt.tenant_id = rd.tenant_id
            and tt.return_document_id = rd.id
            and tt.txn_type = 'sale_return_refund'
            and tt.amount < 0
        ), 0) as treasury_refund
      from return_documents rd
      inner join sales s
        on s.id = rd.invoice_id and s.tenant_id = rd.tenant_id
      inner join van_sales_trips vt
        on vt.id = nullif(to_jsonb(s)->>'van_trip_id', '')::bigint
       and vt.tenant_id = s.tenant_id
      where rd.tenant_id = ${tenantId}
        and rd.return_type = 'sale'
        and rd.settlement_mode = 'refund'
        and (${scope.tripId ?? null}::bigint is null or vt.id = ${scope.tripId ?? null})
        and (${scope.repId ?? null}::bigint is null
          or (nullif(to_jsonb(s)->>'delivery_rep_id', '')::bigint = ${scope.repId ?? null}
              and vt.status <> 'settled'))
        and (${scope.businessDay ?? null}::date is null
          or (rd.created_at at time zone ${scope.timezone ?? 'Africa/Cairo'})::date = ${scope.businessDay ?? null}::date)
      order by rd.created_at asc, rd.id asc`.execute(queryable);
    const rows: Array<{ id: number; repId: number; createdAt: Date | string; cashAmount: number }> = [];
    for (const row of result.rows || []) {
      const parsed: unknown =
        typeof row.refund_allocations === 'string' ? JSON.parse(row.refund_allocations) : row.refund_allocations;
      if (!Array.isArray(parsed)) continue;
      const cashAllocated = parsed
        .filter((entry: any) => entry && entry.tender === 'cash')
        .reduce((sum: number, entry: any) => sum + Number(entry.amount || 0), 0);
      const custodyPart = roundMoney(Math.max(0, cashAllocated - Number(row.treasury_refund || 0)), bookDigits);
      if (custodyPart > 0) {
        rows.push({
          id: Number(row.id),
          repId: Number(row.rep_id || 0),
          createdAt: row.created_at,
          cashAmount: custodyPart,
        });
      }
    }
    return rows;
  } catch {
    return [];
  }
}

@Injectable()
export class SettlementHelpersService {
  constructor() {}

  /**
   * INV-VAN-DAILY-SPLIT-SETTLEMENT: the trip's cash movements
   * bucketed by tenant day, from the rows the caller locks (F3) —
   * never from an unlocked read. Cash portions follow the same
   * accumulation rules as the trip aggregates: cash sale = total,
   * split = total - credit leg, collection = amount, cash refund =
   * -amount. The caller passes its own queryable (the settle
   * transaction handle, or the pool for a read).
   */
  async computeTripDayBuckets(
    queryable: any,
    tenantId: string,
    tripId: number,
    timezone: string,
    bookDigits: MoneyDigits,
  ): Promise<DayBucket[]> {
    const sales = await queryable
      .selectFrom('sales')
      .select(['id', 'created_at', 'total', 'payment_type', 'payment_channel'])
      .where('van_trip_id', '=', tripId)
      .where('tenant_id', '=', tenantId)
      .where((eb: any) => eb.or([eb('status', 'is', null), eb('status', 'not in', ['cancelled', 'voided'])]))
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const splitIds = (sales as Array<Record<string, unknown>>)
      .filter(
        (s) =>
          String(s.payment_type || '').toLowerCase() === 'split' ||
          String(s.payment_channel || '').toLowerCase() === 'mixed',
      )
      .map((s) => Number(s.id));
    const creditOwedBySale = new Map<number, number>();
    const cashPaymentsBySale = new Map<number, number>();
    if (splitIds.length > 0) {
      const [ledgerRows, splitPaymentRows] = await Promise.all([
        queryable
          .selectFrom('customer_ledger')
          .select(['reference_id', sql<number>`cast(coalesce(sum(amount), 0) as numeric)`.as('creditOwed')])
          .where('tenant_id', '=', tenantId)
          .where('reference_type', '=', 'sale')
          .where('entry_type', '=', 'sale_credit')
          .where('reference_id', 'in', splitIds)
          .groupBy('reference_id')
          .execute(),
        queryable
          .selectFrom('sale_payments')
          .select([
            'sale_id',
            sql<number>`cast(coalesce(sum(case when payment_channel = 'cash' then amount else 0 end), 0) as numeric)`.as(
              'cashPaid',
            ),
            sql<number>`count(*)::int`.as('paymentRows'),
          ])
          .where('tenant_id', '=', tenantId)
          .where('sale_id', 'in', splitIds)
          .groupBy('sale_id')
          .execute(),
      ]);
      for (const r of ledgerRows as Array<{ reference_id: unknown; creditOwed: unknown }>) {
        creditOwedBySale.set(Number(r.reference_id), Number(r.creditOwed || 0));
      }
      for (const r of splitPaymentRows as Array<{ sale_id: unknown; cashPaid: unknown; paymentRows: unknown }>) {
        if (Number(r.paymentRows || 0) > 0) {
          cashPaymentsBySale.set(Number(r.sale_id), Number(r.cashPaid || 0));
        }
      }
    }
    // INV-VAN-DAILY-DUE-LATE-DISCOUNT: a late discount's cash part
    // already left the rep's custody (cash_collected was reduced),
    // so the per-day due must subtract it from its sale's day —
    // otherwise dues (105+200) exceed expected cash (255) by the
    // discount (50) and settlement invents a surplus.
    // Probe first: a missing table in a lean schema must not abort
    // the settlement transaction (a caught query error still leaves
    // Postgres in aborted-transaction state).
    let lateDiscountTableExists = false;
    try {
      const lateDiscountTable = await sql<{ reg: string | null }>`
        SELECT to_regclass('public.van_late_discounts')::text AS reg
      `.execute(queryable);
      lateDiscountTableExists = Boolean(lateDiscountTable.rows[0]?.reg);
    } catch {
      // Recording-mock queryables cannot execute raw sql; on real
      // Postgres to_regclass never errors, it returns null.
      lateDiscountTableExists = false;
    }
    const lateDiscountRows = lateDiscountTableExists
      ? await queryable
          .selectFrom('van_late_discounts')
          .select(['sale_id', sql<number>`cast(coalesce(sum(cash_amount), 0) as numeric)`.as('cashAmount')])
          .where('tenant_id', '=', tenantId)
          .where('van_trip_id', '=', tripId)
          .groupBy('sale_id')
          .execute()
      : [];
    const lateDiscountCashBySale = new Map<number, number>();
    for (const r of lateDiscountRows as Array<{ sale_id: unknown; cashAmount: unknown }>) {
      lateDiscountCashBySale.set(Number(r.sale_id), Number(r.cashAmount || 0));
    }
    const ordinaryCustodyRefunds = await loadOrdinaryCustodyRefundRows(queryable, tenantId, { tripId }, bookDigits);
    const [payments, refunds, expenses] = await Promise.all([
      queryable
        .selectFrom('customer_payments')
        .select([
          'id',
          'created_at',
          'amount',
          sql<string | null>`coalesce(payment_channel, 'cash')`.as('payment_channel'),
        ])
        .where('van_trip_id', '=', tripId)
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      queryable
        .selectFrom('van_field_returns')
        .select(['id', 'created_at', 'total_amount'])
        .where('trip_id', '=', tripId)
        .where('tenant_id', '=', tenantId)
        .where('refund_method', '=', 'cash')
        .where('status', '=', 'approved')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      queryable
        .selectFrom('van_trip_expenses')
        .select(['id', 'created_at', 'amount'])
        .where('trip_id', '=', tripId)
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ]);
    const rows: Array<{
      kind: 'sale' | 'collection' | 'refund' | 'expense';
      id: number;
      createdAt: Date | string;
      cashAmount: number;
    }> = [];
    for (const s of sales as Array<Record<string, unknown>>) {
      const sid = Number(s.id);
      rows.push({
        kind: 'sale',
        id: sid,
        createdAt: s.created_at as Date | string,
        cashAmount: Math.max(
          0,
          cashPortionOfSale(
            {
              paymentType: String(s.payment_type || ''),
              paymentChannel: String(s.payment_channel || ''),
              total: Number(s.total || 0),
              creditOwed: creditOwedBySale.get(sid) || 0,
              cashPaymentsTotal: cashPaymentsBySale.has(sid) ? cashPaymentsBySale.get(sid)! : null,
            },
            bookDigits,
          ) - (lateDiscountCashBySale.get(sid) || 0),
        ),
      });
    }
    for (const p of payments as Array<Record<string, unknown>>) {
      const ch = String(p.payment_channel || 'cash')
        .trim()
        .toLowerCase();
      if (ch !== 'cash') continue;
      rows.push({
        kind: 'collection',
        id: Number(p.id),
        createdAt: p.created_at as Date | string,
        cashAmount: Number(p.amount || 0),
      });
    }
    for (const r of refunds as Array<Record<string, unknown>>) {
      rows.push({
        kind: 'refund',
        id: Number(r.id),
        createdAt: r.created_at as Date | string,
        cashAmount: Number(r.total_amount || 0),
      });
    }
    for (const r of ordinaryCustodyRefunds) {
      rows.push({ kind: 'refund', id: r.id, createdAt: r.createdAt, cashAmount: r.cashAmount });
    }
    for (const e of expenses as Array<Record<string, unknown>>) {
      const amt = Number(e.amount || 0);
      if (!(amt > 0)) continue;
      rows.push({
        kind: 'expense',
        id: Number(e.id),
        createdAt: e.created_at as Date | string,
        cashAmount: amt,
      });
    }
    rows.sort((a, b) => {
      const ta = new Date(a.createdAt).getTime();
      const tb = new Date(b.createdAt).getTime();
      return ta - tb || a.id - b.id;
    });
    return bucketTripCashByDay(rows, timezone, bookDigits);
  }

  /**
   * INV-REP-CASH-REMITTANCE-SHIFT: links a settled trip's counted cash
   * to the receiving shift with a single treasury row — no GL journal.
   * The rep's custody is discharged by the same transaction that
   * posts the settlement journal and marks the trip settled, so the
   * row, the journal, and the custody release commit or roll back
   * together; there is no separate custody balance to update. The
   * receiving shift is the settle actor's own open shift on the
   * branch (the PIN supervisor / admin settler is the person the rep
   * hands the cash to); with no actor, the branch's latest open shift
   * receives it — the same branch-only fallback granularity the
   * cross-shift cancel refund uses. No open shift on the branch fails
   * closed: cash with no drawer must not settle. The deterministic
   * request key (one per trip, scoped by the partial unique index on
   * drawer rows) makes a retried handover collide instead of
   * doubling the shift's expected cash. The note carries 'مندوب' so
   * the drawer listing classifies the row as a delivery receipt, as
   * it does for every other rep handover row operators record.
   */
  async insertRepCashRemittanceRow(
    trx: any,
    params: {
      tenantId: string;
      accountId: string;
      tripId: number;
      repName: string;
      amount: number;
      branchId: number | null;
      actorUserId: number;
      createdBy: number | null;
      // INV-VAN-DAILY-SPLIT-SETTLEMENT: the tenant day this handover
      // belongs to. With it the row carries the per-day request key
      // 'rep-remittance:trip:{id}:day:{YYYY-MM-DD}' (same partial
      // unique index, so a retried day collides instead of doubling);
      // without it the legacy per-trip key is kept.
      businessDay?: string;
      // INV-VAN-SETTLE-CASH-DESTINATION: explicit settlement destination.
      // 'main_treasury' posts directly to Safe 1111 (never touches POS drawer shifts);
      // 'own_shift' requires the actor's OWN open shift (never falls back to another cashier);
      // omitted preserves legacy behavior for driver-portal and existing callers.
      cashDestination?: 'main_treasury' | 'own_shift';
    },
  ): Promise<void> {
    const { tenantId, accountId, tripId, amount, branchId, cashDestination } = params;
    type ShiftRow = { id: number; branch_id: number | null; location_id: number | null };
    let shift: ShiftRow | undefined;
    const applyBranchFilter = (qb: any) => (branchId == null ? qb : qb.where('branch_id', '=', branchId));

    const requestKey = params.businessDay
      ? `rep-remittance:trip:${tripId}:day:${params.businessDay}`
      : `rep-remittance:trip:${tripId}`;
    const note = params.businessDay
      ? `توريد نقدية مندوب ${params.repName} - رحلة #${tripId} — يوم ${params.businessDay}`
      : `توريد نقدية مندوب ${params.repName} - رحلة #${tripId}`;

    if (cashDestination !== 'main_treasury') {
      if (params.actorUserId > 0) {
        shift = await applyBranchFilter(
          trx
            .selectFrom('cashier_shifts')
            .select(['id', 'branch_id', 'location_id'])
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'open')
            .where('opened_by', '=', params.actorUserId),
        )
          .orderBy('id', 'desc')
          .forUpdate()
          .executeTakeFirst();
      }
      // Only legacy callers (cashDestination omitted) fall back to another cashier's open shift.
      if (!shift && cashDestination !== 'own_shift') {
        shift = await applyBranchFilter(
          trx
            .selectFrom('cashier_shifts')
            .select(['id', 'branch_id', 'location_id'])
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'open'),
        )
          .orderBy('id', 'desc')
          .forUpdate()
          .executeTakeFirst();
      }
    }

    if (!shift) {
      let allowDirectTreasuryRemittance = cashDestination === 'main_treasury';
      let directChartAccountId: number | undefined;
      if (cashDestination === 'main_treasury') {
        directChartAccountId = await requireMainTreasuryAccountId(trx, tenantId);
      } else if (cashDestination !== 'own_shift' && typeof trx?.executeQuery === 'function') {
        const tablesRes = await sql<{ tenants_tbl: string | null; overrides_tbl: string | null }>`
          select
            to_regclass('public.tenants')::text as tenants_tbl,
            to_regclass('public.tenant_feature_overrides')::text as overrides_tbl
        `.execute(trx);
        const hasTenants = Boolean(tablesRes.rows?.[0]?.tenants_tbl);
        if (hasTenants) {
          const tenantRow = await sql<{ activity_type: string | null }>`
            select to_jsonb(t)->>'activity_type' as activity_type
            from tenants t
            where t.id = ${tenantId}
            limit 1
          `.execute(trx);
          const activityType = String(tenantRow.rows?.[0]?.activity_type || '').trim();
          if (activityType === 'wholesale_van') {
            let cashDrawerExplicitlyHidden = false;
            if (tablesRes.rows?.[0]?.overrides_tbl) {
              const ov = await sql<{ granted: boolean }>`
                select granted
                from tenant_feature_overrides
                where tenant_id = ${tenantId} and feature_code = 'cashDrawer'
                limit 1
              `.execute(trx);
              cashDrawerExplicitlyHidden = ov.rows?.[0]?.granted === false;
            }
            if (cashDrawerExplicitlyHidden) {
              allowDirectTreasuryRemittance = true;
            }
          }
        }
      }
      if (!allowDirectTreasuryRemittance) {
        throw new AppError(
          cashDestination === 'own_shift'
            ? 'لا توجد وردية مفتوحة باسمك حالياً؛ اختر التوريد للخزينة الرئيسية أو افتح ورديتك أولاً'
            : 'يجب فتح وردية على الفرع قبل توريد نقدية المندوب',
          'OPEN_SHIFT_REQUIRED',
          400,
        );
      }
      const existingDirect = await trx
        .selectFrom('treasury_transactions')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('request_key', '=', requestKey)
        .executeTakeFirst();
      if (!existingDirect) {
        await recordTreasuryTransaction(trx, {
          tenantId,
          accountId,
          txnType: 'rep_cash_remittance',
          amount,
          note: cashDestination === 'main_treasury' ? `${note} — الخزينة الرئيسية` : note,
          referenceType: 'van_trip',
          referenceId: tripId,
          branchId,
          locationId: null,
          createdBy: params.createdBy,
          paymentChannel: 'cash',
          requestKey,
          ...(directChartAccountId ? { chartAccountId: directChartAccountId } : {}),
        });
      }
      return;
    }
    await recordTreasuryTransaction(trx, {
      tenantId,
      accountId,
      txnType: 'rep_cash_remittance',
      amount,
      note,
      referenceType: 'cashier_shift',
      referenceId: Number(shift.id),
      branchId: shift.branch_id ? Number(shift.branch_id) : null,
      locationId: shift.location_id ? Number(shift.location_id) : null,
      createdBy: params.createdBy,
      paymentChannel: 'cash',
      requestKey,
    });
  }
}
