import { sql } from '../../database/kysely';
import { AppError } from '../../common/errors/app-error';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import {
  recordTreasuryTransaction,
  treasuryChannelForAccountCode,
} from '../../common/utils/treasury-transaction-writer';
import type { CreateTreasuryReconciliationDto } from './dto/create-treasury-reconciliation.dto';
import type { TreasurySliceDeps } from './treasury-slice-deps';

/**
 * Treasury Vault & Channel Count / Reconciliation service.
 *
 * - Compares live GL book balance against actual physical/app counted balance.
 * - Blocks reconciliation of drawer account (1110) while any cashier shift is open
 *   (open drawers must close through CashDrawer first).
 * - For physical safe shortages, supports splitting a portion directly to Owner Drawings (3300)
 *   and booking the unexplained remainder to Cash Short (7210) — overages to Cash Over (7110).
 * - For bank/wallet accounts, lets the operator classify variance as Bank Fee (6800),
 *   Owner Drawing (3300), Adjustment Loss (7200), or Other Income (7100).
 * - Always writes BOTH the GL journal (`treasury_count_adjustment`) AND a matching
 *   `treasury_transactions` row with `chartAccountId` so TREASURY_GL_RECONCILIATION stays zero-drift.
 */
export class TreasuryReconciliationService {
  constructor(private readonly deps: TreasurySliceDeps) {}

  async getReconciliationOverview(auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const digits = this.deps.currencyMoneyDigits(await this.deps.tenantBaseCurrency(this.deps.db, scope.tenantId));

    const [accountsRes, openShiftsRes, historyRes, settingsRow] = await Promise.all([
      sql<{
        id: number;
        code: string;
        name_ar: string;
        name_en: string | null;
        balance: string | number;
      }>`
        SELECT
          a.id,
          a.code,
          a.name_ar,
          a.name_en,
          COALESCE(SUM(CASE WHEN j.status = 'posted' THEN l.debit - l.credit ELSE 0 END), 0) AS balance
        FROM accounting_accounts a
        LEFT JOIN journal_entry_lines l ON l.account_id = a.id AND l.tenant_id = a.tenant_id
        LEFT JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id AND j.status = 'posted'
        WHERE a.tenant_id = ${scope.tenantId}
          AND a.is_active = TRUE
          AND a.is_cash_bank = TRUE
          AND a.account_type = 'asset'
          AND a.normal_balance = 'debit'
        GROUP BY a.id, a.code, a.name_ar, a.name_en
        ORDER BY a.code ASC
      `.execute(this.deps.db),
      sql<{ open_count: string | number; expected_total: string | number }>`
        SELECT COUNT(*) AS open_count, COALESCE(SUM(expected_cash), 0) AS expected_total
        FROM cashier_shifts
        WHERE tenant_id = ${scope.tenantId} AND status = 'open'
      `.execute(this.deps.db),
      sql<{
        id: number;
        chart_account_id: number;
        account_code: string | null;
        account_name: string | null;
        book_balance: string | number;
        counted_balance: string | number;
        variance: string | number;
        owner_drawing_portion: string | number;
        variance_classification: string;
        reason: string;
        journal_entry_id: number | null;
        created_by_name: string | null;
        created_at: Date | string;
      }>`
        SELECT
          r.id, r.chart_account_id, a.code AS account_code, a.name_ar AS account_name,
          r.book_balance, r.counted_balance, r.variance, r.owner_drawing_portion,
          r.variance_classification, r.reason, r.journal_entry_id,
          u.username AS created_by_name, r.created_at
        FROM treasury_reconciliations r
        LEFT JOIN accounting_accounts a ON a.id = r.chart_account_id AND a.tenant_id = r.tenant_id
        LEFT JOIN users u ON u.id = r.created_by AND u.tenant_id = r.tenant_id
        WHERE r.tenant_id = ${scope.tenantId}
        ORDER BY r.id DESC
        LIMIT 30
      `.execute(this.deps.db),
      this.deps.db
        .selectFrom('accounting_settings')
        .select(['cash_account_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', 1)
        .executeTakeFirst()
        .catch(() => undefined),
    ]);

    const openShiftCount = Number(openShiftsRes.rows[0]?.open_count || 0);
    const openShiftsExpectedCash = this.deps.roundMoney(Number(openShiftsRes.rows[0]?.expected_total || 0), digits);
    const drawerAccountId = Number(settingsRow?.cash_account_id || 0);

    const accounts = accountsRes.rows.map((a) => {
      const code = String(a.code || '');
      const isDrawer = (drawerAccountId > 0 && Number(a.id) === drawerAccountId) || code === '1110';
      const isPhysicalCash = isDrawer || code === '1111';
      return {
        id: String(a.id),
        code,
        nameAr: a.name_ar,
        nameEn: a.name_en || '',
        bookBalance: this.deps.roundMoney(Number(a.balance || 0), digits),
        isDrawerAccount: isDrawer,
        isPhysicalCash,
        lockedByOpenShift: isDrawer && openShiftCount > 0,
      };
    });

    const reconciliations = historyRes.rows.map((r) => ({
      id: String(r.id),
      accountId: String(r.chart_account_id),
      accountCode: r.account_code || '',
      accountName: r.account_name || '',
      bookBalance: this.deps.roundMoney(Number(r.book_balance || 0), digits),
      countedBalance: this.deps.roundMoney(Number(r.counted_balance || 0), digits),
      variance: this.deps.roundMoney(Number(r.variance || 0), digits),
      ownerDrawingPortion: this.deps.roundMoney(Number(r.owner_drawing_portion || 0), digits),
      varianceClassification: r.variance_classification,
      reason: r.reason,
      journalEntryId: r.journal_entry_id ? Number(r.journal_entry_id) : null,
      createdBy: r.created_by_name || '',
      createdAt: r.created_at,
    }));

    return {
      accounts,
      openShiftCount,
      openShiftsExpectedCash,
      reconciliations,
    };
  }

  async createReconciliation(
    payload: CreateTreasuryReconciliationDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    if (auth.role === 'cashier') {
      throw new AppError('جرد ومطابقة الخزينة متاح للإدارة أو المدير فقط', 'TREASURY_RECONCILIATION_FORBIDDEN', 403);
    }
    const digits = this.deps.currencyMoneyDigits(await this.deps.tenantBaseCurrency(this.deps.db, scope.tenantId));
    const accountId = Number(payload.accountId);
    const reason = String(payload.reason || '').trim();
    const requestKey = String(payload.requestKey || '').trim();
    if (!Number.isInteger(accountId) || accountId <= 0) {
      throw new AppError('حساب الخزينة أو البنك غير صالح', 'TREASURY_ACCOUNT_NOT_FOUND', 400);
    }
    if (reason.length < 3) {
      throw new AppError('يجب كتابة سبب واضح للتسوية والجرد', 'RECONCILIATION_REASON_REQUIRED', 400);
    }
    if (requestKey.length < 8 || requestKey.length > 160) {
      throw new AppError('مفتاح منع التكرار مطلوب', 'RECONCILIATION_REQUEST_KEY_REQUIRED', 400);
    }
    const rawCounted = Number(payload.countedBalance);
    if (!Number.isFinite(rawCounted)) {
      throw new AppError('الرصيد الفعلي المعدود غير صالح', 'INVALID_COUNTED_BALANCE', 400);
    }
    const countedBalance = this.deps.roundMoney(rawCounted, digits);
    const rawOwnerPortion = Number(payload.ownerDrawingPortion || 0);
    if (!Number.isFinite(rawOwnerPortion) || rawOwnerPortion < 0) {
      throw new AppError('مبلغ مسحوبات المالك يجب ألا يكون سالباً', 'INVALID_OWNER_DRAWING_PORTION', 400);
    }
    const ownerDrawingPortion = this.deps.roundMoney(rawOwnerPortion, digits);

    const result = await this.deps.tx.runInTransaction(this.deps.db, async (trx) => {
      await this.deps.lockAccountingPeriod(trx, scope.tenantId);
      await this.deps.accountingPosting.ensureTenantFoundationForScope(trx, scope);

      const prior = await trx
        .selectFrom('treasury_reconciliations')
        .select(['id', 'chart_account_id', 'counted_balance', 'variance', 'journal_entry_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('request_key', '=', requestKey)
        .forUpdate()
        .executeTakeFirst();
      if (prior) {
        if (
          Number(prior.chart_account_id) !== accountId ||
          this.deps.toMinorUnits(Number(prior.counted_balance), digits) !==
            this.deps.toMinorUnits(countedBalance, digits)
        ) {
          throw new AppError('مفتاح الجرد مستخدم مسبقاً ببيانات مختلفة', 'RECONCILIATION_IDEMPOTENCY_CONFLICT', 409);
        }
        return {
          reconciliationId: Number(prior.id),
          journalEntryId: prior.journal_entry_id ? Number(prior.journal_entry_id) : null,
          variance: this.deps.roundMoney(Number(prior.variance || 0), digits),
          idempotent: true,
        };
      }

      const account = await trx
        .selectFrom('accounting_accounts')
        .select(['id', 'code', 'name_ar', 'account_type', 'normal_balance', 'is_cash_bank', 'is_active'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', accountId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !account ||
        !account.is_active ||
        account.account_type !== 'asset' ||
        account.normal_balance !== 'debit' ||
        !account.is_cash_bank
      ) {
        throw new AppError('الحساب المحدد ليس حساب خزينة أو بنك نشطاً', 'TREASURY_ACCOUNT_NOT_FOUND', 400);
      }

      const settings = await trx
        .selectFrom('accounting_settings')
        .select(['cash_account_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', 1)
        .executeTakeFirst();
      const accountCode = String(account.code || '');
      const isDrawer = Number(settings?.cash_account_id || 0) === accountId || accountCode === '1110';
      const isPhysicalCash = isDrawer || accountCode === '1111';

      if (isDrawer) {
        const openShift = await trx
          .selectFrom('cashier_shifts')
          .select(['id'])
          .where('tenant_id', '=', scope.tenantId)
          .where('status', '=', 'open')
          .forUpdate()
          .executeTakeFirst();
        if (openShift?.id) {
          throw new AppError(
            'توجد وردية كاشير مفتوحة حالياً؛ أغلق جميع الورديات المفتوحة من شاشة الدرج النقدي قبل جرد حساب درج الكاشير (1110)',
            'TREASURY_RECONCILIATION_OPEN_SHIFT_BLOCKED',
            409,
          );
        }
      }
      if (isPhysicalCash && countedBalance < 0) {
        throw new AppError('لا يمكن أن يكون الرصيد الفعلي للخزينة النقدية سالباً', 'INVALID_COUNTED_BALANCE', 400);
      }

      const bookRes = await sql<{ bal: string | number }>`
        SELECT COALESCE(SUM(l.debit - l.credit), 0) AS bal
        FROM journal_entry_lines l
        JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${scope.tenantId}
          AND l.account_id = ${accountId}
          AND j.status = 'posted'
      `.execute(trx);
      const bookBalance = this.deps.roundMoney(Number(bookRes.rows[0]?.bal || 0), digits);
      const variance = this.deps.roundMoney(countedBalance - bookBalance, digits);
      const shortage = variance < 0 ? this.deps.roundMoney(Math.abs(variance), digits) : 0;
      const overage = variance > 0 ? variance : 0;

      if (ownerDrawingPortion > 0 && shortage === 0) {
        throw new AppError(
          'تخصيص جزء لمسحوبات المالك يُستخدم في حالة وجود عجز فقط',
          'INVALID_OWNER_DRAWING_PORTION',
          400,
        );
      }
      if (ownerDrawingPortion > shortage + 1e-9) {
        throw new AppError(
          `مبلغ مسحوبات المالك (${ownerDrawingPortion.toFixed(digits)}) يتجاوز قيمة العجز الفعلي (${shortage.toFixed(digits)})`,
          'OWNER_DRAWING_EXCEEDS_SHORTAGE',
          400,
        );
      }

      const classification =
        payload.varianceClassification ||
        (isPhysicalCash ? 'cash_variance' : shortage > 0 ? 'adjustment_loss' : 'other_income');

      const inserted = await trx
        .insertInto('treasury_reconciliations')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          chart_account_id: accountId,
          book_balance: bookBalance,
          counted_balance: countedBalance,
          variance,
          owner_drawing_portion: ownerDrawingPortion,
          variance_classification: classification,
          reason,
          journal_entry_id: null,
          request_key: requestKey,
          created_by: auth.userId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const reconciliationId = Number(inserted.id);

      let journalEntryId: number | null = null;
      if (variance !== 0) {
        const lines: Array<{
          accountId: number;
          description: string;
          debit: number;
          credit: number;
          partnerType: 'none';
          partnerId: null;
        }> = [];

        if (shortage > 0) {
          if (ownerDrawingPortion > 0) {
            const drawingsAccId = await this.deps.accountingPosting.resolveSystemAccountByCode(
              trx,
              scope.tenantId,
              '3300',
            );
            lines.push({
              accountId: drawingsAccId,
              description: `مسحوبات مالك مثبتة أثناء جرد [${accountCode} - ${account.name_ar}] — ${reason}`,
              debit: ownerDrawingPortion,
              credit: 0,
              partnerType: 'none',
              partnerId: null,
            });
          }
          const remainder = this.deps.roundMoney(shortage - ownerDrawingPortion, digits);
          if (remainder > 0) {
            const lossCode =
              classification === 'bank_fee'
                ? '6800'
                : classification === 'owner_drawing'
                  ? '3300'
                  : classification === 'adjustment_loss'
                    ? '7200'
                    : isPhysicalCash
                      ? '7210'
                      : '7200';
            const lossAccId = await this.deps.accountingPosting.resolveSystemAccountByCode(
              trx,
              scope.tenantId,
              lossCode,
            );
            lines.push({
              accountId: lossAccId,
              description: `تسوية عجز جرد [${accountCode} - ${account.name_ar}] — ${reason}`,
              debit: remainder,
              credit: 0,
              partnerType: 'none',
              partnerId: null,
            });
          }
          lines.push({
            accountId,
            description: `تخفيض رصيد [${accountCode} - ${account.name_ar}] بموجب الجرد الفعلي`,
            debit: 0,
            credit: shortage,
            partnerType: 'none',
            partnerId: null,
          });
        } else if (overage > 0) {
          const gainCode = classification === 'owner_drawing' ? '3300' : isPhysicalCash ? '7110' : '7100';
          const gainAccId = await this.deps.accountingPosting.resolveSystemAccountByCode(trx, scope.tenantId, gainCode);
          lines.push({
            accountId,
            description: `إثبات زيادة جرد [${accountCode} - ${account.name_ar}] — ${reason}`,
            debit: overage,
            credit: 0,
            partnerType: 'none',
            partnerId: null,
          });
          lines.push({
            accountId: gainAccId,
            description: `فائض جرد [${accountCode} - ${account.name_ar}] — ${reason}`,
            debit: 0,
            credit: overage,
            partnerType: 'none',
            partnerId: null,
          });
        }

        journalEntryId = await this.deps.accountingPosting.postDomainJournal(trx, {
          sourceType: 'treasury_count_adjustment',
          sourceId: reconciliationId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          entryDate: new Date(),
          description: `تسوية جرد خزينة #${reconciliationId} [${accountCode} - ${account.name_ar}] — دفتري ${bookBalance.toFixed(digits)} / فعلي ${countedBalance.toFixed(digits)} — ${reason}`,
          createdBy: auth.userId,
          postedBy: auth.userId,
          cashFlowCategory: 'operating',
          lines,
        });

        await trx
          .updateTable('treasury_reconciliations')
          .set({ journal_entry_id: journalEntryId })
          .where('id', '=', reconciliationId)
          .where('tenant_id', '=', scope.tenantId)
          .execute();

        await recordTreasuryTransaction(trx, {
          txnType: 'treasury_count_adjustment',
          amount: variance,
          note: `تسوية جرد [${accountCode} - ${account.name_ar}]: ${reason}`,
          referenceType: 'treasury_reconciliation',
          referenceId: reconciliationId,
          branchId: null,
          locationId: null,
          createdBy: auth.userId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          paymentChannel: treasuryChannelForAccountCode(accountCode),
          chartAccountId: accountId,
          requestKey: `treasury-reconcile:${reconciliationId}`,
          moneyDigits: digits,
        });
      }

      await this.deps.audit.logWithExecutor(
        trx,
        'جرد ومطابقة خزينة',
        `جرد #${reconciliationId} على [${accountCode} - ${account.name_ar}] — دفتري ${bookBalance.toFixed(digits)}، فعلي ${countedBalance.toFixed(digits)}، فرق ${variance.toFixed(digits)}${ownerDrawingPortion > 0 ? ` (منه ${ownerDrawingPortion.toFixed(digits)} مسحوبات مالك)` : ''} — السبب: ${reason}`,
        auth,
      );

      if (variance !== 0 && this.deps.ownerAlerts) {
        await this.deps.ownerAlerts.enqueueCashGovernanceAlert(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          kind: 'treasury_reconciliation',
          dedupeKey: `treasury-reconcile:${reconciliationId}`,
          titleAr: variance < 0 ? 'تنبيه: تسوية عجز جرد خزينة' : 'تنبيه: تسوية زيادة جرد خزينة',
          detailsAr: `الحساب: ${accountCode} - ${account.name_ar} | دفتري: ${bookBalance.toFixed(digits)} | فعلي: ${countedBalance.toFixed(digits)} | السبب: ${reason}`,
          amount: Math.abs(variance),
          actorName: auth.username,
          severity: variance < 0 ? 'critical' : 'warning',
          moneyDigits: digits,
        });
      }

      return {
        reconciliationId,
        journalEntryId,
        bookBalance,
        countedBalance,
        variance,
        idempotent: false,
      };
    });

    return { ok: true, ...result };
  }
}
