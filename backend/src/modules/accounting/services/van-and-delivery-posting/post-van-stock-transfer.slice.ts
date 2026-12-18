import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { tenantBaseCurrency } from '../../accounting-currency';
import { currencyMoneyDigits, MoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';
import type { VanAndDeliveryPostingDeps } from './van-and-delivery-posting.types';
import { repAttributionSuffix, resolveRepAttributionName, stampRepAttribution } from './rep-attribution';

export type PostVanStockTransferBoundDeps = {
  ensureTenantFoundation(queryable: DbOrTx, auth: AuthContext): Promise<void>;
  toMoney: VanAndDeliveryPostingDeps['toMoney'];
  getTenantAccountingSettings: VanAndDeliveryPostingDeps['getTenantAccountingSettings'];
  resolveSystemAccountByCode: VanAndDeliveryPostingDeps['resolveSystemAccountByCode'];
  insertPostedJournal: VanAndDeliveryPostingDeps['insertPostedJournal'];
};

export class PostVanStockTransferSlice {
  constructor(private readonly bound: PostVanStockTransferBoundDeps) {}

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
   * Posts the inventory-location journal for a van stock move:
   * Dr 1140 at the target (van) location, Cr 1140 at each ACTUAL
   * source location. One balanced entry through the canonical
   * insertPostedJournal writer, so the fiscal period lock, account
   * activity and balance checks are the shared ones — never a
   * direct journal_entries write from a van path.
   *
   * Journal identity (Package 3 slice C): the caller names the
   * source identity explicitly when the move is not the trip's
   * initial load/unload —
   *   reload:    source_type 'van_reload_transfer',
   *              source_id = the load requisition id, so every
   *              supplementary load journals separately instead of
   *              being swallowed by the initial load's dedup;
   *   inter-van: source_type 'van_inter_van_transfer',
   *              source_id = the transfer id, at the transfer's
   *              snapshot cost.
   * Dedup is by that (tenant, source_type, source_id) identity: a
   * retry of the same requisition/transfer returns the existing
   * entry, a different one posts its own. `dedup: false` is only
   * for a supplementary load carrying no requisition id (no
   * production caller — dispatch always passes one); each such
   * reload still journals, keyed on the trip, rather than silently
   * dropping every reload after the first.
   *
   * Credit lines group by actual source location: a multi-source
   * load credits each warehouse for exactly what left it, never
   * the whole cost against the header source. The debit is the
   * sum of the rounded credit lines, so the entry balances at
   * book digits by construction.
   */
  async postVanStockTransfer(
    queryable: DbOrTx,
    tripId: number,
    params: {
      sourceLocationId: number;
      targetLocationId: number;
      totalCost: number;
      branchId?: number | null;
      type: 'load' | 'unload' | 'reload' | 'inter_van';
      repId?: number | null;
      repName?: string | null;
      costCenterId?: number | null;
      /** Explicit journal identity; defaults to the trip load/unload identity. */
      journalSourceType?: string;
      journalSourceId?: number;
      /** Set false only when no per-event identity exists (see above). */
      dedup?: boolean;
      /** Per-source credit legs; defaults to one leg at sourceLocationId. */
      creditLines?: { locationId: number; totalCost: number; branchId?: number | null }[];
    },
    auth: AuthContext,
  ): Promise<{ posted: boolean; journalEntryId: number | null }> {
    const scope = requireTenantScope(auth);
    await this.ensureTenantFoundation(queryable, auth);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const toBookMoney = (value: unknown) => this.toMoney(value, bookDigits);

    const creditLegs = (
      params.creditLines && params.creditLines.length > 0
        ? params.creditLines
        : [{ locationId: params.sourceLocationId, totalCost: params.totalCost, branchId: params.branchId ?? null }]
    )
      .map((leg) => ({ ...leg, cost: toBookMoney(leg.totalCost) }))
      .filter((leg) => leg.cost > 0);
    const cost = toBookMoney(creditLegs.reduce((sum, leg) => sum + leg.cost, 0));
    if (!(cost > 0)) return { posted: false, journalEntryId: null };

    const sourceType =
      params.journalSourceType ??
      (params.type === 'load'
        ? 'van_load_transfer'
        : params.type === 'unload'
          ? 'van_unload_transfer'
          : params.type === 'reload'
            ? 'van_reload_transfer'
            : 'van_inter_van_transfer');
    const sourceId = params.journalSourceId ?? tripId;
    const dedup = params.dedup !== false;
    if (dedup) {
      const existing = await queryable
        .selectFrom('journal_entries')
        .select('id')
        .where('source_type', '=', sourceType)
        .where('source_id', '=', sourceId)
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      if (existing) return { posted: false, journalEntryId: Number(existing.id) };
    }

    const settings = await this.getTenantAccountingSettings(queryable, scope.tenantId);
    let inventoryAccountId = Number(settings?.inventory_account_id || 0);
    if (!(inventoryAccountId > 0))
      inventoryAccountId = await this.resolveSystemAccountByCode(queryable, scope.tenantId, '1140');

    const descAr =
      params.type === 'load'
        ? `تحميل بضاعة لسيارة التوزيع - رحلة #${tripId}`
        : params.type === 'unload'
          ? `تفريغ وإعادة بضاعة سيارة التوزيع للمستودع - رحلة #${tripId}`
          : params.type === 'reload'
            ? `تحميل إضافي (استعواض) لسيارة التوزيع - رحلة #${tripId} - إذن تحميل #${sourceId}`
            : `تحويل بضاعة بين سيارتي توزيع - تحويل #${sourceId}`;

    const lines: JournalLineDraft[] = [
      {
        accountId: inventoryAccountId,
        description: `${descAr} (دخول)`,
        debit: cost,
        credit: 0,
        partnerType: 'none',
        partnerId: null,
        branchId: params.branchId ?? null,
        locationId: params.targetLocationId,
      },
      ...creditLegs.map((leg) => ({
        accountId: inventoryAccountId,
        description: `${descAr} (خروج)`,
        debit: 0,
        credit: leg.cost,
        partnerType: 'none' as const,
        partnerId: null,
        branchId: leg.branchId ?? params.branchId ?? null,
        locationId: leg.locationId,
      })),
    ];

    const repName = await resolveRepAttributionName(queryable, scope.tenantId, params);
    stampRepAttribution(lines, params, repName);
    try {
      const entryId = await this.insertPostedJournal(queryable, {
        sourceType,
        sourceId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        entryDate: new Date(),
        description: `قيد ${descAr}${repAttributionSuffix(params, repName)}`,
        branchId: params.branchId ?? null,
        locationId: params.targetLocationId,
        createdBy: auth.userId,
        postedBy: auth.userId,
        lines,
      });
      return { posted: true, journalEntryId: entryId };
    } catch (e: any) {
      // The unique-index backstop fired: a concurrent retry of the
      // SAME identity won. Only a deduped identity may resolve to
      // the existing entry; anything else rethrows so a journal is
      // never silently dropped.
      if (dedup && e.code === '23505' && e.constraint?.includes('idx_journal_entries_van_sales_uniq')) {
        const existing2 = await queryable
          .selectFrom('journal_entries')
          .select('id')
          .where('source_type', '=', sourceType)
          .where('source_id', '=', sourceId)
          .where('tenant_id', '=', scope.tenantId)
          .executeTakeFirst();
        if (existing2) return { posted: false, journalEntryId: Number(existing2.id) };
      }
      throw e;
    }
  }
}
