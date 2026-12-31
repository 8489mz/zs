import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../database/kysely';
import { AuditService } from '../../core/audit/audit.service';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { KYSELY_DB } from '../../database/database.constants';
import { Database } from '../../database/database.types';
import { TransactionHelper } from '../../database/helpers/transaction.helper';
import { AccountingPostingService } from '../accounting/accounting-posting.service';
import { CashDrawerBalancePort } from '../../common/utils/cash-drawer-balance.port';
import { OwnerAlertPort } from '../../common/utils/owner-alert.port';
import {
  assertCashDrawerSufficientForPayout,
  resolveSupplierCashSource,
} from '../../common/utils/cash-drawer-payout.util';
import { requireMainTreasuryAccountId } from '../../common/utils/main-treasury-account.util';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { CancelExpenseDto } from './dto/cancel-expense.dto';
import { CreateTreasuryTransferDto } from './dto/create-treasury-transfer.dto';
import { CreateOwnerDrawingDto } from './dto/create-owner-drawing.dto';
import { CreateTreasuryReconciliationDto } from './dto/create-treasury-reconciliation.dto';
import { TreasuryOwnerDrawingsService } from './treasury-owner-drawings.service';
import { TreasuryReconciliationService } from './treasury-reconciliation.service';
import type { TreasurySliceDeps } from './treasury-slice-deps';
import { AppError } from '../../common/errors/app-error';
import { getTenantTimezone } from '../../common/utils/tenant-timezone.util';
import { checkClientBusinessDay, CLIENT_BUSINESS_DATE_PAST_DAYS } from '../../common/utils/client-date-bounds.util';
import { canonicalLockIds, lockCashierShiftsAsc } from '../../common/utils/canonical-lock-order';
import { setCashierShiftExpectedCash } from '../../common/utils/cashier-shift-writer';
import {
  recordTreasuryTransaction,
  recordTreasuryTransactions,
  treasuryChannelForAccountCode,
} from '../../common/utils/treasury-transaction-writer';
import { lockAccountingPeriod } from '../accounting/accounting-period-lock';
import { tenantBaseCurrency } from '../accounting/accounting-currency';
import {
  currencyMoneyDigits,
  fromMinorUnits,
  roundMoney,
  toMinorUnits,
} from '../accounting/engines/money-minor-units.engine';

@Injectable()
export class TreasuryService {
  private readonly logger = new Logger(TreasuryService.name);

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly audit: AuditService,
    private readonly accountingPosting: AccountingPostingService,
    @Optional() private readonly cashDrawerService?: CashDrawerBalancePort,
    @Optional() private readonly ownerAlerts?: OwnerAlertPort,
  ) {}

  private ownerDrawingsSliceInstance?: TreasuryOwnerDrawingsService;
  private reconciliationSliceInstance?: TreasuryReconciliationService;

  private get sliceDeps(): TreasurySliceDeps {
    return {
      db: this.db,
      tx: this.tx,
      audit: this.audit,
      accountingPosting: this.accountingPosting,
      cashDrawerService: this.cashDrawerService,
      ownerAlerts: this.ownerAlerts,
      lockAccountingPeriod,
      tenantBaseCurrency,
      currencyMoneyDigits,
      roundMoney,
      toMinorUnits,
      fromMinorUnits,
    };
  }

  listOwnerDrawings(query: Record<string, unknown>, auth: AuthContext): Promise<Record<string, unknown>> {
    this.ownerDrawingsSliceInstance ??= new TreasuryOwnerDrawingsService(this.sliceDeps);
    return this.ownerDrawingsSliceInstance.listOwnerDrawings(query, auth);
  }

  createOwnerDrawing(payload: CreateOwnerDrawingDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.ownerDrawingsSliceInstance ??= new TreasuryOwnerDrawingsService(this.sliceDeps);
    return this.ownerDrawingsSliceInstance.createOwnerDrawing(payload, auth);
  }

  getReconciliationOverview(auth: AuthContext): Promise<Record<string, unknown>> {
    this.reconciliationSliceInstance ??= new TreasuryReconciliationService(this.sliceDeps);
    return this.reconciliationSliceInstance.getReconciliationOverview(auth);
  }

  createReconciliation(payload: CreateTreasuryReconciliationDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.reconciliationSliceInstance ??= new TreasuryReconciliationService(this.sliceDeps);
    return this.reconciliationSliceInstance.createReconciliation(payload, auth);
  }

  async listExpenses(query: Record<string, unknown>, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    const search = String(query.search || '').trim();
    const searchPattern = search ? `%${search}%` : null;

    const page = Math.max(1, Number(query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize || 20)));
    const offset = (page - 1) * pageSize;

    const lastSeenId = Math.max(0, Number(query.lastSeenId || query.lastId || query.cursor || 0));
    const safeOffset = lastSeenId > 0 ? 0 : offset;

    const querySql = search
      ? sql`
          WITH filtered_expenses AS (
            SELECT
              e.id, e.title, e.amount, e.expense_date, e.note, e.branch_id, e.location_id,
              e.cancelled_at, e.cancelled_by, e.cancel_reason,
              b.name AS branch_name, l.name AS location_name, u.username AS created_by_name,
              uc.username AS cancelled_by_name
            FROM expenses e
            LEFT JOIN branches b ON b.id = e.branch_id AND b.tenant_id = ${scope.tenantId}
            LEFT JOIN stock_locations l ON l.id = e.location_id AND l.tenant_id = ${scope.tenantId}
            LEFT JOIN users u ON u.id = e.created_by AND u.tenant_id = ${scope.tenantId}
            LEFT JOIN users uc ON uc.id = e.cancelled_by AND uc.tenant_id = ${scope.tenantId}
            WHERE e.tenant_id = ${scope.tenantId}
            AND COALESCE(to_jsonb(e)->>'cash_source', '') <> 'deferred_payable'
            ${lastSeenId > 0 ? sql`AND e.id < ${lastSeenId}` : sql``}
            AND (
              e.title ILIKE ${searchPattern} OR
              e.note ILIKE ${searchPattern} OR
              u.username ILIKE ${searchPattern} OR
              b.name ILIKE ${searchPattern} OR
              l.name ILIKE ${searchPattern}
            )
          )
          SELECT *, COUNT(*) OVER() as total_count, SUM(CASE WHEN cancelled_at IS NULL THEN amount ELSE 0 END) OVER() as total_amount
          FROM filtered_expenses
          ORDER BY id DESC
          LIMIT ${pageSize} OFFSET ${safeOffset}
        `
      : sql`
          WITH filtered_expenses AS (
            SELECT
              e.id, e.title, e.amount, e.expense_date, e.note, e.branch_id, e.location_id,
              e.cancelled_at, e.cancelled_by, e.cancel_reason,
              b.name AS branch_name, l.name AS location_name, u.username AS created_by_name,
              uc.username AS cancelled_by_name
            FROM expenses e
            LEFT JOIN branches b ON b.id = e.branch_id AND b.tenant_id = ${scope.tenantId}
            LEFT JOIN stock_locations l ON l.id = e.location_id AND l.tenant_id = ${scope.tenantId}
            LEFT JOIN users u ON u.id = e.created_by AND u.tenant_id = ${scope.tenantId}
            LEFT JOIN users uc ON uc.id = e.cancelled_by AND uc.tenant_id = ${scope.tenantId}
            WHERE e.tenant_id = ${scope.tenantId}
            AND COALESCE(to_jsonb(e)->>'cash_source', '') <> 'deferred_payable'
            ${lastSeenId > 0 ? sql`AND e.id < ${lastSeenId}` : sql``}
          )
          SELECT *, COUNT(*) OVER() as total_count, SUM(CASE WHEN cancelled_at IS NULL THEN amount ELSE 0 END) OVER() as total_amount
          FROM filtered_expenses
          ORDER BY id DESC
          LIMIT ${pageSize} OFFSET ${safeOffset}
        `;

    const result = (await querySql.execute(this.db)) as any;

    const rows = result.rows.map((row: any) => ({
      id: String(row.id),
      title: row.title || '',
      amount: Number(row.amount || 0),
      date: row.expense_date,
      note: row.note || '',
      createdBy: row.created_by_name || '',
      cancelledAt: row.cancelled_at || null,
      cancelledBy: row.cancelled_by_name || '',
      cancelReason: row.cancel_reason || '',
      branchId: row.branch_id ? String(row.branch_id) : '',
      branchName: row.branch_name || '',
      locationId: row.location_id ? String(row.location_id) : '',
      locationName: row.location_name || '',
    }));

    const totalItems = result.rows.length > 0 ? Number(result.rows[0].total_count) : 0;
    const totalAmount = result.rows.length > 0 ? Number(result.rows[0].total_amount) : 0;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const nextCursor = result.rows.length === pageSize ? String(result.rows[result.rows.length - 1].id) : null;
    const rangeStart = totalItems > 0 ? (page - 1) * pageSize + 1 : 0;
    const rangeEnd = totalItems > 0 ? Math.min(page * pageSize, totalItems) : 0;

    return {
      expenses: rows,
      pagination: { page, pageSize, totalItems, totalPages, rangeStart, rangeEnd, nextCursor },
      summary: {
        totalItems,
        totalAmount: roundMoney(totalAmount, moneyDigits),
      },
      scope,
    };
  }

  async createExpense(payload: CreateExpenseDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    const requestedAmount = Number(payload.amount);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new AppError('Expense amount must be positive', 'INVALID_EXPENSE_AMOUNT', 400);
    }
    let amount: number;
    let minorAmount: number;
    try {
      minorAmount = toMinorUnits(requestedAmount, digits);
      amount = fromMinorUnits(minorAmount, digits);
    } catch {
      throw new AppError('Expense amount must match the tenant currency minor units', 'INVALID_EXPENSE_PRECISION', 400);
    }
    // Idempotency key: mandatory, client-supplied, no server default --
    // mirroring createTransfer. A missing or short key is a client error,
    // never a silently generated one: a generated key cannot deduplicate
    // the retry it was generated for.
    const requestKey = String(payload.requestKey || '').trim();
    if (requestKey.length < 8 || requestKey.length > 160) {
      throw new AppError('A stable expense request key is required', 'EXPENSE_REQUEST_KEY_REQUIRED', 400);
    }
    const expenseDate = new Date(payload.date);
    if (!Number.isFinite(expenseDate.getTime())) {
      throw new AppError('Expense date is invalid', 'INVALID_EXPENSE_DATE', 400);
    }
    // Single-server-clock rule (P6, RC-5): the expense date posts the
    // journal (entryDate = expense_date), so it must fall inside the
    // tenant's recent window [today-7d, today] — an older or future
    // date is a tampered or mistaken date, not an expense. The closed-
    // period journal re-check remains the backstop for the rest.
    const expenseDay = checkClientBusinessDay(payload.date, await getTenantTimezone(this.db, scope.tenantId), {
      minDayOffset: -CLIENT_BUSINESS_DATE_PAST_DAYS,
      maxDayOffset: 0,
    });
    if (!expenseDay.ok) {
      throw new AppError('Expense date is outside the allowed window', 'EXPENSE_DATE_OUT_OF_RANGE', 400);
    }
    const title = String(payload.title || '').trim();
    const note = String(payload.note || '').trim();
    const branchId = payload.branchId ? Number(payload.branchId) : null;
    const locationId = payload.locationId ? Number(payload.locationId) : null;
    const costCenterId = payload.costCenterId ? Number(payload.costCenterId) : null;
    const samePayload = (row: {
      title: string;
      amount: number;
      expense_date: Date | string;
      note: string;
      branch_id: number | null;
      location_id: number | null;
      cost_center_id: number | null;
      cash_source?: string | null;
    }): boolean => {
      if (String(row.title || '').trim() !== title) return false;
      if (toMinorUnits(Number(row.amount), digits) !== minorAmount) return false;
      if (new Date(row.expense_date).getTime() !== expenseDate.getTime()) return false;
      if (String(row.note || '').trim() !== note) return false;
      if ((row.branch_id == null ? null : Number(row.branch_id)) !== branchId) return false;
      if ((row.location_id == null ? null : Number(row.location_id)) !== locationId) return false;
      if ((row.cost_center_id == null ? null : Number(row.cost_center_id)) !== costCenterId) return false;
      // INV-PROMPT5-IDEMPOTENCY-FINGERPRINT: the cash source is
      // payload identity — the same key replayed from the other
      // drawer/treasury is a conflict, not a silent duplicate.
      // Legacy rows without a stored source compare as unspecified.
      const storedSource = String(row.cash_source || '').trim() || null;
      const requestedSource = String(payload.cashSource || '').trim() || null;
      // An omitted source resolves to the open drawer and is now
      // stored explicitly; its retry omits it again and must match.
      if (storedSource !== requestedSource && !(storedSource === 'cash_drawer' && requestedSource === null)) {
        return false;
      }
      return true;
    };
    const findPrior = async (trx: Kysely<Database>) =>
      sql<{
        id: number;
        title: string;
        amount: number;
        expense_date: Date;
        note: string;
        branch_id: number | null;
        location_id: number | null;
        cost_center_id: number | null;
        cash_source: string | null;
      }>`
      SELECT id, title, amount, expense_date, note, branch_id, location_id, cost_center_id,
             to_jsonb(expenses)->>'cash_source' AS cash_source
      FROM expenses
      WHERE tenant_id = ${scope.tenantId} AND request_key = ${requestKey}
      FOR UPDATE
    `.execute(trx);

    const result = await this.tx.runInTransaction(this.db, async (trx) => {
      await lockAccountingPeriod(trx, scope.tenantId);
      // Idempotency is checked under a row lock. A retry after a committed
      // request returns the original expense instead of creating a second
      // expense and a second journal.
      const existing = await findPrior(trx);
      const prior = existing.rows[0];
      if (prior) {
        if (!samePayload(prior)) {
          throw new AppError(
            'Expense request key was already used with different data',
            'EXPENSE_IDEMPOTENCY_CONFLICT',
            409,
          );
        }
        return { expenseId: Number(prior.id), idempotent: true };
      }
      if (
        branchId &&
        !(await trx
          .selectFrom('branches')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', branchId)
          .executeTakeFirst())
      ) {
        throw new AppError('Branch does not belong to this tenant', 'INVALID_EXPENSE_BRANCH', 400);
      }
      if (
        locationId &&
        !(await trx
          .selectFrom('stock_locations')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', locationId)
          .executeTakeFirst())
      ) {
        throw new AppError('Location does not belong to this tenant', 'INVALID_EXPENSE_LOCATION', 400);
      }
      if (
        costCenterId &&
        !(await trx
          .selectFrom('cost_centers')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', costCenterId)
          .executeTakeFirst())
      ) {
        throw new AppError('Cost center does not belong to this tenant', 'INVALID_EXPENSE_COST_CENTER', 400);
      }
      // The initial idempotency lookup may miss another request whose row
      // was still uncommitted. Re-check AFTER the period lock and the
      // scope validations, right before the insert: this makes same-key
      // simultaneous retries return the committed receipt, without ever
      // attempting a second insert/GL write.
      const visibleAfterChecks = await findPrior(trx);
      const completed = visibleAfterChecks.rows[0];
      if (completed) {
        if (!samePayload(completed)) {
          throw new AppError(
            'Expense request key was already used with different data',
            'EXPENSE_IDEMPOTENCY_CONFLICT',
            409,
          );
        }
        return { expenseId: Number(completed.id), idempotent: true };
      }
      if (payload.cashSource === 'main_treasury' && auth.role === 'cashier') {
        throw new AppError(
          'الصرف من الخزينة الرئيسية متاح للإدارة أو المدير فقط؛ يجب الصرف من درج ورديتك المفتوحة',
          'MAIN_TREASURY_PAYOUT_FORBIDDEN',
          403,
        );
      }
      // INV-DRAWER-NO-NEGATIVE-OUTFLOW: lock caller's open cashier shift when
      // paying an expense from cash_drawer and refuse any payout exceeding live expected cash.
      let openShiftId: number | null = null;
      let openShiftBranchId: number | null = null;
      let openShiftLocationId: number | null = null;
      let openShiftExpectedCash: number | null = null;
      if (this.cashDrawerService || payload.cashSource || auth.role === 'cashier') {
        let shiftQuery = trx
          .selectFrom('cashier_shifts')
          .select(['id', 'branch_id', 'location_id', 'expected_cash'])
          .where('opened_by', '=', auth.userId)
          .where('status', '=', 'open')
          .where('tenant_id', '=', scope.tenantId)
          .orderBy('id', 'desc');
        if (payload.cashSource !== 'main_treasury') {
          shiftQuery = shiftQuery.forUpdate();
        }
        const openShiftRow = await shiftQuery.executeTakeFirst();
        openShiftId = openShiftRow ? Number(openShiftRow.id) : null;
        openShiftBranchId = openShiftRow?.branch_id ? Number(openShiftRow.branch_id) : null;
        openShiftLocationId = openShiftRow?.location_id ? Number(openShiftRow.location_id) : null;
        openShiftExpectedCash = openShiftRow ? Number(openShiftRow.expected_cash || 0) : null;
      }
      if (auth.role === 'cashier' && openShiftId == null) {
        throw new AppError('يجب فتح وردية كاشير أولاً قبل تسجيل مصروف نقدي', 'OPEN_SHIFT_REQUIRED', 400);
      }
      const { cashSource: resolvedCashSource, requiresDrawerCheck } = resolveSupplierCashSource({
        paymentChannel: 'cash',
        requestedCashSource: payload.cashSource,
        hasOpenShift: openShiftId != null,
      });
      let effectiveBranchId = branchId;
      let effectiveLocationId = locationId;
      if (requiresDrawerCheck && openShiftId != null) {
        if (effectiveBranchId != null && openShiftBranchId != null && effectiveBranchId !== openShiftBranchId) {
          throw new AppError('فرع المصروف لا يطابق فرع الوردية المفتوحة الحالية', 'DRAWER_BRANCH_MISMATCH', 400);
        }
        if (effectiveLocationId != null && openShiftLocationId != null && effectiveLocationId !== openShiftLocationId) {
          throw new AppError('موقع/مخزن المصروف لا يطابق موقع الوردية المفتوحة الحالية', 'DRAWER_BRANCH_MISMATCH', 400);
        }
        if (effectiveBranchId == null) effectiveBranchId = openShiftBranchId;
        if (effectiveLocationId == null) effectiveLocationId = openShiftLocationId;
        // INV-EXPENSE-DRAWER-SUFFICIENCY-AND-SOURCE: the sufficiency
        // check is mandatory, never conditional on the optional
        // balance port being wired. With the port, the live
        // recomputation judges; without it, the shift's stored
        // expected_cash read under the row lock above judges. An
        // unwired deployment must not pay drawer cash unchecked.
        const expectedCash = this.cashDrawerService
          ? await this.cashDrawerService.computeShiftExpectedCash(openShiftId, auth, trx)
          : Number(openShiftExpectedCash || 0);
        assertCashDrawerSufficientForPayout({
          amount,
          expectedCash,
          digits,
          blindBalance: auth.role === 'cashier',
        });
      }

      const insert = resolvedCashSource
        ? await sql<{ id: number }>`
            INSERT INTO expenses (title, amount, expense_date, note, branch_id, location_id, cost_center_id, cash_source, created_by, tenant_id, account_id, request_key)
            VALUES (
              ${title},
              ${amount},
              ${expenseDate},
              ${note},
              ${effectiveBranchId},
              ${effectiveLocationId},
              ${costCenterId},
              ${resolvedCashSource},
              ${auth.userId},
              ${scope.tenantId},
              ${scope.accountId},
              ${requestKey}
            )
            RETURNING id
          `.execute(trx)
        : await sql<{ id: number }>`
            INSERT INTO expenses (title, amount, expense_date, note, branch_id, location_id, cost_center_id, created_by, tenant_id, account_id, request_key)
            VALUES (
              ${title},
              ${amount},
              ${expenseDate},
              ${note},
              ${effectiveBranchId},
              ${effectiveLocationId},
              ${costCenterId},
              ${auth.userId},
              ${scope.tenantId},
              ${scope.accountId},
              ${requestKey}
            )
            RETURNING id
          `.execute(trx);

      const expenseId = Number(insert.rows[0]?.id || 0);
      const expenseCashSourceSuffix =
        resolvedCashSource === 'main_treasury' && payload.cashSource === 'main_treasury' ? ' - الخزينة الرئيسية' : '';

      await recordTreasuryTransaction(trx, {
        txnType: 'expense',
        amount: -amount,
        note: 'مصروف: ' + title + expenseCashSourceSuffix,
        referenceType: 'expense',
        referenceId: expenseId,
        branchId: effectiveBranchId,
        locationId: effectiveLocationId,
        createdBy: auth.userId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        paymentChannel: 'cash',
        ...(resolvedCashSource === 'main_treasury'
          ? { chartAccountId: await requireMainTreasuryAccountId(trx, scope.tenantId) }
          : {}),
      });

      // Source-of-truth accounting post is the expense document itself.
      // Treasury transaction is an operational cash movement side-effect for the same expense.
      const accountingResult = await this.accountingPosting.postExpense(trx, expenseId, auth);
      if (!accountingResult.journalEntryId) throw new Error(`Expense ${expenseId} has no journal entry`);
      if (accountingResult.posted) {
        this.logger.log(
          `Posted expense journal for expense ${expenseId} with entry ${accountingResult.journalEntryId}`,
        );
      } else {
        this.logger.warn(
          `Skipped expense journal posting for expense ${expenseId}; existing entry ${accountingResult.journalEntryId ?? 'none'}`,
        );
      }
      // Audit inside the transaction (non-idempotent path only): a
      // failure rolls the expense and its journal back, so the client
      // retry the idempotency key guards against stays safe and no
      // committed expense is left unaudited.
      await this.audit.logWithExecutor(
        trx,
        'تسجيل مصروف',
        `تم تسجيل مصروف #${expenseId} — ${title} — ${amount.toFixed(digits)} بواسطة ${auth.username}`,
        auth,
      );
      return { expenseId, idempotent: false };
    });
    return { ok: true, ...(await this.listExpenses({}, auth)) };
  }

  /**
   * INV-EXPENSE-CANCEL-REVERSAL: cancel a posted expense without ever
   * deleting or rewriting its journal. One transaction posts a
   * REVERSING journal (Dr cash / Cr the expense account, linked to the
   * original entry), writes a compensating +amount treasury row so the
   * drawer cash is restored, and stamps the expense row cancelled.
   * The close-screen disbursed total drops by the amount because
   * computeShiftExpensesTotal excludes cancelled expenses -- a
   * treasury row alone could not move it (the shift-movement query
   * only reads reference_type 'cashier_shift' rows).
   *
   * Idempotency: the expense row is locked FOR UPDATE and the
   * cancelled marker is the guard. A second cancel returns ok with
   * alreadyCancelled and the original reversal entry id instead of
   * posting twice; the posting layer's reversalOfEntryId check is the
   * concurrent backstop.
   */
  async cancelExpense(
    expenseId: number,
    payload: CancelExpenseDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    if (!['admin', 'super_admin', 'manager'].includes(String(auth.role || '').trim())) {
      throw new AppError('إلغاء المصروفات متاح للإدارة أو المدير فقط', 'EXPENSE_CANCEL_FORBIDDEN', 403);
    }
    if (!Number.isInteger(expenseId) || expenseId <= 0) {
      throw new AppError('Expense was not found', 'EXPENSE_NOT_FOUND', 404);
    }
    const reason = String(payload?.reason || '')
      .trim()
      .slice(0, 500);

    const findReversalEntryId = async (trx: Kysely<Database>): Promise<number | null> => {
      const row = await sql<{ id: number }>`
        SELECT id FROM journal_entries
        WHERE tenant_id = ${scope.tenantId} AND source_type = 'expense_reversal' AND source_id = ${expenseId}
        AND status = 'posted' ORDER BY id DESC LIMIT 1
      `.execute(trx);
      return row.rows[0] ? Number(row.rows[0].id) : null;
    };

    const result = await this.tx.runInTransaction(this.db, async (trx) => {
      await lockAccountingPeriod(trx, scope.tenantId);
      // The row lock serializes concurrent cancels of the same expense:
      // the second caller blocks here, then sees cancelled_at set.
      const existing = await sql<{
        id: number;
        title: string;
        amount: number;
        branch_id: number | null;
        location_id: number | null;
        created_by: number | null;
        created_at: Date | string | null;
        cash_source: string | null;
        cancelled_at: Date | string | null;
      }>`
        SELECT id, title, amount, branch_id, location_id, created_by, created_at,
               to_jsonb(expenses)->>'cash_source' AS cash_source, cancelled_at
        FROM expenses
        WHERE tenant_id = ${scope.tenantId} AND id = ${expenseId}
        FOR UPDATE
      `.execute(trx);
      const expense = existing.rows[0];
      if (!expense) {
        throw new AppError('Expense was not found', 'EXPENSE_NOT_FOUND', 404);
      }
      if (expense.cash_source === 'deferred_payable') {
        throw new AppError(
          'هذا مصروف مستحق آجل على مورد وليس مصروفاً نقدياً؛ يلغى من مستند الاستحقاق الأصلي لا من الخزينة.',
          'EXPENSE_DEFERRED_PAYABLE',
          422,
        );
      }
      if (expense.cancelled_at) {
        return { expenseId, journalEntryId: await findReversalEntryId(trx), alreadyCancelled: true };
      }
      const amount = Number(expense.amount || 0);
      if (!(amount > 0)) {
        throw new AppError('Expense amount must be positive', 'INVALID_EXPENSE_AMOUNT', 400);
      }
      const title = String(expense.title || '').trim();
      let openShiftToRefresh: number | null = null;
      if (expense.cash_source !== 'main_treasury' && Number(expense.created_by || 0) > 0 && expense.created_at) {
        const shiftTableCheck = await sql<{ exists: string | null }>`
          SELECT to_regclass('public.cashier_shifts')::text AS exists
        `.execute(trx);
        if (shiftTableCheck.rows[0]?.exists) {
          const shiftRes = await sql<{ id: number; status: string }>`
            SELECT id, status FROM cashier_shifts
            WHERE tenant_id = ${scope.tenantId}
              AND opened_by = ${Number(expense.created_by)}
              AND created_at <= ${expense.created_at}
              AND (closed_at IS NULL OR closed_at >= ${expense.created_at})
              AND (${expense.branch_id}::int IS NULL OR branch_id IS NULL OR branch_id = ${expense.branch_id})
            ORDER BY id DESC
            LIMIT 1
            FOR UPDATE
          `.execute(trx);
          const linkedShift = shiftRes.rows[0];
          if (linkedShift) {
            if (String(linkedShift.status || '') !== 'open') {
              throw new AppError(
                'لا يمكن إلغاء مصروف مدفوع من درج وردية مغلقة أو قيد المراجعة حتى لا يختل تطابق الدرج والأستاذ العام',
                'EXPENSE_SHIFT_CLOSED',
                409,
              );
            }
            openShiftToRefresh = Number(linkedShift.id);
          }
        }
      }

      const reversal = await this.accountingPosting.postExpenseReversal(trx, expenseId, reason, auth);
      if (!reversal.journalEntryId) {
        throw new AppError('Expense journal was not found, so it cannot be reversed', 'EXPENSE_JOURNAL_NOT_FOUND', 409);
      }

      // The reversal mirrors the account the original row actually hit, so
      // that account nets to zero even for expenses recorded before the
      // main-treasury account was stamped.
      const originalCashRow = await sql<{ chart_account_id: string | null }>`
        SELECT to_jsonb(treasury_transactions)->>'chart_account_id' AS chart_account_id
        FROM treasury_transactions
        WHERE tenant_id = ${scope.tenantId} AND reference_type = 'expense' AND reference_id = ${expenseId}
        ORDER BY id ASC LIMIT 1
      `.execute(trx);
      const originalChartAccountId = Number(originalCashRow.rows[0]?.chart_account_id || 0);

      // Compensating drawer movement: the cash physically returns to
      // the drawer. Mirrors the original -amount 'expense' row, with
      // its own reference type so no shift query double-counts it --
      // the shift math attributes expenses through the expenses table,
      // which now excludes this cancelled row.
      await recordTreasuryTransaction(trx, {
        txnType: 'expense_reversal',
        amount,
        note: 'إلغاء مصروف: ' + title,
        referenceType: 'expense_reversal',
        referenceId: expenseId,
        branchId: expense.branch_id,
        locationId: expense.location_id,
        createdBy: auth.userId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        paymentChannel: 'cash',
        ...(originalChartAccountId > 0 ? { chartAccountId: originalChartAccountId } : {}),
      });

      await sql`
        UPDATE expenses
        SET cancelled_at = NOW(), cancelled_by = ${auth.userId}, cancel_reason = ${reason || null}
        WHERE id = ${expenseId} AND tenant_id = ${scope.tenantId}
      `.execute(trx);

      if (openShiftToRefresh && this.cashDrawerService) {
        const refreshedExpected = await this.cashDrawerService.computeShiftExpectedCash(openShiftToRefresh, auth, trx);
        await setCashierShiftExpectedCash(trx, {
          tenantId: scope.tenantId,
          shiftId: openShiftToRefresh,
          expectedCash: refreshedExpected,
        });
      }

      // Audit inside the transaction (first-cancel path only): a
      // failure rolls the cancellation, reversal journal and
      // compensating row back instead of leaving them unaudited.
      await this.audit.logWithExecutor(
        trx,
        'إلغاء مصروف',
        `تم إلغاء مصروف #${expenseId} — قيد عكسي #${reversal.journalEntryId} بواسطة ${auth.username}`,
        auth,
      );
      return { expenseId, journalEntryId: reversal.journalEntryId, alreadyCancelled: false };
    });
    return { ok: true, ...result, ...(await this.listExpenses({}, auth)) };
  }

  async createTransfer(payload: CreateTreasuryTransferDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    if (auth.role === 'cashier') {
      throw new AppError(
        'التحويل بين حسابات الخزينة والبنوك متاح للإدارة أو المدير فقط؛ استخدم شاشة درج النقدية لحركات الوردية',
        'TREASURY_TRANSFER_FORBIDDEN',
        403,
      );
    }
    const fromAccountId = Number(payload.fromAccountId);
    const toAccountId = Number(payload.toAccountId);
    const requestedAmount = Number(payload.amount);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new AppError('Transfer amount must be greater than zero', 'INVALID_TRANSFER_AMOUNT', 400);
    }
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    let minorAmount: number;
    try {
      minorAmount = toMinorUnits(requestedAmount, moneyDigits);
    } catch {
      throw new AppError(
        'Transfer amount must match the tenant currency minor units',
        'INVALID_TRANSFER_PRECISION',
        400,
      );
    }
    const amount = fromMinorUnits(minorAmount, moneyDigits);
    const requestKey = String(payload.requestKey || '').trim();
    if (!Number.isInteger(fromAccountId) || !Number.isInteger(toAccountId) || fromAccountId === toAccountId) {
      throw new AppError(
        'Source and destination accounts must be different valid accounts',
        'INVALID_TRANSFER_ACCOUNTS',
        400,
      );
    }
    if (requestKey.length < 8 || requestKey.length > 160) {
      throw new AppError('A stable transfer request key is required', 'TRANSFER_REQUEST_KEY_REQUIRED', 400);
    }

    const result = await this.tx.runInTransaction(this.db, async (trx) => {
      await lockAccountingPeriod(trx, scope.tenantId);
      // Idempotency is checked under a row lock. A retry after a committed request
      // returns the original transfer instead of creating a second ledger movement.
      const existing = await sql<{
        id: number;
        from_account_id: number;
        to_account_id: number;
        amount: number;
        journal_entry_id: number | null;
      }>`
        SELECT id, from_account_id, to_account_id, amount, journal_entry_id
        FROM treasury_transfers
        WHERE tenant_id = ${scope.tenantId} AND request_key = ${requestKey}
        FOR UPDATE
      `.execute(trx);
      const prior = existing.rows[0];
      if (prior) {
        if (
          Number(prior.from_account_id) !== fromAccountId ||
          Number(prior.to_account_id) !== toAccountId ||
          toMinorUnits(Number(prior.amount), moneyDigits) !== minorAmount
        ) {
          throw new AppError(
            'Transfer request key was already used with different data',
            'TRANSFER_IDEMPOTENCY_CONFLICT',
            409,
          );
        }
        return { transferId: Number(prior.id), journalEntryId: Number(prior.journal_entry_id || 0), idempotent: true };
      }

      // Drawer-cash reserve (Core Pack 4 Axis 2): when the source is
      // the tenant drawer cash account (settings cash account, else
      // code 1110), the open shifts' expected cash is physically in
      // the drawers and is NOT transferable treasury cash. Lock the
      // open shifts ascending BEFORE the chart accounts (canonical
      // order: shifts, then accounts) and deduct their expected
      // cash from the available GL balance below.
      let drawerReserveMinor = 0;
      let drawerReserve = 0;
      const sourceHint = await sql<{ code: string; cash_account_id: number | null }>`
        SELECT a.code,
               (SELECT cash_account_id FROM accounting_settings
                 WHERE accounting_settings.tenant_id = ${scope.tenantId} LIMIT 1) AS cash_account_id
        FROM accounting_accounts a
        WHERE a.tenant_id = ${scope.tenantId} AND a.id = ${fromAccountId}
      `.execute(trx);
      const hint = sourceHint.rows[0];
      const isDrawerCashSource = Boolean(
        hint && (Number(hint.cash_account_id || 0) === fromAccountId || String(hint.code) === '1110'),
      );
      if (isDrawerCashSource) {
        const openShiftIds = await trx
          .selectFrom('cashier_shifts')
          .select(['id'])
          .where('tenant_id', '=', scope.tenantId)
          .where('status', '=', 'open')
          .orderBy('id', 'asc')
          .execute();
        const lockedShifts = await lockCashierShiftsAsc(
          trx,
          scope.tenantId,
          openShiftIds.map((row) => Number(row.id)),
        );
        drawerReserve = lockedShifts
          .filter((row) => String(row.status) === 'open')
          .reduce((sum, row) => sum + Math.max(0, Number(row.expected_cash || 0)), 0);
        drawerReserveMinor = toMinorUnits(drawerReserve, moneyDigits);
      }

      // Lock both accounts in one canonical order. This is the only lock order
      // used for treasury transfers, so A->B and B->A cannot deadlock.
      const orderedAccountIds = canonicalLockIds([fromAccountId, toAccountId]);
      const accounts = await trx
        .selectFrom('accounting_accounts')
        .select(['id', 'name_ar', 'code'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', 'in', orderedAccountIds)
        .where('account_type', '=', 'asset')
        .where('normal_balance', '=', 'debit')
        .where('is_cash_bank', '=', true)
        .where('is_active', '=', true)
        .forUpdate()
        .orderBy('id', 'asc')
        .execute();
      if (accounts.length !== 2) {
        throw new AppError(
          'Both accounts must be active cash or bank accounts in this tenant',
          'TREASURY_ACCOUNT_NOT_FOUND',
          400,
        );
      }

      // The initial idempotency lookup may miss another request whose row
      // was still uncommitted. Re-check AFTER serializing treasury accounts.
      // This makes same-key simultaneous retries return the committed receipt,
      // without ever attempting a second insert/GL write.
      const visibleAfterLock = await sql<{
        id: number;
        from_account_id: number;
        to_account_id: number;
        amount: number;
        journal_entry_id: number | null;
      }>`
        SELECT id, from_account_id, to_account_id, amount, journal_entry_id
        FROM treasury_transfers
        WHERE tenant_id = ${scope.tenantId} AND request_key = ${requestKey}
        FOR UPDATE
      `.execute(trx);
      const completed = visibleAfterLock.rows[0];
      if (completed) {
        if (
          Number(completed.from_account_id) !== fromAccountId ||
          Number(completed.to_account_id) !== toAccountId ||
          toMinorUnits(Number(completed.amount), moneyDigits) !== minorAmount
        ) {
          throw new AppError(
            'Transfer request key was already used with different data',
            'TRANSFER_IDEMPOTENCY_CONFLICT',
            409,
          );
        }
        return {
          transferId: Number(completed.id),
          journalEntryId: Number(completed.journal_entry_id || 0),
          idempotent: true,
        };
      }

      const balanceResult = await sql<{ balance: string }>`
        SELECT COALESCE(SUM(jel.debit - jel.credit), 0)::numeric AS balance
        FROM journal_entry_lines jel
        INNER JOIN journal_entries je
          ON je.id = jel.journal_entry_id AND je.tenant_id = ${scope.tenantId}
        WHERE jel.tenant_id = ${scope.tenantId}
          AND jel.account_id = ${fromAccountId}
          AND je.status = 'posted'
      `.execute(trx);
      const available = Number(balanceResult.rows[0]?.balance || 0);
      const availableMinor = toMinorUnits(available, moneyDigits) - drawerReserveMinor;
      if (availableMinor < minorAmount) {
        throw new AppError(
          drawerReserveMinor > 0
            ? `رصيد حساب النقدية ${available.toFixed(moneyDigits)}، منه ${drawerReserve.toFixed(moneyDigits)} نقدية متوقعة في أدراج الورديات المفتوحة لا يمكن تحويلها؛ المتاح للتحويل ${fromMinorUnits(Math.max(0, availableMinor), moneyDigits).toFixed(moneyDigits)} فقط. أغلق الورديات أو حوّل مبلغاً أقل.`
            : `Insufficient balance in source treasury (available ${available.toFixed(moneyDigits)})`,
          'INSUFFICIENT_TREASURY_BALANCE',
          400,
        );
      }

      const inserted = await sql<{ id: number }>`
        INSERT INTO treasury_transfers
          (tenant_id, account_id, from_account_id, to_account_id, amount, note, request_key, created_by)
        VALUES
          (${scope.tenantId}, ${scope.accountId}, ${fromAccountId}, ${toAccountId}, ${amount},
           ${String(payload.note || '').trim()}, ${requestKey}, ${auth.userId})
        RETURNING id
      `.execute(trx);
      const transferId = Number(inserted.rows[0]?.id || 0);
      if (!transferId) throw new AppError('Treasury transfer could not be created', 'TRANSFER_CREATE_FAILED', 500);

      const journalEntryId = await this.accountingPosting.postDomainJournal(trx, {
        sourceType: 'treasury_transfer',
        sourceId: transferId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        entryDate: new Date(),
        description: String(payload.note || `تحويل خزينة إلى الحساب ${toAccountId}`).trim(),
        branchId: null,
        locationId: null,
        createdBy: auth.userId,
        postedBy: auth.userId,
        lines: [
          {
            accountId: toAccountId,
            description: 'استلام تحويل خزينة',
            debit: amount,
            credit: 0,
            partnerType: 'none',
            partnerId: null,
            branchId: null,
            locationId: null,
          },
          {
            accountId: fromAccountId,
            description: 'إرسال تحويل خزينة',
            debit: 0,
            credit: amount,
            partnerType: 'none',
            partnerId: null,
            branchId: null,
            locationId: null,
          },
        ],
      });

      await sql`
        UPDATE treasury_transfers
        SET journal_entry_id = ${journalEntryId}
        WHERE id = ${transferId} AND tenant_id = ${scope.tenantId}
      `.execute(trx);

      await recordTreasuryTransactions(trx, [
        {
          txnType: 'transfer_out',
          amount: -amount,
          note: String(payload.note || '').trim(),
          referenceType: 'treasury_transfer',
          referenceId: transferId,
          returnDocumentId: null,
          branchId: null,
          locationId: null,
          createdBy: auth.userId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          paymentChannel: treasuryChannelForAccountCode(accounts.find((a) => Number(a.id) === fromAccountId)?.code),
          chartAccountId: fromAccountId,
        },
        {
          txnType: 'transfer_in',
          amount,
          note: String(payload.note || '').trim(),
          referenceType: 'treasury_transfer',
          referenceId: transferId,
          returnDocumentId: null,
          branchId: null,
          locationId: null,
          createdBy: auth.userId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          paymentChannel: treasuryChannelForAccountCode(accounts.find((a) => Number(a.id) === toAccountId)?.code),
          chartAccountId: toAccountId,
        },
      ]);

      // Audit inside the transaction (non-idempotent path only): a
      // failure rolls the transfer back instead of erroring after it
      // committed.
      await this.audit.logWithExecutor(
        trx,
        'تحويل خزينة',
        `تم تحويل مبلغ ${amount.toFixed(moneyDigits)} بين حسابين`,
        auth,
      );
      return { transferId, journalEntryId, idempotent: false };
    });
    return { ok: true, ...result };
  }
}
