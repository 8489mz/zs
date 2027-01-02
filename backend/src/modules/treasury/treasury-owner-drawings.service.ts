import { sql } from '../../database/kysely';
import { AppError } from '../../common/errors/app-error';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { assertCashDrawerSufficientForPayout } from '../../common/utils/cash-drawer-payout.util';
import { requireMainTreasuryAccountId } from '../../common/utils/main-treasury-account.util';
import { getTenantTimezone, normalizePgDateOnly, todayTenantDate } from '../../common/utils/tenant-timezone.util';
import { checkClientBusinessDay, CLIENT_BUSINESS_DATE_PAST_DAYS } from '../../common/utils/client-date-bounds.util';
import { setCashierShiftExpectedCash } from '../../common/utils/cashier-shift-writer';
import {
  recordTreasuryTransaction,
  treasuryChannelForAccountCode,
} from '../../common/utils/treasury-transaction-writer';
import type { CreateOwnerDrawingDto } from './dto/create-owner-drawing.dto';
import type { TreasurySliceDeps } from './treasury-slice-deps';

/**
 * Unified Owner Drawings & Injections service on equity account 3300 (مسحوبات المالك).
 *
 * - Withdrawals: Dr 3300 / Cr (1111 Safe | 1120/1125 Bank/Wallet | 1110 Open Drawer)
 * - Injections / Repayments: Dr (1111 | 1120/1125 | 1110) / Cr 3300
 * - Never touches P&L (net profit stays intact; equity reflects drawings cleanly).
 * - When sourced from 'cash_drawer', binds to the actor's own open cashier shift,
 *   checks live drawer sufficiency on withdrawal, and keeps shift expected_cash in sync.
 * - Writes one paired treasury_transactions row with chartAccountId so TREASURY_GL_RECONCILIATION stays zero-drift.
 */
export class TreasuryOwnerDrawingsService {
  constructor(private readonly deps: TreasurySliceDeps) {}

  async listOwnerDrawings(query: Record<string, unknown>, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const digits = this.deps.currencyMoneyDigits(await this.deps.tenantBaseCurrency(this.deps.db, scope.tenantId));
    const page = Math.max(1, Number(query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize || 20)));
    const offset = (page - 1) * pageSize;
    const timezone = await getTenantTimezone(this.deps.db, scope.tenantId);
    const currentYear = todayTenantDate(timezone).slice(0, 4);
    const yearStart = `${currentYear}-01-01`;

    const [rowsRes, summaryRes, eqBalanceRes, netProfitRes, priorProfitRes, openShiftRow] = await Promise.all([
      sql<{
        id: number;
        direction: 'withdrawal' | 'injection';
        amount: string | number;
        drawing_date: Date | string;
        cash_source: string;
        source_account_id: number;
        source_account_code: string | null;
        source_account_name: string | null;
        cashier_shift_id: number | null;
        journal_entry_id: number | null;
        note: string | null;
        created_by_name: string | null;
        created_at: Date | string;
        total_count: string | number;
      }>`
        SELECT
          d.id, d.direction, d.amount, d.drawing_date, d.cash_source,
          d.source_account_id, a.code AS source_account_code, a.name_ar AS source_account_name,
          d.cashier_shift_id, d.journal_entry_id, d.note,
          u.username AS created_by_name, d.created_at,
          COUNT(*) OVER() AS total_count
        FROM treasury_owner_drawings d
        LEFT JOIN accounting_accounts a ON a.id = d.source_account_id AND a.tenant_id = d.tenant_id
        LEFT JOIN users u ON u.id = d.created_by AND u.tenant_id = d.tenant_id
        WHERE d.tenant_id = ${scope.tenantId}
        ORDER BY d.drawing_date DESC, d.id DESC
        LIMIT ${pageSize} OFFSET ${offset}
      `.execute(this.deps.db),
      sql<{
        total_withdrawals: string | number;
        total_injections: string | number;
        ytd_withdrawals: string | number;
        ytd_injections: string | number;
      }>`
        SELECT
          COALESCE(SUM(CASE WHEN direction = 'withdrawal' THEN amount ELSE 0 END), 0) AS total_withdrawals,
          COALESCE(SUM(CASE WHEN direction = 'injection' THEN amount ELSE 0 END), 0) AS total_injections,
          COALESCE(SUM(CASE WHEN direction = 'withdrawal' AND drawing_date >= ${yearStart}::date THEN amount ELSE 0 END), 0) AS ytd_withdrawals,
          COALESCE(SUM(CASE WHEN direction = 'injection' AND drawing_date >= ${yearStart}::date THEN amount ELSE 0 END), 0) AS ytd_injections
        FROM treasury_owner_drawings
        WHERE tenant_id = ${scope.tenantId}
      `.execute(this.deps.db),
      sql<{ net_debit: string | number }>`
        SELECT COALESCE(SUM(l.debit - l.credit), 0) AS net_debit
        FROM journal_entry_lines l
        JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
        JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${scope.tenantId}
          AND j.status = 'posted'
          AND a.code = '3300'
      `.execute(this.deps.db),
      sql<{ net_profit: string | number }>`
        SELECT COALESCE(SUM(
          CASE
            WHEN a.account_type IN ('revenue', 'contra_revenue') THEN l.credit - l.debit
            WHEN a.account_type IN ('expense', 'cogs', 'operating_expenses', 'contra_expense') THEN -(l.debit - l.credit)
            ELSE 0
          END
        ), 0) AS net_profit
        FROM journal_entry_lines l
        JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
        JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${scope.tenantId}
          AND j.status = 'posted'
          AND COALESCE(j.source_type, '') NOT IN ('fiscal_year_closing', 'fiscal_year_reopen')
          AND j.entry_date >= ${yearStart}::date
      `.execute(this.deps.db),
      // Prior-years undistributed profit: retained earnings 3200 (credit-positive,
      // already net of any drawings closed into it at year-end) PLUS prior-years
      // P&L not yet closed into 3200. Including fiscal_year_closing lines in the
      // P&L leg zeroes it once closed, so closed profit is counted exactly once
      // (in 3200) and unclosed profit exactly once (in P&L) — never double.
      sql<{ prior_profit: string | number }>`
        SELECT
          COALESCE(SUM(CASE WHEN a.code = '3200' THEN l.credit - l.debit ELSE 0 END), 0)
          + COALESCE(SUM(
              CASE
                WHEN a.account_type IN ('revenue', 'contra_revenue') THEN l.credit - l.debit
                WHEN a.account_type IN ('expense', 'cogs', 'operating_expenses', 'contra_expense') THEN -(l.debit - l.credit)
                ELSE 0
              END
            ), 0) AS prior_profit
        FROM journal_entry_lines l
        JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
        JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${scope.tenantId}
          AND j.status = 'posted'
          AND (
            a.code = '3200'
            OR (
              j.entry_date < ${yearStart}::date
              AND a.account_type IN ('revenue', 'contra_revenue', 'expense', 'cogs', 'operating_expenses', 'contra_expense')
            )
          )
      `.execute(this.deps.db),
      this.deps.db
        .selectFrom('cashier_shifts')
        .select(['id', 'doc_no', 'expected_cash'])
        .where('tenant_id', '=', scope.tenantId)
        .where('opened_by', '=', auth.userId)
        .where('status', '=', 'open')
        .orderBy('id', 'desc')
        .executeTakeFirst()
        .catch(() => undefined),
    ]);

    const rows = rowsRes.rows.map((r) => ({
      id: String(r.id),
      direction: r.direction,
      amount: this.deps.roundMoney(Number(r.amount || 0), digits),
      date: normalizePgDateOnly(r.drawing_date),
      cashSource: r.cash_source,
      sourceAccountId: String(r.source_account_id),
      sourceAccountCode: r.source_account_code || '',
      sourceAccountName: r.source_account_name || '',
      cashierShiftId: r.cashier_shift_id ? String(r.cashier_shift_id) : null,
      journalEntryId: r.journal_entry_id ? Number(r.journal_entry_id) : null,
      note: r.note || '',
      createdBy: r.created_by_name || '',
      createdAt: r.created_at,
    }));

    const totalItems = rowsRes.rows.length > 0 ? Number(rowsRes.rows[0].total_count) : 0;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const sum = summaryRes.rows[0];
    const totalWithdrawals = this.deps.roundMoney(Number(sum?.total_withdrawals || 0), digits);
    const totalInjections = this.deps.roundMoney(Number(sum?.total_injections || 0), digits);
    const ytdWithdrawals = this.deps.roundMoney(Number(sum?.ytd_withdrawals || 0), digits);
    const ytdInjections = this.deps.roundMoney(Number(sum?.ytd_injections || 0), digits);

    const equityAccountBalance = this.deps.roundMoney(Number(eqBalanceRes.rows[0]?.net_debit || 0), digits);
    const currentYearNetProfit = this.deps.roundMoney(Number(netProfitRes.rows[0]?.net_profit || 0), digits);
    const priorYearsProfit = this.deps.roundMoney(Number(priorProfitRes.rows[0]?.prior_profit || 0), digits);
    const totalAvailableProfit = this.deps.roundMoney(priorYearsProfit + currentYearNetProfit, digits);
    // Remainder still available to withdraw: all-years profit minus the open
    // 3300 debit balance (drawings already closed into 3200 are inside priorYearsProfit).
    const remainingAfterDrawings = this.deps.roundMoney(totalAvailableProfit - equityAccountBalance, digits);
    let actorShiftExpectedCash: number | null = null;
    if (openShiftRow?.id) {
      actorShiftExpectedCash = this.deps.roundMoney(
        this.deps.cashDrawerService
          ? await this.deps.cashDrawerService
              .computeShiftExpectedCash(Number(openShiftRow.id), auth)
              .catch(() => Number(openShiftRow.expected_cash || 0))
          : Number(openShiftRow.expected_cash || 0),
        digits,
      );
    }

    return {
      drawings: rows,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages,
        rangeStart: totalItems > 0 ? offset + 1 : 0,
        rangeEnd: totalItems > 0 ? Math.min(offset + rows.length, totalItems) : 0,
      },
      summary: {
        totalWithdrawals,
        totalInjections,
        netDrawings: this.deps.roundMoney(totalWithdrawals - totalInjections, digits),
        currentYearWithdrawals: ytdWithdrawals,
        currentYearInjections: ytdInjections,
        currentYearNetDrawings: this.deps.roundMoney(ytdWithdrawals - ytdInjections, digits),
        equityAccountBalance,
        currentYearNetProfit,
        priorYearsProfit,
        totalAvailableProfit,
        remainingAfterDrawings,
        currentYear,
      },
      actorOpenShift: openShiftRow?.id
        ? {
            id: Number(openShiftRow.id),
            docNo: String(openShiftRow.doc_no || `SHIFT-${openShiftRow.id}`),
            expectedCash: actorShiftExpectedCash ?? 0,
          }
        : null,
    };
  }

  async createOwnerDrawing(payload: CreateOwnerDrawingDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    if (auth.role === 'cashier') {
      throw new AppError('تسجيل مسحوبات وإيداعات المالك متاح للإدارة أو المدير فقط', 'OWNER_DRAWING_FORBIDDEN', 403);
    }
    const digits = this.deps.currencyMoneyDigits(await this.deps.tenantBaseCurrency(this.deps.db, scope.tenantId));
    const requestedAmount = Number(payload.amount);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new AppError('مبلغ الحركة يجب أن يكون أكبر من صفر', 'INVALID_DRAWING_AMOUNT', 400);
    }
    let minorAmount: number;
    let amount: number;
    try {
      minorAmount = this.deps.toMinorUnits(requestedAmount, digits);
      amount = this.deps.fromMinorUnits(minorAmount, digits);
    } catch {
      throw new AppError('مبلغ الحركة لا يطابق الكسور العشرية لعملة المنشأة', 'INVALID_DRAWING_PRECISION', 400);
    }
    const requestKey = String(payload.requestKey || '').trim();
    if (requestKey.length < 8 || requestKey.length > 160) {
      throw new AppError('مفتاح منع التكرار مطلوب', 'DRAWING_REQUEST_KEY_REQUIRED', 400);
    }
    const drawingDate = new Date(payload.date);
    if (!Number.isFinite(drawingDate.getTime())) {
      throw new AppError('تاريخ الحركة غير صالح', 'INVALID_DRAWING_DATE', 400);
    }
    const dayCheck = checkClientBusinessDay(payload.date, await getTenantTimezone(this.deps.db, scope.tenantId), {
      minDayOffset: -CLIENT_BUSINESS_DATE_PAST_DAYS,
      maxDayOffset: 0,
    });
    if (!dayCheck.ok) {
      throw new AppError('تاريخ الحركة خارج النطاق الزمني المسموح', 'DRAWING_DATE_OUT_OF_RANGE', 400);
    }
    const direction = payload.direction;
    const cashSource = payload.cashSource;
    const note = String(payload.note || '').trim();

    const result = await this.deps.tx.runInTransaction(this.deps.db, async (trx) => {
      await this.deps.lockAccountingPeriod(trx, scope.tenantId);
      await this.deps.accountingPosting.ensureTenantFoundationForScope(trx, scope);

      const prior = await trx
        .selectFrom('treasury_owner_drawings')
        .select(['id', 'direction', 'amount', 'cash_source', 'source_account_id', 'journal_entry_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('request_key', '=', requestKey)
        .forUpdate()
        .executeTakeFirst();
      if (prior) {
        const same =
          prior.direction === direction &&
          this.deps.toMinorUnits(Number(prior.amount), digits) === minorAmount &&
          prior.cash_source === cashSource;
        if (!same) {
          throw new AppError('مفتاح العملية مستخدم مسبقاً ببيانات مختلفة', 'DRAWING_IDEMPOTENCY_CONFLICT', 409);
        }
        return {
          drawingId: Number(prior.id),
          journalEntryId: Number(prior.journal_entry_id || 0),
          idempotent: true,
        };
      }

      const equityAccountId = await this.deps.accountingPosting.resolveSystemAccountByCode(trx, scope.tenantId, '3300');
      const settings = await trx
        .selectFrom('accounting_settings')
        .select(['cash_account_id', 'bank_account_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', 1)
        .executeTakeFirst();

      let sourceAccountId = 0;
      let sourceAccountCode = '';
      let sourceAccountName = '';
      let openShiftId: number | null = null;
      let effectiveBranchId = payload.branchId ? Number(payload.branchId) : null;
      let effectiveLocationId = payload.locationId ? Number(payload.locationId) : null;

      if (cashSource === 'cash_drawer') {
        const openShift = await trx
          .selectFrom('cashier_shifts')
          .select(['id', 'branch_id', 'location_id', 'expected_cash'])
          .where('tenant_id', '=', scope.tenantId)
          .where('opened_by', '=', auth.userId)
          .where('status', '=', 'open')
          .orderBy('id', 'desc')
          .forUpdate()
          .executeTakeFirst();
        if (!openShift?.id) {
          throw new AppError(
            'يجب فتح وردية كاشير باسمك أولاً لتسجيل سحب أو إيداع من درج الوردية',
            'OPEN_SHIFT_REQUIRED',
            400,
          );
        }
        openShiftId = Number(openShift.id);
        if (effectiveBranchId == null && openShift.branch_id != null) effectiveBranchId = Number(openShift.branch_id);
        if (effectiveLocationId == null && openShift.location_id != null)
          effectiveLocationId = Number(openShift.location_id);

        if (direction === 'withdrawal') {
          const expectedCash = this.deps.cashDrawerService
            ? await this.deps.cashDrawerService.computeShiftExpectedCash(openShiftId, auth, trx)
            : Number(openShift.expected_cash || 0);
          assertCashDrawerSufficientForPayout({ amount, expectedCash, digits, blindBalance: false });
        }
        sourceAccountId =
          Number(settings?.cash_account_id || 0) ||
          (await this.deps.accountingPosting.resolveSystemAccountByCode(trx, scope.tenantId, '1110'));
      } else if (cashSource === 'main_treasury') {
        sourceAccountId = await requireMainTreasuryAccountId(trx, scope.tenantId);
      } else {
        sourceAccountId =
          payload.sourceAccountId && Number(payload.sourceAccountId) > 0
            ? Number(payload.sourceAccountId)
            : Number(settings?.bank_account_id || 0) ||
              (await this.deps.accountingPosting.resolveSystemAccountByCode(trx, scope.tenantId, '1120'));
      }

      const sourceAccount = await trx
        .selectFrom('accounting_accounts')
        .select(['id', 'code', 'name_ar', 'account_type', 'normal_balance', 'is_cash_bank', 'is_active'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', sourceAccountId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !sourceAccount ||
        !sourceAccount.is_active ||
        sourceAccount.account_type !== 'asset' ||
        sourceAccount.normal_balance !== 'debit' ||
        !sourceAccount.is_cash_bank
      ) {
        throw new AppError('حساب النقدية أو البنك المحدد غير صالح أو غير نشط', 'TREASURY_ACCOUNT_NOT_FOUND', 400);
      }
      sourceAccountCode = String(sourceAccount.code || '');
      sourceAccountName = String(sourceAccount.name_ar || sourceAccountCode);
      if (
        cashSource === 'bank' &&
        (sourceAccountCode === '1110' ||
          (settings?.cash_account_id && Number(settings.cash_account_id) === sourceAccountId))
      ) {
        throw new AppError(
          'لا يمكن السحب من حساب درج الكاشير عبر خيار البنك؛ اختر درج الوردية المفتوحة',
          'INVALID_DRAWING_SOURCE_ACCOUNT',
          400,
        );
      }

      // Physical safe (1111) withdrawal must never drive the safe negative.
      if (direction === 'withdrawal' && cashSource === 'main_treasury') {
        const balRes = await sql<{ bal: string | number }>`
          SELECT COALESCE(SUM(l.debit - l.credit), 0) AS bal
          FROM journal_entry_lines l
          JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
          WHERE l.tenant_id = ${scope.tenantId}
            AND l.account_id = ${sourceAccountId}
            AND j.status = 'posted'
        `.execute(trx);
        const available = this.deps.roundMoney(Number(balRes.rows[0]?.bal || 0), digits);
        if (this.deps.toMinorUnits(available, digits) < minorAmount) {
          throw new AppError(
            `رصيد الخزينة الرئيسية المتاح (${available.toFixed(digits)}) لا يكفي لسحب مبلغ ${amount.toFixed(digits)}`,
            'INSUFFICIENT_TREASURY_BALANCE',
            409,
          );
        }
      }

      const inserted = await trx
        .insertInto('treasury_owner_drawings')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          direction,
          amount,
          drawing_date: payload.date.slice(0, 10),
          cash_source: cashSource,
          source_account_id: sourceAccountId,
          equity_account_id: equityAccountId,
          cashier_shift_id: openShiftId,
          journal_entry_id: null,
          note: note || null,
          request_key: requestKey,
          branch_id: effectiveBranchId,
          location_id: effectiveLocationId,
          created_by: auth.userId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const drawingId = Number(inserted.id);

      const isWithdrawal = direction === 'withdrawal';
      const labelAr = isWithdrawal ? 'مسحوبات مالك' : 'رد مسحوبات / إيداع مالك';
      const desc = note ? `${labelAr} — ${note}` : `${labelAr} (${sourceAccountName})`;

      const journalEntryId = await this.deps.accountingPosting.postDomainJournal(trx, {
        sourceType: isWithdrawal ? 'owner_drawing' : 'owner_injection',
        sourceId: drawingId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        entryDate: drawingDate,
        description: desc,
        branchId: effectiveBranchId,
        locationId: effectiveLocationId,
        createdBy: auth.userId,
        postedBy: auth.userId,
        cashFlowCategory: 'financing',
        lines: isWithdrawal
          ? [
              {
                accountId: equityAccountId,
                description: desc,
                debit: amount,
                credit: 0,
                partnerType: 'none',
                partnerId: null,
              },
              {
                accountId: sourceAccountId,
                description: `صرف ${desc}`,
                debit: 0,
                credit: amount,
                partnerType: 'none',
                partnerId: null,
              },
            ]
          : [
              {
                accountId: sourceAccountId,
                description: `إيداع ${desc}`,
                debit: amount,
                credit: 0,
                partnerType: 'none',
                partnerId: null,
              },
              {
                accountId: equityAccountId,
                description: desc,
                debit: 0,
                credit: amount,
                partnerType: 'none',
                partnerId: null,
              },
            ],
      });

      await trx
        .updateTable('treasury_owner_drawings')
        .set({ journal_entry_id: journalEntryId })
        .where('id', '=', drawingId)
        .where('tenant_id', '=', scope.tenantId)
        .execute();

      await recordTreasuryTransaction(trx, {
        txnType: isWithdrawal ? 'owner_drawing' : 'owner_injection',
        amount: isWithdrawal ? -amount : amount,
        note: desc,
        referenceType: openShiftId ? 'cashier_shift' : 'owner_drawing',
        referenceId: openShiftId ?? drawingId,
        branchId: effectiveBranchId,
        locationId: effectiveLocationId,
        createdBy: auth.userId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        paymentChannel: openShiftId ? 'cash' : treasuryChannelForAccountCode(sourceAccountCode),
        chartAccountId: sourceAccountId,
        requestKey: `owner-drawing:${drawingId}`,
        moneyDigits: digits,
      });

      if (openShiftId && this.deps.cashDrawerService) {
        const refreshedExpected = await this.deps.cashDrawerService.computeShiftExpectedCash(openShiftId, auth, trx);
        await setCashierShiftExpectedCash(trx, {
          tenantId: scope.tenantId,
          shiftId: openShiftId,
          expectedCash: refreshedExpected,
        });
      }

      await this.deps.audit.logWithExecutor(
        trx,
        labelAr,
        `تم تسجيل ${labelAr} #${drawingId} بمبلغ ${amount.toFixed(digits)} من/إلى [${sourceAccountCode} - ${sourceAccountName}]${note ? ` — ${note}` : ''} بواسطة ${auth.username}`,
        auth,
      );

      if (auth.role !== 'admin' && auth.role !== 'super_admin' && this.deps.ownerAlerts) {
        await this.deps.ownerAlerts.enqueueCashGovernanceAlert(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          kind: 'owner_drawing',
          dedupeKey: `owner-drawing:${drawingId}`,
          titleAr: `تنبيه: تسجيل ${labelAr}`,
          detailsAr: `الحساب: ${sourceAccountCode} - ${sourceAccountName}${note ? ` | الملاحظة: ${note}` : ''}`,
          amount,
          actorName: auth.username,
          severity: 'warning',
          moneyDigits: digits,
        });
      }

      return { drawingId, journalEntryId, idempotent: false };
    });

    return { ok: true, ...result };
  }
}
