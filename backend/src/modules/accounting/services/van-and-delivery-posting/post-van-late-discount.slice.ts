import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits, MoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';
import type { VanAndDeliveryPostingDeps } from './van-and-delivery-posting.types';
import { repAttributionSuffix, resolveRepAttributionName, stampRepAttribution } from './rep-attribution';

export type PostVanLateDiscountBoundDeps = {
  ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void>;
  toMoney: VanAndDeliveryPostingDeps['toMoney'];
  getTenantAccountingSettings: VanAndDeliveryPostingDeps['getTenantAccountingSettings'];
  resolveSystemAccountByCode: VanAndDeliveryPostingDeps['resolveSystemAccountByCode'];
  resolveAccountWithFallback: VanAndDeliveryPostingDeps['resolveAccountWithFallback'];
  insertPostedJournal: VanAndDeliveryPostingDeps['insertPostedJournal'];
};

/**
 * INV-VAN-LATE-DISCOUNT-ADJUSTMENT: the missed discount the rep
 * could not apply at sale time (cap blocked it, invoice issued at
 * full price, less cash collected) is granted by the supervisor as
 * its own document — the invoice is never edited. The journal
 * debits sales discount (4300, the same account postSale debits
 * for an on-invoice discount) and credits the exact legs the sale
 * debited: rep custody (1130 partner 'none') for the cash part,
 * the customer's receivable (1130 partner customer) for the
 * credit part and for an electronic part the customer overpaid
 * (now owed back to him). Keyed on the van_late_discounts row, so
 * a retry dedups instead of posting twice.
 */
export class PostVanLateDiscountSlice {
  constructor(private readonly bound: PostVanLateDiscountBoundDeps) {}

  private toMoney(value: unknown, digits: MoneyDigits): number {
    return this.bound.toMoney(value, digits);
  }

  async postVanLateDiscount(
    queryable: DbOrTx,
    lateDiscountId: number,
    params: {
      saleDocNo: string;
      cashAmount: number;
      creditAmount: number;
      electronicAmount: number;
      customerId: number | null;
      branchId: number | null;
      locationId: number | null;
      reason: string;
      repId?: number | null;
      repName?: string | null;
    },
    auth: AuthContext,
  ): Promise<{ posted: boolean; journalEntryId: number | null }> {
    const scope = requireTenantScope(auth);
    await this.bound.ensureTenantFoundation(queryable, auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const toBookMoney = (value: unknown) => this.toMoney(value, bookDigits);

    const cashAmount = toBookMoney(params.cashAmount);
    const creditAmount = toBookMoney(params.creditAmount);
    const electronicAmount = toBookMoney(params.electronicAmount);
    const amount = toBookMoney(cashAmount + creditAmount + electronicAmount);
    if (!(amount > 0)) return { posted: false, journalEntryId: null };

    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', 'van_late_discount')
      .where('source_id', '=', lateDiscountId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (existing) return { posted: false, journalEntryId: Number(existing.id) };

    const settings = await this.bound.getTenantAccountingSettings(queryable, scope.tenantId);
    if (!settings) throw new Error(`Accounting settings missing while posting van late discount ${lateDiscountId}`);

    const discountAccountId = await this.bound.resolveAccountWithFallback(
      queryable,
      scope.tenantId,
      settings.sales_discount_account_id,
      '4300',
    );
    const receivableAccountId = await this.bound.resolveAccountWithFallback(
      queryable,
      scope.tenantId,
      settings.customer_receivable_account_id,
      '1130',
    );

    const lines: JournalLineDraft[] = [
      {
        accountId: discountAccountId,
        description: `خصم لاحق معتمد من المشرف على فاتورة ${params.saleDocNo}`,
        debit: amount,
        credit: 0,
        partnerType: 'none',
        partnerId: null,
        branchId: params.branchId,
        locationId: params.locationId,
      },
    ];
    if (cashAmount > 0) {
      lines.push({
        accountId: receivableAccountId,
        description: 'خصم لاحق - تخفيض عهدة نقدية لدى مندوب التوزيع',
        debit: 0,
        credit: cashAmount,
        partnerType: 'none',
        partnerId: null,
        branchId: params.branchId,
        locationId: params.locationId,
        controlAccountCustody: true,
      });
    }
    const customerAmount = toBookMoney(creditAmount + electronicAmount);
    if (customerAmount > 0) {
      lines.push({
        accountId: receivableAccountId,
        description:
          electronicAmount > 0 && creditAmount <= 0
            ? 'خصم لاحق - مبلغ مستحق للعميل من دفع إلكتروني زائد'
            : 'خصم لاحق - تخفيض مديونية العميل',
        debit: 0,
        credit: customerAmount,
        partnerType: 'customer',
        partnerId: params.customerId,
        branchId: params.branchId,
        locationId: params.locationId,
      });
    }

    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    stampRepAttribution(lines, params, repName);
    const entryId = await this.bound.insertPostedJournal(queryable, {
      sourceType: 'van_late_discount',
      sourceId: lateDiscountId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `قيد خصم لاحق معتمد على فاتورة ${params.saleDocNo} — السبب: ${params.reason}${repAttributionSuffix(params, repName)}`,
      branchId: params.branchId,
      locationId: params.locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      lines,
    });
    return { posted: true, journalEntryId: entryId };
  }
}
