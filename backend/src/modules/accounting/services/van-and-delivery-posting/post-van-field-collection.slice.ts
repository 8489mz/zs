import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits, MoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';
import type { VanAndDeliveryPostingDeps } from './van-and-delivery-posting.types';
import { repAttributionSuffix, resolveRepAttributionName, stampRepAttribution } from './rep-attribution';
import {
  recordTreasuryTransaction,
  type TreasuryPaymentChannel,
  type TreasuryTransactionExecutor,
} from '../../../../common/utils/treasury-transaction-writer';
import { sql } from '../../../../database/kysely';

export type PostVanFieldCollectionBoundDeps = {
  ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void>;
  toMoney: VanAndDeliveryPostingDeps['toMoney'];
  getTenantAccountingSettings: VanAndDeliveryPostingDeps['getTenantAccountingSettings'];
  resolveSystemAccountByCode: VanAndDeliveryPostingDeps['resolveSystemAccountByCode'];
  resolveAccountWithFallback: VanAndDeliveryPostingDeps['resolveAccountWithFallback'];
  insertPostedJournal: VanAndDeliveryPostingDeps['insertPostedJournal'];
};

export class PostVanFieldCollectionSlice {
  constructor(private readonly bound: PostVanFieldCollectionBoundDeps) {}

  private async ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void> {
    return this.bound.ensureTenantFoundation(queryable, auth);
  }

  private toMoney(value: unknown, digits: MoneyDigits): number {
    return this.bound.toMoney(value, digits);
  }

  private async getTenantAccountingSettings(queryable: DbOrTx, tenantId: string): Promise<any> {
    return this.bound.getTenantAccountingSettings(queryable, tenantId);
  }

  private async resolveSystemAccountByCode(queryable: DbOrTx, tenantId: string, code: string): Promise<number> {
    return this.bound.resolveSystemAccountByCode(queryable, tenantId, code);
  }

  private async resolveAccountWithFallback(
    queryable: DbOrTx,
    tenantId: string,
    configuredId: number | null | undefined,
    fallbackCode: string,
  ): Promise<number> {
    return this.bound.resolveAccountWithFallback(queryable, tenantId, configuredId, fallbackCode);
  }

  private insertPostedJournal(
    queryable: any,
    params: {
      sourceType: string;
      sourceId: number;
      tenantId: string;
      accountId: string | null;
      entryDate: Date;
      description: string;
      branchId: number | null;
      locationId: number | null;
      createdBy: number | null;
      postedBy: number | null;
      cashFlowCategory?: 'operating' | 'investing' | 'financing' | null;
      lines: JournalLineDraft[];
      reversalOfEntryId?: number | null;
    },
  ): Promise<number> {
    return this.bound.insertPostedJournal(queryable, params);
  }

  /**
   * A field debt collection is also cash sitting with the rep until the trip is settled, so it
   * cannot go straight to the cash account either. It moves the amount out of the customer's own
   * receivable and into the same pooled "none"-partner receivable that postVanTripSettlement later
   * clears against cash — the mirror image of postSale crediting a customer's receivable into that
   * same pool at sale time.
   */
  async postVanFieldCollection(
    queryable: DbOrTx,
    collectionId: number,
    params: {
      amount: number;
      customerId: number;
      branchId: number | null;
      locationId: number | null;
      paymentMethod?: string;
      transferReference?: string;
      repId?: number | null;
      repName?: string | null;
      costCenterId?: number | null;
      reversalReason?: string;
    },
    auth: AuthContext,
  ): Promise<{ posted: boolean; journalEntryId: number | null }> {
    const scope = requireTenantScope(auth);
    await this.ensureTenantFoundation(queryable, auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const toBookMoney = (value: unknown) => this.toMoney(value, bookDigits);

    const amount = toBookMoney(params.amount);
    if (!(amount > 0)) return { posted: false, journalEntryId: null };

    const isReversal = params.reversalReason !== undefined;
    const sourceType = isReversal ? 'van_field_collection_reversal' : 'van_field_collection';
    const electronic = params.paymentMethod != null && params.paymentMethod !== 'cash';

    const settings = await this.getTenantAccountingSettings(queryable, scope.tenantId);
    if (!settings) throw new Error(`Accounting settings missing while posting van field collection ${collectionId}`);

    let receivableAccountId = Number(settings.customer_receivable_account_id || 0);
    if (!(receivableAccountId > 0))
      receivableAccountId = await this.resolveSystemAccountByCode(queryable, scope.tenantId, '1130');

    const branchId = params.branchId;
    const locationId = params.locationId;

    // INV-VAN-ELECTRONIC-COLLECTION-TREASURY: an electronic
    // collection debits bank GL, so the bank treasury subledger
    // must carry the same movement or the nightly
    // TREASURY_GL_RECONCILIATION guard flags drift by the collected
    // amount (Emad, 2026-12-27). Exactly one row per collection /
    // reversal, keyed by request_key (unique per tenant); a replay
    // of a legacy journal that predates the row heals it instead of
    // double-posting. Cash stays custody-only — no treasury row
    // until settlement remits it.
    const ensureBankTreasuryRow = async (bankAccountId: number): Promise<void> => {
      if (!electronic) return;
      const requestKey = `${isReversal ? 'van-field-collection-reversal' : 'van-field-collection'}:${collectionId}`;
      const existingRow = await sql<{ id: string }>`
        SELECT id::text AS id FROM treasury_transactions
        WHERE tenant_id = ${scope.tenantId}
          AND to_jsonb(treasury_transactions)->>'request_key' = ${requestKey}
        LIMIT 1
      `.execute(queryable as TreasuryTransactionExecutor);
      if (existingRow.rows[0]) return;
      const channel: TreasuryPaymentChannel =
        params.paymentMethod === 'instapay'
          ? 'instapay'
          : params.paymentMethod === 'vodafone_cash'
            ? 'wallet'
            : params.paymentMethod === 'bank_transfer'
              ? // DB channel check allows bank, not bank_transfer.
                'bank'
              : params.paymentMethod === 'card'
                ? 'card'
                : 'bank';
      await recordTreasuryTransaction(queryable as TreasuryTransactionExecutor, {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        txnType: sourceType,
        amount: isReversal ? -amount : amount,
        note: isReversal
          ? `عكس تحصيل ميداني إلكتروني #${collectionId} — السبب: ${params.reversalReason}`
          : `تحصيل ميداني إلكتروني #${collectionId}`,
        referenceType: sourceType,
        referenceId: collectionId,
        branchId,
        locationId,
        // No created_by: the rep system auth may carry no users
        // row (FK would refuse); attribution lives on the journal
        // and audit row.
        createdBy: null,
        paymentChannel: channel,
        chartAccountId: bankAccountId,
        requestKey,
        moneyDigits: bookDigits,
      });
    };

    const existing = await queryable
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', sourceType)
      .where('source_id', '=', collectionId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (existing) {
      if (electronic) {
        const bankAccountId = await this.resolveAccountWithFallback(
          queryable,
          scope.tenantId,
          settings.bank_account_id,
          '1120',
        );
        await ensureBankTreasuryRow(bankAccountId);
      }
      return { posted: false, journalEntryId: Number(existing.id) };
    }
    // Owner decision 2026-12-24: transfer reference is OPTIONAL —
    // an electronic collection debits bank 1120 with or without a
    // reference; a typed reference is stored as audit evidence.

    const debitAccountId = electronic
      ? await this.resolveAccountWithFallback(queryable, scope.tenantId, settings.bank_account_id, '1120')
      : receivableAccountId;
    // INV-VAN-PAYMENT-REVERSAL-AUDIT: the reversal journal is the
    // exact mirror of the collection journal — customer receivable
    // debited back, custody/bank credited — keyed on the original
    // payment id under its own source type, so a second reversal
    // of the same payment dedups instead of posting twice.
    const custodyLine: JournalLineDraft = {
      accountId: debitAccountId,
      description: isReversal
        ? 'عكس تحصيل ميداني - إخراج من عهدة المندوب/البنك'
        : electronic
          ? 'تحصيل ميداني إلكتروني إلى البنك'
          : 'تحصيل ميداني بواسطة مندوب - عهدة نقدية',
      debit: isReversal ? 0 : amount,
      credit: isReversal ? amount : 0,
      partnerType: 'none',
      partnerId: null,
      branchId,
      locationId,
      controlAccountCustody: !electronic,
    };
    const customerLine: JournalLineDraft = {
      accountId: receivableAccountId,
      description: isReversal
        ? 'عكس تحصيل ميداني - إعادة مديونية العميل'
        : 'تحصيل ميداني بواسطة مندوب - سداد مديونية عميل',
      debit: isReversal ? amount : 0,
      credit: isReversal ? 0 : amount,
      partnerType: 'customer',
      partnerId: params.customerId,
      branchId,
      locationId,
    };
    const lines: JournalLineDraft[] = isReversal ? [customerLine, custodyLine] : [custodyLine, customerLine];
    const originalEntry = isReversal
      ? await queryable
          .selectFrom('journal_entries')
          .select('id')
          .where('source_type', '=', 'van_field_collection')
          .where('source_id', '=', collectionId)
          .where('tenant_id', '=', scope.tenantId)
          .executeTakeFirst()
      : null;

    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    stampRepAttribution(lines, params, repName);
    try {
      const entryId = await this.insertPostedJournal(queryable, {
        sourceType,
        sourceId: collectionId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        entryDate: new Date(),
        description: isReversal
          ? `قيد عكس تحصيل ميداني #${collectionId} — السبب: ${params.reversalReason}${repAttributionSuffix(params, repName)}`
          : `قيد تحصيل ميداني #${collectionId}${repAttributionSuffix(params, repName)}`,
        reversalOfEntryId: originalEntry ? Number(originalEntry.id) : null,
        branchId,
        locationId,
        createdBy: auth.userId,
        postedBy: auth.userId,
        lines,
      });
      await ensureBankTreasuryRow(debitAccountId);
      return { posted: true, journalEntryId: entryId };
    } catch (e: any) {
      if (e.code === '23505' && e.constraint?.includes('idx_journal_entries_van_sales_uniq')) {
        const existing2 = await queryable
          .selectFrom('journal_entries')
          .select('id')
          .where('source_type', '=', sourceType)
          .where('source_id', '=', collectionId)
          .where('tenant_id', '=', scope.tenantId)
          .executeTakeFirst();
        return { posted: false, journalEntryId: Number(existing2?.id || 0) };
      }
      throw e;
    }
  }
}
