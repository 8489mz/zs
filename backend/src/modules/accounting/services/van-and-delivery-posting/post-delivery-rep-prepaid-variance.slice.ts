import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { sql } from '../../../../database/kysely';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';
import type { PostDeliveryRepSettlementBoundDeps } from './post-delivery-rep-settlement.slice';
import { repAttributionSuffix, resolveRepAttributionName, stampRepAttribution } from './rep-attribution';

const SOURCE_TYPE = 'delivery_rep_prepaid_variance';

export type PostDeliveryRepPrepaidVarianceBoundDeps = Pick<
  PostDeliveryRepSettlementBoundDeps,
  | 'resolveSystemAccountByCode'
  | 'maxAllowedDifference'
  | 'resolveAccountWithFallback'
  | 'toMoney'
  | 'insertPostedJournal'
  | 'getTenantAccountingSettings'
  | 'addLine'
>;

/**
 * A rep-prepaid sale debited 1110 in full at creation, so settlement posts
 * no settlement journal. Cash the rep hands over short or over is the only
 * thing left to book: shortage Dr 7200 / Cr 1110, overage Dr 1110 / Cr 7100.
 */
export class PostDeliveryRepPrepaidVarianceSlice {
  constructor(private readonly bound: PostDeliveryRepPrepaidVarianceBoundDeps) {}

  async postDeliveryRepPrepaidVariance(
    queryable: DbOrTx,
    saleId: number,
    variance: number,
    branchId: number | null,
    locationId: number | null,
    auth: AuthContext,
    opts?: { repId?: number | null; repName?: string | null; costCenterId?: number | null },
  ): Promise<{ posted: boolean; journalEntryId: number | null }> {
    const scope = requireTenantScope(auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const amount = this.bound.toMoney(variance, bookDigits);
    if (Math.abs(amount) <= this.bound.maxAllowedDifference(bookDigits)) return { posted: false, journalEntryId: null };

    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', SOURCE_TYPE)
      .where('source_id', '=', saleId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (existing) return { posted: false, journalEntryId: existing.id };

    const sale = await queryable
      .selectFrom('sales')
      .select(['doc_no', sql<string | null>`to_jsonb(sales)->>'van_trip_id'`.as('van_trip_id')])
      .where('id', '=', saleId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirstOrThrow();
    // A van-trip sale debited rep custody, not 1110; the trip settlement owns its variance.
    if (Number(sale.van_trip_id || 0) > 0) return { posted: false, journalEntryId: null };

    const settings = await this.bound.getTenantAccountingSettings(queryable, scope.tenantId);
    if (!settings) throw new Error(`Accounting settings missing while posting delivery variance for sale ${saleId}`);
    const cashAccountId = await this.bound.resolveAccountWithFallback(
      queryable,
      scope.tenantId,
      settings.cash_account_id,
      '1110',
    );
    const shortage = amount < 0;
    const varianceAccountId = await this.bound.resolveSystemAccountByCode(
      queryable,
      scope.tenantId,
      shortage ? '7200' : '7100',
    );
    const docLabel = sale.doc_no || saleId;
    const description = `${shortage ? 'عجز' : 'زيادة'} تسوية مندوب لفاتورة #${docLabel}`;
    const lines: JournalLineDraft[] = [];
    const addBookLine = (accountId: number, debit: number, credit: number) =>
      this.bound.addLine(
        lines,
        { accountId, description, debit, credit, partnerType: 'none', partnerId: null, branchId, locationId },
        bookDigits,
      );
    const value = Math.abs(amount);
    addBookLine(shortage ? varianceAccountId : cashAccountId, value, 0);
    addBookLine(shortage ? cashAccountId : varianceAccountId, 0, value);

    const repParams = { repId: opts?.repId ?? null, repName: opts?.repName, costCenterId: opts?.costCenterId };
    const repName = await resolveRepAttributionName(queryable, scope.tenantId, repParams);
    stampRepAttribution(lines, repParams, repName);
    const entryId = await this.bound.insertPostedJournal(queryable, {
      sourceType: SOURCE_TYPE,
      sourceId: saleId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `قيد ${description}${repAttributionSuffix(repParams, repName)}`,
      branchId,
      locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      lines,
    });
    return { posted: true, journalEntryId: entryId };
  }
}
