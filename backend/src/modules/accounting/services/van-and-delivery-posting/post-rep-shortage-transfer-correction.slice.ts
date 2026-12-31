import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../../common/errors/app-error';
import { sql } from '../../../../database/kysely';
import {
  recordTreasuryTransaction,
  type TreasuryPaymentChannel,
  type TreasuryTransactionExecutor,
} from '../../../../common/utils/treasury-transaction-writer';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits, MoneyDigits } from '../../engines/money-minor-units.engine';
import { resolveBusinessDateKey } from '../../engines/accounting-date.engine';
import type { DbOrTx } from '../../accounting-posting.service';
import type { VanAndDeliveryPostingDeps } from './van-and-delivery-posting.types';
import { repAttributionSuffix, resolveRepAttributionName } from './rep-attribution';

export type PostRepShortageTransferCorrectionBoundDeps = {
  ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void>;
  toMoney: VanAndDeliveryPostingDeps['toMoney'];
  resolveSystemAccountByCode: VanAndDeliveryPostingDeps['resolveSystemAccountByCode'];
  resolveAccountWithFallback: VanAndDeliveryPostingDeps['resolveAccountWithFallback'];
  getTenantAccountingSettings: VanAndDeliveryPostingDeps['getTenantAccountingSettings'];
  postDomainJournal: VanAndDeliveryPostingDeps['postDomainJournal'];
};

export type RepShortageWaiverReversalParams = {
  settlementItemId: number;
  originalWaiverJournalId: number;
  amount: number;
  priorYearCreditAccountCode?: '7100' | '3200' | null;
  reason: string;
  branchId: number | null;
  locationId: number | null;
  repId?: number | null;
  repName?: string | null;
  costCenterId?: number | null;
};

export type RepShortageTransferSettlementParams = {
  settlementItemId: number;
  tripId?: number | null;
  amount: number;
  transferChannel: 'instapay' | 'wallet' | 'bank_transfer' | 'owner_personal' | 'clearing';
  transferReference: string;
  targetAccountId?: number | null;
  reason: string;
  branchId: number | null;
  locationId: number | null;
  repId?: number | null;
  repName?: string | null;
  costCenterId?: number | null;
};

export class PostRepShortageTransferCorrectionSlice {
  constructor(private readonly bound: PostRepShortageTransferCorrectionBoundDeps) {}

  /**
   * Reverses a previously posted rep_shortage_waiver journal without deleting
   * or backdating the original entry.
   * - Same / open fiscal year: Dr 1160 / Cr original expense account (7200 or 7220),
   *   with reversalOfEntryId linking the original JE so reversed_by_entry_id is set.
   * - Closed fiscal year: Dr 1160 / Cr 7100 (default prior-year recovery) or 3200
   *   (when admin explicitly requests Retained Earnings / IAS 8).
   */
  async postRepShortageWaiverReversal(
    queryable: DbOrTx,
    resolutionId: number,
    params: RepShortageWaiverReversalParams,
    auth: AuthContext,
  ): Promise<{ journalEntryId: number; creditAccountCode: string; isPriorFiscalYearClosed: boolean }> {
    const scope = requireTenantScope(auth);
    await this.bound.ensureTenantFoundation(queryable, auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const amount = this.bound.toMoney(params.amount, bookDigits);
    if (!(amount > 0)) {
      throw new AppError('مبلغ عكس الإعفاء يجب أن يكون أكبر من صفر', 'SETTLEMENT_AMOUNT_INVALID', 400);
    }

    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', 'rep_shortage_waiver_reversal')
      .where('source_id', '=', resolutionId)
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'posted')
      .executeTakeFirst();
    if (existing) {
      return { journalEntryId: Number(existing.id), creditAccountCode: '7200', isPriorFiscalYearClosed: false };
    }

    // Inspect original waiver entry & its debit account (7200 / 7220).
    const originalEntry = await queryable
      .selectFrom('journal_entries')
      .select(['id', 'entry_no', 'entry_date', 'reversed_by_entry_id', 'status'])
      .where('id', '=', params.originalWaiverJournalId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();

    if (!originalEntry || originalEntry.status !== 'posted') {
      throw new AppError('قيد الإعفاء الأصلي غير موجود أو غير مرحّل', 'WAIVER_JOURNAL_NOT_FOUND', 404);
    }

    const originalDebitLine = await (queryable as any)
      .selectFrom('journal_entry_lines as l')
      .innerJoin('accounting_accounts as a', (j: any) =>
        j.onRef('a.id', '=', 'l.account_id').onRef('a.tenant_id', '=', 'l.tenant_id'),
      )
      .select(['l.account_id', 'a.code'])
      .where('l.journal_entry_id', '=', params.originalWaiverJournalId)
      .where('l.tenant_id', '=', scope.tenantId)
      .where('l.debit', '>', 0)
      .orderBy('l.id', 'asc')
      .executeTakeFirst();

    const originalDebitCode = String(originalDebitLine?.code || '7200');
    const origDateKey = await resolveBusinessDateKey(queryable, scope.tenantId, originalEntry.entry_date);

    // Check if the original waiver date falls inside a CLOSED fiscal year.
    const closedYear = await (queryable as any)
      .selectFrom('accounting_fiscal_years')
      .select(['id', 'name', 'status'])
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'closed')
      .where('start_date', '<=', origDateKey)
      .where('end_date', '>=', origDateKey)
      .executeTakeFirst()
      .catch(() => null);

    const isPriorFiscalYearClosed = Boolean(closedYear);
    const isAdmin = auth.role === 'admin' || auth.role === 'super_admin';
    const creditAccountCode = !isPriorFiscalYearClosed
      ? originalDebitCode
      : params.priorYearCreditAccountCode === '3200' && isAdmin
        ? '3200'
        : '7100';

    const custodyAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '1160');
    const creditAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, creditAccountCode);
    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    const repSuffix = repAttributionSuffix(params, repName);

    const entryId = await this.bound.postDomainJournal(queryable, {
      sourceType: 'rep_shortage_waiver_reversal',
      sourceId: resolutionId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `عكس إعفاء عجز مندوب - بند تسوية #${params.settlementItemId} (عكس قيد ${originalEntry.entry_no})${repSuffix} — ${params.reason}`,
      branchId: params.branchId,
      locationId: params.locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      // Only link reversalOfEntryId when the original waiver has not yet been linked (supports partial reversals cleanly).
      reversalOfEntryId: originalEntry.reversed_by_entry_id ? null : Number(originalEntry.id),
      lines: [
        {
          accountId: custodyAccountId,
          description: `إعادة تحميل عهدة المندوب بعكس الإعفاء تمهيداً للتسوية الصحيحة${repSuffix}`,
          debit: amount,
          credit: 0,
          partnerType: 'none',
          partnerId: null,
          costCenterId: params.costCenterId ?? null,
        },
        {
          accountId: creditAccountId,
          description: isPriorFiscalYearClosed
            ? `استرداد خسائر إعفاء عجز من سنة مالية مقفلة (${creditAccountCode})${repSuffix}`
            : `إلغاء خسارة إعفاء عجز مندوب (عكس ${originalEntry.entry_no})${repSuffix}`,
          debit: 0,
          credit: amount,
          partnerType: 'none',
          partnerId: null,
          costCenterId: params.costCenterId ?? null,
        },
      ],
    });

    return { journalEntryId: entryId, creditAccountCode, isPriorFiscalYearClosed };
  }

  /**
   * Settles a rep shortage (currently standing on 1160 — either originally pending
   * or restored by postRepShortageWaiverReversal in the same transaction) against
   * a proven electronic transfer:
   *   Dr Target Account (Bank 1120 / Wallet 1125 / Owner Personal 3150 / custom)
   *   Cr 1160 (Rep Custody)
   *
   * TREASURY_GL_RECONCILIATION invariant: whenever the debited target account is a
   * cash/bank treasury account (is_cash_bank = true or code 1110/1111/1120/1125),
   * writes ONE matching treasury_transactions row with chartAccountId and deterministic
   * requestKey (`rep-shortage-transfer:<resolutionId>`). When the target account is
   * Owner Personal / Drawings (3150) or non-cash clearing, NO bank treasury row is
   * written so Bank Reconciliation remains 100% unpolluted.
   */
  async postRepShortageTransferSettlement(
    queryable: DbOrTx,
    resolutionId: number,
    params: RepShortageTransferSettlementParams,
    auth: AuthContext,
  ): Promise<{
    journalEntryId: number;
    targetAccountId: number;
    targetAccountCode: string;
    wroteTreasuryRow: boolean;
  }> {
    const scope = requireTenantScope(auth);
    await this.bound.ensureTenantFoundation(queryable, auth);
    const bookDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const amount = this.bound.toMoney(params.amount, bookDigits);
    if (!(amount > 0)) {
      throw new AppError('مبلغ تسوية التحويل يجب أن يكون أكبر من صفر', 'SETTLEMENT_AMOUNT_INVALID', 400);
    }

    const settings = await this.bound.getTenantAccountingSettings(queryable, scope.tenantId);
    if (!settings) {
      throw new Error(`Accounting settings missing while posting rep shortage transfer settlement ${resolutionId}`);
    }

    let resolvedTargetAccountId = 0;
    if (params.targetAccountId && Number(params.targetAccountId) > 0) {
      const chosen = await queryable
        .selectFrom('accounting_accounts')
        .select(['id', 'code', 'is_active'])
        .where('id', '=', Number(params.targetAccountId))
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      if (!chosen || !chosen.is_active) {
        throw new AppError(
          'الحساب المحاسبي المختار لاستلام التحويل غير صالح أو غير نشط',
          'INVALID_TARGET_ACCOUNT',
          400,
        );
      }
      resolvedTargetAccountId = Number(chosen.id);
    } else if (params.transferChannel === 'owner_personal') {
      // Unified owner drawings account (3300 — seeded in DEFAULT_SEED_ACCOUNTS).
      resolvedTargetAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '3300');
    } else if (params.transferChannel === 'wallet' || params.transferChannel === 'instapay') {
      resolvedTargetAccountId = await this.bound.resolveAccountWithFallback(
        queryable,
        scope.tenantId,
        settings.bank_account_id,
        '1120',
      );
    } else if (params.transferChannel === 'clearing') {
      resolvedTargetAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '1125');
    } else {
      resolvedTargetAccountId = await this.bound.resolveAccountWithFallback(
        queryable,
        scope.tenantId,
        settings.bank_account_id,
        '1120',
      );
    }

    const targetAccountRow: any = await (queryable as any)
      .selectFrom('accounting_accounts')
      .select([
        'id',
        'code',
        'name_ar',
        'account_group',
        sql<boolean>`COALESCE((to_jsonb(accounting_accounts)->>'is_cash_bank')::boolean, false)`.as('is_cash_bank'),
      ])
      .where('id', '=', resolvedTargetAccountId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirstOrThrow();

    const targetCode = String(targetAccountRow.code || '');
    const isTreasuryCashBank =
      Boolean(targetAccountRow.is_cash_bank) ||
      String(targetAccountRow.account_group || '') === 'cash_bank' ||
      ['1110', '1111', '1120', '1125'].includes(targetCode) ||
      resolvedTargetAccountId === Number(settings.bank_account_id || 0) ||
      resolvedTargetAccountId === Number(settings.cash_account_id || 0);

    const ensureTreasuryRow = async (): Promise<boolean> => {
      if (!isTreasuryCashBank || params.transferChannel === 'owner_personal') return false;
      const requestKey = `rep-shortage-transfer:${resolutionId}`;
      const existingRow = await sql<{ id: string }>`
        SELECT id::text AS id FROM treasury_transactions
        WHERE tenant_id = ${scope.tenantId}
          AND to_jsonb(treasury_transactions)->>'request_key' = ${requestKey}
        LIMIT 1
      `.execute(queryable as TreasuryTransactionExecutor);
      if (existingRow.rows[0]) return true;

      const channel: TreasuryPaymentChannel =
        params.transferChannel === 'instapay' ? 'instapay' : params.transferChannel === 'wallet' ? 'wallet' : 'bank';

      await recordTreasuryTransaction(queryable as TreasuryTransactionExecutor, {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        txnType: 'rep_shortage_transfer_settlement',
        amount,
        note: `تسوية عجز مندوب #${params.settlementItemId}${params.tripId ? ` (رحلة #${params.tripId})` : ''} بتحويل مثبت مرجع ${params.transferReference}`,
        referenceType: 'rep_shortage_transfer_settlement',
        referenceId: resolutionId,
        branchId: params.branchId,
        locationId: params.locationId,
        createdBy: auth.userId && Number(auth.userId) > 0 ? Number(auth.userId) : null,
        paymentChannel: channel,
        chartAccountId: resolvedTargetAccountId,
        requestKey,
        moneyDigits: bookDigits,
      });
      return true;
    };

    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', 'rep_shortage_transfer_settlement')
      .where('source_id', '=', resolutionId)
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'posted')
      .executeTakeFirst();
    if (existing) {
      const wroteTreasuryRow = await ensureTreasuryRow();
      return {
        journalEntryId: Number(existing.id),
        targetAccountId: resolvedTargetAccountId,
        targetAccountCode: targetCode,
        wroteTreasuryRow,
      };
    }

    const custodyAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '1160');
    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    const repSuffix = repAttributionSuffix(params, repName);
    const channelAr =
      params.transferChannel === 'instapay'
        ? 'إنستاباي'
        : params.transferChannel === 'wallet'
          ? 'محفظة إلكترونية'
          : params.transferChannel === 'owner_personal'
            ? 'حساب شخصي للمالك (جاري الشريك)'
            : params.transferChannel === 'clearing'
              ? 'تحويلات تحت التسوية'
              : 'تحويل بنكي';

    const entryId = await this.bound.postDomainJournal(queryable, {
      sourceType: 'rep_shortage_transfer_settlement',
      sourceId: resolutionId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `تصحيح وتسوية عجز مندوب #${params.settlementItemId}${params.tripId ? ` (رحلة #${params.tripId})` : ''} كتحويل مثبت (${channelAr} - مرجع ${params.transferReference})${repSuffix}`,
      branchId: params.branchId,
      locationId: params.locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      lines: [
        {
          accountId: resolvedTargetAccountId,
          description: `إثبات تحويل إلكتروني (${channelAr} - مرجع ${params.transferReference}) لتسوية عجز #${params.settlementItemId}${repSuffix}`,
          debit: amount,
          credit: 0,
          partnerType: 'none',
          partnerId: null,
          costCenterId: params.costCenterId ?? null,
        },
        {
          accountId: custodyAccountId,
          description: `إقفال عهدة عجز المندوب بعد إثبات التحويل (${params.transferReference})${repSuffix}`,
          debit: 0,
          credit: amount,
          partnerType: 'none',
          partnerId: null,
          costCenterId: params.costCenterId ?? null,
        },
      ],
    });

    const wroteTreasuryRow = await ensureTreasuryRow();
    return {
      journalEntryId: entryId,
      targetAccountId: resolvedTargetAccountId,
      targetAccountCode: targetCode,
      wroteTreasuryRow,
    };
  }
}
