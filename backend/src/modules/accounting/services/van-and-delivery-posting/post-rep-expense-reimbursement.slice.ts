import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../../common/errors/app-error';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits, MoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx } from '../../accounting-posting.service';
import type { VanAndDeliveryPostingDeps } from './van-and-delivery-posting.types';
import { repAttributionSuffix, resolveRepAttributionName } from './rep-attribution';

export type PostRepExpenseReimbursementBoundDeps = {
  ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void>;
  resolveSystemAccountByCode: VanAndDeliveryPostingDeps['resolveSystemAccountByCode'];
  toMoney: VanAndDeliveryPostingDeps['toMoney'];
  postDomainJournal: VanAndDeliveryPostingDeps['postDomainJournal'];
  getTenantAccountingSettings: VanAndDeliveryPostingDeps['getTenantAccountingSettings'];
};

/**
 * P1-33: paying a rep the trip expenses he funded beyond the cash
 * collected. Trip settlement credited rep custody 1160 for the
 * amount owed to him (expense_reimbursement_due ledger row); the
 * cash payout debits that same custody account and credits cash —
 * Dr 1160 / Cr 1110, the exact mirror of a shortage cash collection
 * (Dr 1110 / Cr 1160). The caller serializes on the settlement row
 * (FOR UPDATE), proves the Cr 1160 leg still stands (custody
 * guard), writes the negative drawer row and flips the status in
 * the same transaction; this method additionally pre-checks for an
 * existing posted payout journal for the item as a defensive dedup
 * (no unique index covers this source type).
 */
export class PostRepExpenseReimbursementSlice {
  constructor(private readonly bound: PostRepExpenseReimbursementBoundDeps) {}

  private async ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void> {
    return this.bound.ensureTenantFoundation(queryable, auth);
  }

  private async resolveSystemAccountByCode(queryable: DbOrTx, tenantId: string, code: string): Promise<number> {
    return this.bound.resolveSystemAccountByCode(queryable, tenantId, code);
  }

  private toMoney(value: unknown, digits: MoneyDigits): number {
    return this.bound.toMoney(value, digits);
  }

  private postDomainJournal(queryable: DbOrTx, params: any): Promise<number> {
    return this.bound.postDomainJournal(queryable, params);
  }

  private async getTenantAccountingSettings(queryable: DbOrTx, tenantId: string): Promise<any> {
    return this.bound.getTenantAccountingSettings(queryable, tenantId);
  }

  async postRepExpenseReimbursementPayout(
    queryable: DbOrTx,
    settlementItemId: number,
    params: {
      amount: number;
      repId?: number | null;
      repName?: string | null;
      costCenterId?: number | null;
      branchId: number | null;
      locationId: number | null;
    },
    auth: AuthContext,
  ): Promise<number> {
    const scope = requireTenantScope(auth);
    await this.ensureTenantFoundation(queryable, auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const amount = this.toMoney(params.amount, bookDigits);
    if (!(amount > 0)) {
      throw new AppError('مبلغ صرف مستحق المصروفات يجب أن يكون أكبر من صفر', 'SETTLEMENT_AMOUNT_INVALID', 400);
    }
    const settings = await this.getTenantAccountingSettings(queryable, scope.tenantId);
    if (!settings)
      throw new Error(`Accounting settings missing while posting rep expense reimbursement payout ${settlementItemId}`);
    let cashAccountId = Number(settings.cash_account_id || 0);
    if (!(cashAccountId > 0)) cashAccountId = await this.resolveSystemAccountByCode(queryable, scope.tenantId, '1110');
    const custodyAccountId = await this.resolveSystemAccountByCode(queryable, scope.tenantId, '1160');
    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', 'rep_expense_reimbursement_payout')
      .where('source_id', '=', settlementItemId)
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'posted')
      .executeTakeFirst();
    if (existing) return Number(existing.id);
    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    const repSuffix = repAttributionSuffix(params, repName);
    return this.postDomainJournal(queryable, {
      sourceType: 'rep_expense_reimbursement_payout',
      sourceId: settlementItemId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `صرف مستحق مصروفات رحلة للمندوب - بند تسوية #${settlementItemId}${repSuffix}`,
      branchId: params.branchId,
      locationId: params.locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      lines: [
        {
          accountId: custodyAccountId,
          description: `تصفية مستحق مصروفات المندوب من ذمة العهد${repSuffix}`,
          debit: amount,
          credit: 0,
          partnerType: 'none',
          partnerId: null,
          costCenterId: params.costCenterId ?? null,
        },
        {
          accountId: cashAccountId,
          description: `نقدية مصروفة للمندوب تعويضاً عن مصروفات رحلة${repSuffix}`,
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
