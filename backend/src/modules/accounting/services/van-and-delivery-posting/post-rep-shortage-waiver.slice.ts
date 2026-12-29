import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../../common/errors/app-error';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits, MoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx } from '../../accounting-posting.service';
import type { VanAndDeliveryPostingDeps } from './van-and-delivery-posting.types';
import { repAttributionSuffix, resolveRepAttributionName, stampRepAttribution } from './rep-attribution';

export type PostRepShortageWaiverBoundDeps = {
  ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void>;
  toMoney: VanAndDeliveryPostingDeps['toMoney'];
  resolveSystemAccountByCode: VanAndDeliveryPostingDeps['resolveSystemAccountByCode'];
  postDomainJournal: VanAndDeliveryPostingDeps['postDomainJournal'];
};

export class PostRepShortageWaiverSlice {
  constructor(private readonly bound: PostRepShortageWaiverBoundDeps) {}

  private async ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void> {
    return this.bound.ensureTenantFoundation(queryable, auth);
  }

  private toMoney(value: unknown, digits: MoneyDigits): number {
    return this.bound.toMoney(value, digits);
  }

  private async resolveSystemAccountByCode(queryable: DbOrTx, tenantId: string, code: string): Promise<number> {
    return this.bound.resolveSystemAccountByCode(queryable, tenantId, code);
  }

  private async postDomainJournal(queryable: DbOrTx, params: any): Promise<number> {
    return this.bound.postDomainJournal(queryable, params);
  }

  /**
   * INV-VAN-REP-SHORTAGE-WAIVER-REVERSAL: waiving a pending shortage
   * charged to the rep must reverse what trip settlement booked —
   * Dr 7200 / Cr 1160 — or the rep custody debit 1160 stands
   * stranded forever. P1-34 extends the same reversal to a waived
   * CASH shortage (its Dr 1160 custody debit is identical); the
   * caller first proves a custody leg stands (rep-shortage-custody
   * guard) and keeps the waiver record-only when none does, so this
   * method never invents a leg. Waiving an
   * expense_reimbursement_due (P1-33, the rep forgives what the
   * company owes him for trip expenses) reverses the other way —
   * Dr 1160 / Cr 6400, undoing the expense the company booked for
   * money it will now never repay. The caller serializes on the
   * settlement row (FOR UPDATE) and flips the status in the same
   * transaction; this method additionally pre-checks for an
   * existing posted journal for the item as a defensive dedup (no
   * unique index covers this source type).
   */
  async postRepShortageWaiver(
    queryable: DbOrTx,
    settlementItemId: number,
    params: {
      amount: number;
      entryType?: 'cash_shortage' | 'stock_shortage' | 'expense_reimbursement_due';
      expenseAccountCode?: '7200' | '7220';
      branchId: number | null;
      locationId: number | null;
      repId?: number | null;
      repName?: string | null;
      costCenterId?: number | null;
    },
    auth: AuthContext,
  ): Promise<number> {
    const scope = requireTenantScope(auth);
    await this.ensureTenantFoundation(queryable, auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const amount = this.toMoney(params.amount, bookDigits);
    if (!(amount > 0)) {
      throw new AppError('مبلغ إعفاء العجز يجب أن يكون أكبر من صفر', 'SETTLEMENT_AMOUNT_INVALID', 400);
    }
    const entryType = params.entryType ?? 'stock_shortage';
    const isReimbursement = entryType === 'expense_reimbursement_due';
    const lossAccountCode = params.expenseAccountCode === '7220' ? '7220' : '7200';
    const expenseAccountId = await this.resolveSystemAccountByCode(
      queryable,
      scope.tenantId,
      isReimbursement ? '6400' : lossAccountCode,
    );
    const custodyAccountId = await this.resolveSystemAccountByCode(queryable, scope.tenantId, '1160');
    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', 'rep_shortage_waiver')
      .where('source_id', '=', settlementItemId)
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'posted')
      .executeTakeFirst();
    if (existing) return Number(existing.id);
    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    const repSuffix = repAttributionSuffix(params, repName);
    const kindLabel =
      entryType === 'cash_shortage' ? 'عجز كاش' : entryType === 'stock_shortage' ? 'عجز مخزني' : 'مستحق مصروفات';
    return this.postDomainJournal(queryable, {
      sourceType: 'rep_shortage_waiver',
      sourceId: settlementItemId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: isReimbursement
        ? `إعفاء إداري لمستحق مصروفات مندوب - بند تسوية #${settlementItemId}${repSuffix}`
        : `إعفاء إداري ل${kindLabel} محمل على المندوب - بند تسوية #${settlementItemId}${repSuffix}`,
      branchId: params.branchId,
      locationId: params.locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      lines: isReimbursement
        ? [
            {
              accountId: custodyAccountId,
              description: `تصفية مستحق مصروفات المندوب المعفى من ذمة العهد${repSuffix}`,
              debit: amount,
              credit: 0,
              partnerType: 'none',
              partnerId: null,
              costCenterId: params.costCenterId ?? null,
            },
            {
              accountId: expenseAccountId,
              description: `عكس مصروفات رحلة تنازل المندوب عن مستحقها${repSuffix}`,
              debit: 0,
              credit: amount,
              partnerType: 'none',
              partnerId: null,
              costCenterId: params.costCenterId ?? null,
            },
          ]
        : [
            {
              accountId: expenseAccountId,
              description: `إعفاء ${kindLabel} محمل على المندوب - تحويل العهدة إلى مصروف${repSuffix}`,
              debit: amount,
              credit: 0,
              partnerType: 'none',
              partnerId: null,
              costCenterId: params.costCenterId ?? null,
            },
            {
              accountId: custodyAccountId,
              description: `تصفية عهدة المندوب من ${kindLabel} معفى${repSuffix}`,
              debit: 0,
              credit: amount,
              partnerType: 'none',
              partnerId: null,
              costCenterId: params.costCenterId ?? null,
            },
          ],
    });
  }
}
