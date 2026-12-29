import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../../database/kysely';
import { KYSELY_DB } from '../../../../database/database.constants';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { getTenantTimezone, normalizePgDateOnly } from '../../../../common/utils/tenant-timezone.util';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from './settle-rep-financial-item.slice';
import { loadTripTransferReviewTotals } from '../van-transfer-review.service';
import { buildShortageCashEquation, buildShortageGovernanceFlags } from '../../engines/van-shortage-case.engine';

@Injectable()
export class VanShortageCaseService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * Unified Shortage Case read model: brings together the settlement item,
   * trip cash vs non-cash equation, invoices, collections (with payment channel
   * & transfer review status), returns, expenses, linked GL journal entries,
   * formal transfer corrections/resolutions, payroll deduction status, and
   * factual governance indicators into ONE chronological case view.
   */
  async getShortageCase(
    tenantId: string,
    settlementItemId: number,
    options?: { page?: number; pageSize?: number; includeAccounting?: boolean },
  ) {
    const [baseCurrency, timezone] = await Promise.all([
      tenantBaseCurrency(this.anyDb, tenantId),
      getTenantTimezone(this.anyDb, tenantId),
    ]);
    const digits = currencyMoneyDigits(baseCurrency);
    const r = (v: unknown) => roundMoney(Number(v || 0), digits);
    const page = Math.max(1, Number(options?.page || 1));
    const pageSize = Math.min(200, Math.max(1, Number(options?.pageSize || 100)));
    const offset = (page - 1) * pageSize;

    const itemRow = await this.anyDb
      .selectFrom('van_rep_financial_settlements as fs')
      .innerJoin('delivery_representatives as dr', (j: any) =>
        j.onRef('dr.id', '=', 'fs.rep_id').onRef('dr.tenant_id', '=', 'fs.tenant_id'),
      )
      .leftJoin('users as settler', (j: any) =>
        j.onRef('settler.id', '=', 'fs.settled_by').onRef('settler.tenant_id', '=', 'fs.tenant_id'),
      )
      .leftJoin('hr_employees as emp', (j: any) =>
        j.onRef('emp.id', '=', 'dr.employee_id').onRef('emp.tenant_id', '=', 'dr.tenant_id'),
      )
      .select([
        'fs.id',
        'fs.rep_id as repId',
        'dr.name as repName',
        'dr.phone as repPhone',
        'dr.vehicle_plate as vehiclePlate',
        'dr.employee_id as employeeId',
        'emp.display_name as employeeName',
        'fs.trip_id as tripId',
        'fs.entry_type as entryType',
        sql<number>`cast(coalesce(fs.amount, 0) as numeric)`.as('amount'),
        'fs.status',
        'fs.settled_at as settledAt',
        'fs.settled_by as settledById',
        sql<string | null>`coalesce(settler.display_name, settler.username)`.as('settledByName'),
        'fs.settlement_method as settlementMethod',
        'fs.notes',
        'fs.receipt_voucher_no as receiptVoucherNo',
        'fs.payroll_run_id as payrollRunId',
        'fs.business_day as businessDay',
        'fs.created_at as createdAt',
        'fs.updated_at as updatedAt',
        sql<string | null>`to_jsonb(fs)->>'waiver_reason_code'`.as('waiverReasonCode'),
        sql<string | null>`to_jsonb(fs)->>'waiver_evidence_url'`.as('waiverEvidenceUrl'),
        sql<number>`cast(coalesce((to_jsonb(fs)->>'resolved_transfer_amount')::numeric, 0) as numeric)`.as(
          'resolvedTransferAmount',
        ),
        sql<string | null>`to_jsonb(fs)->>'under_review_at'`.as('underReviewAt'),
        sql<string | null>`to_jsonb(fs)->>'under_review_notes'`.as('underReviewNotes'),
        sql<string | null>`to_jsonb(fs)->>'waiver_reversed_at'`.as('waiverReversedAt'),
      ])
      .where('fs.id', '=', settlementItemId)
      .where('fs.tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!itemRow) {
      throw new AppError('بند العجز أو التسوية غير موجود', 'SETTLEMENT_NOT_FOUND', 404);
    }

    const tripId = itemRow.tripId ? Number(itemRow.tripId) : null;
    const itemAmount = r(itemRow.amount);

    // Check optional van_shortage_resolutions table safely.
    const resTableCheck = await sql<{ exists: boolean }>`
      SELECT to_regclass('van_shortage_resolutions') IS NOT NULL AS exists
    `.execute(this.anyDb);
    const hasResolutionsTable = resTableCheck.rows[0]?.exists === true;

    const resolutions: any[] = hasResolutionsTable
      ? await this.anyDb
          .selectFrom('van_shortage_resolutions as vsr')
          .leftJoin('users as cu', (j: any) =>
            j.onRef('cu.id', '=', 'vsr.created_by').onRef('cu.tenant_id', '=', 'vsr.tenant_id'),
          )
          .leftJoin('users as au', (j: any) =>
            j.onRef('au.id', '=', 'vsr.approved_by').onRef('au.tenant_id', '=', 'vsr.tenant_id'),
          )
          .leftJoin('accounting_accounts as acc', (j: any) =>
            j.onRef('acc.id', '=', 'vsr.target_account_id').onRef('acc.tenant_id', '=', 'vsr.tenant_id'),
          )
          .leftJoin('customers as cust', (j: any) =>
            j.onRef('cust.id', '=', 'vsr.linked_customer_id').onRef('cust.tenant_id', '=', 'vsr.tenant_id'),
          )
          .select([
            'vsr.id',
            'vsr.resolution_kind as resolutionKind',
            sql<number>`cast(coalesce(vsr.amount, 0) as numeric)`.as('amount'),
            'vsr.transfer_channel as transferChannel',
            'vsr.transfer_reference as transferReference',
            'vsr.transfer_date as transferDate',
            'vsr.target_account_id as targetAccountId',
            'acc.code as targetAccountCode',
            'acc.name_ar as targetAccountNameAr',
            'vsr.linked_customer_payment_id as linkedCustomerPaymentId',
            'vsr.linked_sale_id as linkedSaleId',
            'vsr.linked_customer_id as linkedCustomerId',
            'cust.name as linkedCustomerName',
            'vsr.evidence_url as evidenceUrl',
            'vsr.evidence_filename as evidenceFilename',
            'vsr.reason',
            'vsr.status',
            'vsr.waiver_reversal_journal_entry_id as waiverReversalJournalEntryId',
            'vsr.settlement_journal_entry_id as settlementJournalEntryId',
            sql<string | null>`coalesce(cu.display_name, cu.username)`.as('createdByName'),
            sql<string | null>`coalesce(au.display_name, au.username)`.as('approvedByName'),
            'vsr.created_at as createdAt',
          ])
          .where('vsr.tenant_id', '=', tenantId)
          .where('vsr.settlement_item_id', '=', settlementItemId)
          .orderBy('vsr.created_at', 'asc')
          .execute()
      : [];

    // Load Trip + Trip Documents (if linked to a trip)
    let trip: any = null;
    let sales: any[] = [];
    let collections: any[] = [];
    let returns: any[] = [];
    let expenses: any[] = [];
    let transferReviewTotals = {
      pendingReviewTotal: 0,
      confirmedReviewTotal: 0,
      pendingBankTransfersTotal: 0,
    };

    if (tripId) {
      trip = await this.anyDb
        .selectFrom('van_sales_trips as vt')
        .leftJoin('users as su', (j: any) =>
          j.onRef('su.id', '=', 'vt.settled_by').onRef('su.tenant_id', '=', 'vt.tenant_id'),
        )
        .leftJoin('stock_locations as sl', (j: any) =>
          j.onRef('sl.id', '=', 'vt.source_warehouse_id').onRef('sl.tenant_id', '=', 'vt.tenant_id'),
        )
        .select([
          'vt.id',
          'vt.rep_id as repId',
          'vt.status',
          'vt.settlement_status as settlementStatus',
          'vt.shift_name as shiftName',
          'vt.business_day as businessDay',
          'vt.opened_at as openedAt',
          'vt.settled_at as settledAt',
          'vt.settled_by as settledById',
          sql<string | null>`coalesce(su.display_name, su.username)`.as('settledByName'),
          'sl.name as sourceWarehouseName',
          sql<number>`cast(coalesce(vt.loaded_amount, 0) as numeric)`.as('loadedAmount'),
          sql<number>`cast(coalesce(vt.sales_amount, 0) as numeric)`.as('salesAmount'),
          sql<number>`cast(coalesce(vt.cash_collected, 0) as numeric)`.as('cashCollected'),
          sql<number>`cast(coalesce(vt.actual_cash_received, 0) as numeric)`.as('actualCashReceived'),
          sql<number>`cast(coalesce(vt.credit_sales, 0) as numeric)`.as('creditSales'),
          sql<number>`cast(coalesce(vt.returns_amount, 0) as numeric)`.as('returnsAmount'),
          sql<number>`cast(coalesce(vt.cash_refunds, 0) as numeric)`.as('cashRefunds'),
          sql<number>`cast(coalesce(vt.variance, 0) as numeric)`.as('variance'),
          sql<number>`cast(coalesce(to_jsonb(vt)->>'total_instapay_sales', '0') as numeric)`.as('totalInstapaySales'),
          sql<number>`cast(coalesce(to_jsonb(vt)->>'total_instapay_collections', '0') as numeric)`.as(
            'totalInstapayCollections',
          ),
          'vt.notes',
        ])
        .where('vt.id', '=', tripId)
        .where('vt.tenant_id', '=', tenantId)
        .executeTakeFirst();

      const [salesRows, collectionRows, returnRows, expenseRows, reviewTotals] = await Promise.all([
        this.anyDb
          .selectFrom('sales as s')
          .leftJoin('customers as c', (j: any) =>
            j.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
          )
          .select([
            's.id',
            's.doc_no as docNo',
            's.customer_id as customerId',
            sql<string>`coalesce(c.name, s.customer_name, 'عميل نقدي')`.as('customerName'),
            sql<number>`cast(coalesce(s.total, 0) as numeric)`.as('total'),
            sql<number>`cast(coalesce(s.paid_amount, 0) as numeric)`.as('paidAmount'),
            's.payment_type as paymentType',
            sql<string>`coalesce(s.payment_channel, s.payment_type, 'cash')`.as('paymentChannel'),
            sql<string | null>`to_jsonb(s)->>'transfer_reference'`.as('transferReference'),
            sql<string | null>`to_jsonb(s)->>'transfer_review_status'`.as('transferReviewStatus'),
            sql<string | null>`to_jsonb(s)->>'transfer_reviewed_at'`.as('transferReviewedAt'),
            's.status',
            's.created_at as createdAt',
          ])
          .where('s.tenant_id', '=', tenantId)
          .where('s.van_trip_id', '=', tripId)
          .orderBy('s.created_at', 'asc')
          .limit(pageSize)
          .offset(offset)
          .execute(),
        this.anyDb
          .selectFrom('customer_payments as cp')
          .leftJoin('customers as c', (j: any) =>
            j.onRef('c.id', '=', 'cp.customer_id').onRef('c.tenant_id', '=', 'cp.tenant_id'),
          )
          .select([
            'cp.id',
            'cp.customer_id as customerId',
            sql<string>`coalesce(c.name, 'عميل')`.as('customerName'),
            sql<number>`cast(abs(coalesce(cp.amount, 0)) as numeric)`.as('amount'),
            sql<string>`coalesce(cp.payment_channel, 'cash')`.as('paymentChannel'),
            sql<string | null>`to_jsonb(cp)->>'transfer_reference'`.as('transferReference'),
            sql<string | null>`to_jsonb(cp)->>'transfer_review_status'`.as('transferReviewStatus'),
            sql<string | null>`to_jsonb(cp)->>'transfer_reviewed_at'`.as('transferReviewedAt'),
            'cp.note',
            'cp.created_at as createdAt',
          ])
          .where('cp.tenant_id', '=', tenantId)
          .where(sql<boolean>`to_jsonb(cp)->>'van_trip_id' = ${String(tripId)}`)
          .orderBy('cp.created_at', 'asc')
          .limit(pageSize)
          .offset(offset)
          .execute()
          .catch(() => []),
        this.anyDb
          .selectFrom('van_field_returns as vfr')
          .leftJoin('customers as c', (j: any) =>
            j.onRef('c.id', '=', 'vfr.customer_id').onRef('c.tenant_id', '=', 'vfr.tenant_id'),
          )
          .select([
            'vfr.id',
            'vfr.doc_no as docNo',
            sql<string>`coalesce(c.name, '')`.as('customerName'),
            sql<number>`cast(coalesce(vfr.total_amount, 0) as numeric)`.as('totalAmount'),
            'vfr.refund_method as refundMethod',
            'vfr.return_reason as returnReason',
            'vfr.status',
            'vfr.created_at as createdAt',
          ])
          .where('vfr.tenant_id', '=', tenantId)
          .where('vfr.trip_id', '=', tripId)
          .orderBy('vfr.created_at', 'asc')
          .execute(),
        this.anyDb
          .selectFrom('van_trip_expenses')
          .select([
            'id',
            'category',
            sql<number>`cast(coalesce(amount, 0) as numeric)`.as('amount'),
            'description',
            'created_at as createdAt',
          ])
          .where('tenant_id', '=', tenantId)
          .where('trip_id', '=', tripId)
          .orderBy('created_at', 'asc')
          .execute()
          .catch(() => []),
        loadTripTransferReviewTotals(this.anyDb, tenantId, tripId).catch(() => ({
          pendingReviewTotal: 0,
          confirmedReviewTotal: 0,
          pendingBankTransfersTotal: 0,
        })),
      ]);

      sales = salesRows || [];
      collections = collectionRows || [];
      returns = returnRows || [];
      expenses = expenseRows || [];
      transferReviewTotals = reviewTotals;
    }

    // Aggregate cash vs non-cash equation cleanly from trip documents & counters.
    const postedSales = sales.filter((s) => String(s.status || 'posted') !== 'cancelled');
    let cashSalesTotal = 0;
    let transferSalesTotal = 0;
    let creditSalesTotal = 0;
    for (const s of postedSales) {
      const ch = String(s.paymentChannel || s.paymentType || 'cash').toLowerCase();
      const total = Number(s.total || 0);
      const paid = Number(s.paidAmount || 0);
      if (ch === 'cash') {
        cashSalesTotal += paid > 0 ? Math.min(paid, total) : total;
      } else if (ch === 'credit') {
        creditSalesTotal += total;
      } else if (ch === 'split' || ch === 'mixed') {
        cashSalesTotal += Math.min(paid, total);
        creditSalesTotal += Math.max(0, total - paid);
      } else {
        transferSalesTotal += paid > 0 ? Math.min(paid, total) : total;
      }
    }

    let cashCollectionsTotal = 0;
    let transferCollectionsTotal = 0;
    for (const c of collections) {
      const ch = String(c.paymentChannel || 'cash').toLowerCase();
      const amt = Number(c.amount || 0);
      if (ch === 'cash') cashCollectionsTotal += amt;
      else transferCollectionsTotal += amt;
    }

    const totalExpenses = expenses.reduce((sum, e) => sum + Number(e.amount || 0), 0);
    const totalReturns = returns
      .filter((ret) => String(ret.status || '') !== 'rejected')
      .reduce((sum, ret) => sum + Number(ret.totalAmount || 0), 0);
    const cashReturnsTotal = returns
      .filter((ret) => String(ret.status || '') !== 'rejected' && String(ret.refundMethod || '') === 'cash')
      .reduce((sum, ret) => sum + Number(ret.totalAmount || 0), 0);

    // Counted cash: prefer trip.actualCashReceived when stored, else expected - shortage.
    const tripExpectedCounter = trip ? r(Number(trip.cashCollected || 0) - totalExpenses) : 0;
    const countedCashFromTrip =
      trip && Number(trip.actualCashReceived || 0) > 0
        ? Number(trip.actualCashReceived)
        : trip && itemRow.entryType === 'cash_shortage'
          ? Math.max(0, tripExpectedCounter - itemAmount)
          : tripExpectedCounter;

    const equation = buildShortageCashEquation(
      {
        cashSales: cashSalesTotal,
        cashCollections: cashCollectionsTotal,
        cashReturns: cashReturnsTotal,
        tripExpenses: totalExpenses,
        tripCashCollectedCounter: trip ? Number(trip.cashCollected || 0) : 0,
        countedCash: countedCashFromTrip,
        transferSales: transferSalesTotal || Number(trip?.totalInstapaySales || 0),
        transferCollections: transferCollectionsTotal || Number(trip?.totalInstapayCollections || 0),
        pendingTransferReviewTotal: transferReviewTotals.pendingReviewTotal,
        confirmedTransferReviewTotal: transferReviewTotals.confirmedReviewTotal,
        creditSales: creditSalesTotal || Number(trip?.creditSales || 0),
        totalReturns: totalReturns || Number(trip?.returnsAmount || 0),
      },
      digits,
    );

    // Load linked GL Journal Entries (trip settlement + shortage item + resolution journals).
    const resolutionIds = resolutions.map((res) => Number(res.id)).filter((id) => id > 0);
    const journalRows = await this.anyDb
      .selectFrom('journal_entries as je')
      .leftJoin('users as cu', (j: any) =>
        j.onRef('cu.id', '=', 'je.created_by').onRef('cu.tenant_id', '=', 'je.tenant_id'),
      )
      .leftJoin('users as pu', (j: any) =>
        j.onRef('pu.id', '=', 'je.posted_by').onRef('pu.tenant_id', '=', 'je.tenant_id'),
      )
      .select([
        'je.id',
        'je.entry_no as entryNo',
        'je.entry_date as entryDate',
        'je.posted_at as postedAt',
        'je.description',
        'je.source_type as sourceType',
        'je.source_id as sourceId',
        'je.status',
        'je.reversed_by_entry_id as reversedByEntryId',
        'je.reversal_of_entry_id as reversalOfEntryId',
        sql<string | null>`coalesce(cu.display_name, cu.username)`.as('createdByName'),
        sql<string | null>`coalesce(pu.display_name, pu.username)`.as('postedByName'),
      ])
      .where('je.tenant_id', '=', tenantId)
      .where((eb: any) => {
        const clauses: any[] = [
          eb.and([
            eb('je.source_type', 'in', [
              'rep_shortage_waiver',
              'rep_shortage_cash_collection',
              'rep_expense_reimbursement_payout',
            ]),
            eb('je.source_id', '=', settlementItemId),
          ]),
        ];
        if (tripId) {
          clauses.push(eb.and([eb('je.source_type', '=', 'van_trip_settlement'), eb('je.source_id', '=', tripId)]));
        }
        if (resolutionIds.length > 0) {
          clauses.push(
            eb.and([
              eb('je.source_type', 'in', ['rep_shortage_waiver_reversal', 'rep_shortage_transfer_settlement']),
              eb('je.source_id', 'in', resolutionIds),
            ]),
          );
        }
        return eb.or(clauses);
      })
      .orderBy('je.entry_date', 'asc')
      .orderBy('je.id', 'asc')
      .execute();

    const journalIds = journalRows.map((j: any) => Number(j.id));
    const journalLinesRows =
      journalIds.length > 0
        ? await this.anyDb
            .selectFrom('journal_entry_lines as l')
            .innerJoin('accounting_accounts as a', (j: any) =>
              j.onRef('a.id', '=', 'l.account_id').onRef('a.tenant_id', '=', 'l.tenant_id'),
            )
            .select([
              'l.id',
              'l.journal_entry_id as journalEntryId',
              'l.account_id as accountId',
              'a.code as accountCode',
              'a.name_ar as accountNameAr',
              'a.name_en as accountNameEn',
              'l.description',
              sql<number>`cast(coalesce(l.debit, 0) as numeric)`.as('debit'),
              sql<number>`cast(coalesce(l.credit, 0) as numeric)`.as('credit'),
            ])
            .where('l.tenant_id', '=', tenantId)
            .where('l.journal_entry_id', 'in', journalIds)
            .orderBy('l.id', 'asc')
            .execute()
        : [];

    const linesByJe = new Map<number, any[]>();
    for (const line of journalLinesRows) {
      const jeId = Number(line.journalEntryId);
      const bucket = linesByJe.get(jeId) || [];
      bucket.push({
        id: String(line.id),
        accountId: String(line.accountId),
        accountCode: String(line.accountCode || ''),
        accountNameAr: String(line.accountNameAr || ''),
        accountNameEn: String(line.accountNameEn || ''),
        description: String(line.description || ''),
        debit: r(line.debit),
        credit: r(line.credit),
      });
      linesByJe.set(jeId, bucket);
    }

    const journals: Array<{
      id: string;
      entryNo: string;
      entryDate: any;
      postedAt: any;
      description: string;
      sourceType: string;
      sourceId: string;
      status: string;
      reversedByEntryId: string | null;
      reversalOfEntryId: string | null;
      createdByName: string;
      postedByName: string;
      totalDebit: number;
      totalCredit: number;
      lines: any[];
    }> = journalRows.map((j: any) => {
      const lines = linesByJe.get(Number(j.id)) || [];
      return {
        id: String(j.id),
        entryNo: String(j.entryNo || ''),
        entryDate: j.entryDate,
        postedAt: j.postedAt || j.entryDate,
        description: String(j.description || ''),
        sourceType: String(j.sourceType || ''),
        sourceId: j.sourceId ? String(j.sourceId) : '',
        status: String(j.status || 'posted'),
        reversedByEntryId: j.reversedByEntryId ? String(j.reversedByEntryId) : null,
        reversalOfEntryId: j.reversalOfEntryId ? String(j.reversalOfEntryId) : null,
        createdByName: String(j.createdByName || ''),
        postedByName: String(j.postedByName || ''),
        totalDebit: r(lines.reduce((s, l) => s + l.debit, 0)),
        totalCredit: r(lines.reduce((s, l) => s + l.credit, 0)),
        lines,
      };
    });

    // Payroll linkage read (SQL only, zero import from Tier-2 HR module).
    const payrollAdjustment = await this.anyDb
      .selectFrom('hr_employee_adjustments as adj')
      .leftJoin('hr_payroll_runs as pr', (j: any) =>
        j.onRef('pr.id', '=', 'adj.payroll_run_id').onRef('pr.tenant_id', '=', 'adj.tenant_id'),
      )
      .select([
        'adj.id',
        'adj.status',
        sql<number>`cast(coalesce(adj.amount, 0) as numeric)`.as('amount'),
        'adj.payroll_run_id as payrollRunId',
        'pr.period_month as periodMonth',
        'pr.status as payrollRunStatus',
        'adj.created_at as createdAt',
      ])
      .where('adj.tenant_id', '=', tenantId)
      .where('adj.source_type', '=', 'van_sales_settlement')
      .where('adj.source_id', '=', String(settlementItemId))
      .executeTakeFirst()
      .catch(() => null);

    // Related audit logs (best-effort scoped lookup).
    const auditLogs = await this.anyDb
      .selectFrom('audit_logs as al')
      .leftJoin('users as u', (j: any) => j.onRef('u.id', '=', 'al.user_id').onRef('u.tenant_id', '=', 'al.tenant_id'))
      .select([
        'al.id',
        'al.action',
        'al.details',
        'al.event_code as eventCode',
        'al.created_at as createdAt',
        sql<string | null>`coalesce(u.display_name, u.username)`.as('actorName'),
      ])
      .where('al.tenant_id', '=', tenantId)
      .where((eb: any) => {
        const patterns: any[] = [
          eb('al.details', 'ilike', `%#${settlementItemId}%`),
          eb('al.event_code', 'in', [
            'REP_WAIVER_SOLO_ADMIN_OVERRIDE',
            'REP_SHORTAGE_NO_CUSTODY_LEG',
            'REP_SHORTAGE_TRANSFER_CORRECTED',
          ]),
        ];
        if (tripId) patterns.push(eb('al.details', 'ilike', `%رحلة #${tripId}%`));
        return eb.or(patterns);
      })
      .orderBy('al.created_at', 'desc')
      .limit(30)
      .execute()
      .catch(() => []);

    // Build chronological unified timeline
    const timeline: Array<{
      id: string;
      at: string;
      kind: string;
      titleAr: string;
      descriptionAr: string;
      actorName: string;
      journalEntryId: string | null;
      journalEntryNo: string | null;
      evidenceUrl: string | null;
      badgeTone: 'neutral' | 'warning' | 'danger' | 'success' | 'info';
    }> = [];

    const tripJournal = journals.find((j) => j.sourceType === 'van_trip_settlement');
    if (trip) {
      timeline.push({
        id: `trip-${trip.id}`,
        at: String(trip.settledAt || trip.openedAt || itemRow.createdAt),
        kind: 'trip_settlement',
        titleAr: `تسوية رحلة توزيع #${trip.id}`,
        descriptionAr: `المتوقع كاش: ${equation.cashLeg.expectedCashFromTripCounter.toFixed(digits)} | المستلم فعلياً: ${equation.cashLeg.countedCash.toFixed(digits)} | العجز المحمّل على عهدة المندوب (1160): ${itemAmount.toFixed(digits)}`,
        actorName: String(trip.settledByName || 'غير محدد'),
        journalEntryId: tripJournal?.id || null,
        journalEntryNo: tripJournal?.entryNo || null,
        evidenceUrl: null,
        badgeTone: 'warning',
      });
    }

    const waiverJournal = journals.find((j) => j.sourceType === 'rep_shortage_waiver');
    const cashSettleJournal = journals.find((j) => j.sourceType === 'rep_shortage_cash_collection');

    if (itemRow.status === 'waived' || waiverJournal) {
      timeline.push({
        id: `waiver-${settlementItemId}`,
        at: String(waiverJournal?.postedAt || itemRow.settledAt || itemRow.updatedAt),
        kind: 'waiver',
        titleAr: 'إعفاء إداري — نقل العجز من عهدة المندوب (1160) إلى الخسائر (7200)',
        descriptionAr: String(itemRow.notes || 'إعفاء إداري'),
        actorName: String(waiverJournal?.postedByName || itemRow.settledByName || 'غير محدد'),
        journalEntryId: waiverJournal?.id || null,
        journalEntryNo: waiverJournal?.entryNo || null,
        evidenceUrl: itemRow.waiverEvidenceUrl || null,
        badgeTone: 'danger',
      });
    } else if (itemRow.status === 'settled' && itemRow.settlementMethod === 'cash') {
      timeline.push({
        id: `cash-settle-${settlementItemId}`,
        at: String(cashSettleJournal?.postedAt || itemRow.settledAt || itemRow.updatedAt),
        kind: 'cash_collection',
        titleAr: `سداد نقدي من المندوب للخزينة${itemRow.receiptVoucherNo ? ` (سند ${itemRow.receiptVoucherNo})` : ''}`,
        descriptionAr: String(itemRow.notes || 'سداد نقدي مباشر'),
        actorName: String(cashSettleJournal?.postedByName || itemRow.settledByName || 'غير محدد'),
        journalEntryId: cashSettleJournal?.id || null,
        journalEntryNo: cashSettleJournal?.entryNo || null,
        evidenceUrl: null,
        badgeTone: 'success',
      });
    } else if (itemRow.status === 'pushed_to_payroll' || payrollAdjustment) {
      timeline.push({
        id: `payroll-${settlementItemId}`,
        at: String(payrollAdjustment?.createdAt || itemRow.updatedAt),
        kind: 'payroll_push',
        titleAr: `ترحيل لخصم الرواتب${payrollAdjustment?.periodMonth ? ` (مسير ${payrollAdjustment.periodMonth})` : ''}`,
        descriptionAr: `حالة بند الرواتب: ${payrollAdjustment?.status || 'معلق'} | حالة المسير: ${payrollAdjustment?.payrollRunStatus || 'غير معتمد بعد'}`,
        actorName: String(itemRow.settledByName || 'الإدارة'),
        journalEntryId: null,
        journalEntryNo: null,
        evidenceUrl: null,
        badgeTone: 'info',
      });
    }

    if (itemRow.underReviewAt) {
      timeline.push({
        id: `under-review-${settlementItemId}`,
        at: String(itemRow.underReviewAt),
        kind: 'under_review',
        titleAr: 'تعليق العجز للمراجعة والتحقق قبل الإعفاء النهائي',
        descriptionAr: String(itemRow.underReviewNotes || 'العجز معلق للمراجعة على عهدة المندوب'),
        actorName: String(itemRow.settledByName || 'الإدارة'),
        journalEntryId: null,
        journalEntryNo: null,
        evidenceUrl: null,
        badgeTone: 'info',
      });
    }

    for (const res of resolutions) {
      const revJe = journals.find((j) => Number(j.id) === Number(res.waiverReversalJournalEntryId || 0));
      const setJe = journals.find((j) => Number(j.id) === Number(res.settlementJournalEntryId || 0));
      if (revJe) {
        timeline.push({
          id: `res-rev-${res.id}`,
          at: String(revJe.postedAt || res.createdAt),
          kind: 'waiver_reversal',
          titleAr: `عكس الإعفاء وإزالة الخسارة (${revJe.entryNo})`,
          descriptionAr: `تم عكس أثر الإعفاء بقيد جديد دون مسح التاريخ. السبب: ${res.reason}`,
          actorName: String(res.approvedByName || res.createdByName || revJe.postedByName || 'الإدارة'),
          journalEntryId: revJe.id,
          journalEntryNo: revJe.entryNo,
          evidenceUrl: res.evidenceUrl || null,
          badgeTone: 'info',
        });
      }
      if (res.resolutionKind === 'verified_transfer') {
        timeline.push({
          id: `res-trf-${res.id}`,
          at: String(setJe?.postedAt || res.createdAt),
          kind: 'verified_transfer',
          titleAr: `تصحيح العجز كتحويل مُثبت (${r(res.amount).toFixed(digits)}) — مرجع ${res.transferReference || '-'}`,
          descriptionAr: `القناة: ${res.transferChannel || '-'} | الحساب المحاسبي: ${res.targetAccountCode ? `${res.targetAccountCode} - ${res.targetAccountNameAr}` : '-'}${res.linkedCustomerName ? ` | العميل: ${res.linkedCustomerName}` : ''} | السبب: ${res.reason}`,
          actorName: String(res.approvedByName || res.createdByName || setJe?.postedByName || 'الإدارة'),
          journalEntryId: setJe?.id || null,
          journalEntryNo: setJe?.entryNo || null,
          evidenceUrl: res.evidenceUrl || null,
          badgeTone: 'success',
        });
      }
    }

    timeline.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    const resolvedTransferTotal = r(
      resolutions
        .filter((res) => res.status === 'posted' && res.resolutionKind === 'verified_transfer')
        .reduce((sum, res) => sum + Number(res.amount || 0), 0),
    );
    const remainingAmount =
      itemRow.status === 'settled' || itemRow.status === 'settled_by_transfer'
        ? 0
        : itemRow.status === 'waived'
          ? 0
          : r(Math.max(0, itemAmount - resolvedTransferTotal));
    const correctableTransferRemaining =
      itemRow.status === 'settled' ? 0 : r(Math.max(0, itemAmount - resolvedTransferTotal));

    const governanceFlags = buildShortageGovernanceFlags({
      status: String(itemRow.status || 'pending'),
      amount: itemAmount,
      tripSettledById: trip?.settledById ? Number(trip.settledById) : null,
      itemSettledById: itemRow.settledById ? Number(itemRow.settledById) : null,
      tripNotes: trip?.notes || null,
      itemNotes: itemRow.notes || null,
      waiverEvidenceUrl: itemRow.waiverEvidenceUrl || null,
      hasAnyTransferResolution: resolvedTransferTotal > 0,
      pendingTransferReviewTotal: transferReviewTotals.pendingReviewTotal,
      hasTripSettlementJournal: Boolean(tripJournal),
      hasWaiverJournal: Boolean(waiverJournal),
      isWaiverReversed: Boolean(waiverJournal?.reversedByEntryId || itemRow.waiverReversedAt),
    });

    return {
      ok: true,
      timezone,
      moneyDigits: digits,
      item: {
        id: Number(itemRow.id),
        repId: Number(itemRow.repId),
        repName: String(itemRow.repName || ''),
        repPhone: itemRow.repPhone || null,
        vehiclePlate: itemRow.vehiclePlate || null,
        employeeId: itemRow.employeeId ? Number(itemRow.employeeId) : null,
        employeeName: itemRow.employeeName || null,
        tripId,
        entryType: String(itemRow.entryType || ''),
        amount: itemAmount,
        resolvedTransferAmount: resolvedTransferTotal,
        remainingAmount,
        correctableTransferRemaining,
        status: String(itemRow.status || 'pending'),
        settlementMethod: itemRow.settlementMethod || null,
        settledAt: itemRow.settledAt || null,
        settledById: itemRow.settledById ? Number(itemRow.settledById) : null,
        settledByName: itemRow.settledByName || null,
        notes: itemRow.notes || null,
        receiptVoucherNo: itemRow.receiptVoucherNo || null,
        waiverReasonCode: itemRow.waiverReasonCode || null,
        waiverEvidenceUrl: itemRow.waiverEvidenceUrl || null,
        underReviewAt: itemRow.underReviewAt || null,
        underReviewNotes: itemRow.underReviewNotes || null,
        waiverReversedAt: itemRow.waiverReversedAt || null,
        businessDay: normalizePgDateOnly(itemRow.businessDay) || null,
        createdAt: itemRow.createdAt,
        updatedAt: itemRow.updatedAt,
      },
      trip: trip
        ? {
            id: Number(trip.id),
            status: String(trip.status || ''),
            settlementStatus: String(trip.settlementStatus || ''),
            shiftName: trip.shiftName || null,
            businessDay: normalizePgDateOnly(trip.businessDay) || null,
            openedAt: trip.openedAt,
            settledAt: trip.settledAt,
            settledById: trip.settledById ? Number(trip.settledById) : null,
            settledByName: trip.settledByName || null,
            sourceWarehouseName: trip.sourceWarehouseName || null,
            loadedAmount: r(trip.loadedAmount),
            salesAmount: r(trip.salesAmount),
            cashCollected: r(trip.cashCollected),
            actualCashReceived: r(countedCashFromTrip),
            creditSales: r(trip.creditSales),
            returnsAmount: r(trip.returnsAmount),
            variance: r(trip.variance),
            notes: trip.notes || null,
          }
        : null,
      equation,
      governanceFlags,
      documents: {
        sales: sales.map((s) => ({
          id: Number(s.id),
          docNo: String(s.docNo || `#${s.id}`),
          customerId: s.customerId ? Number(s.customerId) : null,
          customerName: String(s.customerName || ''),
          total: r(s.total),
          paidAmount: r(s.paidAmount),
          paymentType: String(s.paymentType || 'cash'),
          paymentChannel: String(s.paymentChannel || 'cash'),
          transferReference: s.transferReference || null,
          transferReviewStatus: s.transferReviewStatus || null,
          transferReviewedAt: s.transferReviewedAt || null,
          status: String(s.status || 'posted'),
          createdAt: s.createdAt,
        })),
        collections: collections.map((c) => ({
          id: Number(c.id),
          customerId: c.customerId ? Number(c.customerId) : null,
          customerName: String(c.customerName || ''),
          amount: r(c.amount),
          paymentChannel: String(c.paymentChannel || 'cash'),
          transferReference: c.transferReference || null,
          transferReviewStatus: c.transferReviewStatus || null,
          transferReviewedAt: c.transferReviewedAt || null,
          note: c.note || '',
          createdAt: c.createdAt,
        })),
        returns: returns.map((ret) => ({
          id: Number(ret.id),
          docNo: String(ret.docNo || `#${ret.id}`),
          customerName: String(ret.customerName || ''),
          totalAmount: r(ret.totalAmount),
          refundMethod: String(ret.refundMethod || 'credit'),
          returnReason: ret.returnReason || '',
          status: String(ret.status || ''),
          createdAt: ret.createdAt,
        })),
        expenses: expenses.map((e) => ({
          id: Number(e.id),
          category: String(e.category || ''),
          amount: r(e.amount),
          description: e.description || '',
          createdAt: e.createdAt,
        })),
      },
      resolutions: resolutions.map((res) => ({
        ...res,
        id: Number(res.id),
        amount: r(res.amount),
        targetAccountId: res.targetAccountId ? Number(res.targetAccountId) : null,
        linkedCustomerPaymentId: res.linkedCustomerPaymentId ? Number(res.linkedCustomerPaymentId) : null,
        linkedSaleId: res.linkedSaleId ? Number(res.linkedSaleId) : null,
        linkedCustomerId: res.linkedCustomerId ? Number(res.linkedCustomerId) : null,
        waiverReversalJournalEntryId: res.waiverReversalJournalEntryId
          ? Number(res.waiverReversalJournalEntryId)
          : null,
        settlementJournalEntryId: res.settlementJournalEntryId ? Number(res.settlementJournalEntryId) : null,
      })),
      journals: options?.includeAccounting === false ? [] : journals,
      payrollAdjustment: payrollAdjustment
        ? {
            id: Number(payrollAdjustment.id),
            status: String(payrollAdjustment.status || ''),
            amount: r(payrollAdjustment.amount),
            payrollRunId: payrollAdjustment.payrollRunId ? Number(payrollAdjustment.payrollRunId) : null,
            periodMonth: payrollAdjustment.periodMonth || null,
            payrollRunStatus: payrollAdjustment.payrollRunStatus || null,
          }
        : null,
      timeline,
      auditLogs: auditLogs.map((al: any) => ({
        id: Number(al.id),
        action: String(al.action || ''),
        details: String(al.details || ''),
        eventCode: al.eventCode || null,
        actorName: al.actorName || '',
        createdAt: al.createdAt,
      })),
    };
  }

  /**
   * Monthly / period waivers & shortage exceptions audit report for owners.
   */
  async getWaiversAuditReport(
    tenantId: string,
    filters?: { dateFrom?: string; dateTo?: string; repId?: number; onlySoloOverride?: boolean },
  ) {
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const r = (v: unknown) => roundMoney(Number(v || 0), digits);

    let query = this.anyDb
      .selectFrom('van_rep_financial_settlements as fs')
      .innerJoin('delivery_representatives as dr', (j: any) =>
        j.onRef('dr.id', '=', 'fs.rep_id').onRef('dr.tenant_id', '=', 'fs.tenant_id'),
      )
      .leftJoin('van_sales_trips as vt', (j: any) =>
        j.onRef('vt.id', '=', 'fs.trip_id').onRef('vt.tenant_id', '=', 'fs.tenant_id'),
      )
      .leftJoin('users as approver', (j: any) =>
        j.onRef('approver.id', '=', 'fs.settled_by').onRef('approver.tenant_id', '=', 'fs.tenant_id'),
      )
      .leftJoin('users as trip_settler', (j: any) =>
        j.onRef('trip_settler.id', '=', 'vt.settled_by').onRef('trip_settler.tenant_id', '=', 'vt.tenant_id'),
      )
      .select([
        'fs.id',
        'fs.rep_id as repId',
        'dr.name as repName',
        'fs.trip_id as tripId',
        'fs.entry_type as entryType',
        sql<number>`cast(coalesce(fs.amount, 0) as numeric)`.as('amount'),
        'fs.status',
        'fs.settled_at as settledAt',
        'fs.settled_by as approverId',
        sql<string | null>`coalesce(to_jsonb(approver)->>'display_name', approver.username)`.as('approverName'),
        'vt.settled_by as tripSettlerId',
        sql<string | null>`coalesce(to_jsonb(trip_settler)->>'display_name', trip_settler.username)`.as(
          'tripSettlerName',
        ),
        'fs.notes',
        sql<string | null>`to_jsonb(fs)->>'waiver_reason_code'`.as('waiverReasonCode'),
        sql<string | null>`to_jsonb(fs)->>'waiver_evidence_url'`.as('waiverEvidenceUrl'),
        sql<string | null>`to_jsonb(fs)->>'waiver_reversed_at'`.as('waiverReversedAt'),
        'fs.created_at as createdAt',
      ])
      .where('fs.tenant_id', '=', tenantId)
      .where('fs.entry_type', 'in', ['cash_shortage', 'stock_shortage'])
      .where((eb: any) =>
        eb.or([
          eb('fs.status', '=', 'waived'),
          eb('fs.status', '=', 'settled_by_transfer'),
          sql<boolean>`to_jsonb(fs)->>'waiver_reversed_at' IS NOT NULL`,
        ]),
      );

    if (filters?.repId) query = query.where('fs.rep_id', '=', Number(filters.repId));
    if (filters?.dateFrom) query = query.where('fs.settled_at', '>=', new Date(filters.dateFrom));
    if (filters?.dateTo) {
      const end = new Date(filters.dateTo);
      end.setHours(23, 59, 59, 999);
      query = query.where('fs.settled_at', '<=', end);
    }

    const rows = await query.orderBy('fs.settled_at', 'desc').limit(300).execute();
    const mapped = (rows || [])
      .map((row: any) => {
        const isSoloOverride =
          (Boolean(row.approverId && row.tripSettlerId) && Number(row.approverId) === Number(row.tripSettlerId)) ||
          String(row.notes || '').includes('اعتماد منفرد');
        return {
          id: Number(row.id),
          repId: Number(row.repId),
          repName: String(row.repName || ''),
          tripId: row.tripId ? Number(row.tripId) : null,
          entryType: String(row.entryType || ''),
          amount: r(row.amount),
          status: String(row.status || ''),
          settledAt: row.settledAt || row.createdAt,
          approverName: String(row.approverName || ''),
          tripSettlerName: String(row.tripSettlerName || ''),
          isSoloOverride,
          hasEvidence: Boolean(row.waiverEvidenceUrl),
          waiverReasonCode: row.waiverReasonCode || null,
          wasReversed: Boolean(row.waiverReversedAt) || row.status === 'settled_by_transfer',
          notes: row.notes || '',
        };
      })
      .filter((row: any) => (!filters?.onlySoloOverride ? true : row.isSoloOverride));

    return {
      ok: true,
      summary: {
        totalCount: mapped.length,
        activeWaivedCount: mapped.filter((x: any) => x.status === 'waived').length,
        activeWaivedTotal: r(
          mapped.filter((x: any) => x.status === 'waived').reduce((s: number, x: any) => s + x.amount, 0),
        ),
        soloOverrideCount: mapped.filter((x: any) => x.isSoloOverride).length,
        soloOverrideTotal: r(
          mapped.filter((x: any) => x.isSoloOverride).reduce((s: number, x: any) => s + x.amount, 0),
        ),
        withoutEvidenceCount: mapped.filter((x: any) => x.status === 'waived' && !x.hasEvidence).length,
        reversedOrCorrectedCount: mapped.filter((x: any) => x.wasReversed).length,
      },
      items: mapped,
    };
  }
}
