import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { tenantBaseCurrency } from '../../accounting-currency';
import { assertAutomatedJournalPeriodOpen } from '../../accounting-period-lock';
import { currencyMoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';
import type { InventoryManufacturingCashPostingDeps } from './inventory-manufacturing-cash-posting.types';

export type PostNegativeStockCogsVarianceBoundDeps = {
  ensureTenantFoundationForScope: (queryable: DbOrTx, scope: { tenantId: string; accountId: string }) => Promise<void>;
  getTenantAccountingSettings: InventoryManufacturingCashPostingDeps['getTenantAccountingSettings'];
  toMoney: InventoryManufacturingCashPostingDeps['toMoney'];
  addLine: InventoryManufacturingCashPostingDeps['addLine'];
  insertPostedJournal: InventoryManufacturingCashPostingDeps['insertPostedJournal'];
  resolveSystemAccountByCode: InventoryManufacturingCashPostingDeps['resolveSystemAccountByCode'];
};

export interface NegativeStockCogsVarianceItem {
  productId: number;
  productName?: string | null;
  cogsVariance: number;
  branchId?: number | null;
  locationId?: number | null;
}

export interface PostNegativeStockCogsVarianceParams {
  sourceType: string;
  sourceId: number;
  docLabel?: string | null;
  items: NegativeStockCogsVarianceItem[];
  branchId?: number | null;
  locationId?: number | null;
  entryDate?: Date;
  /** Wording only; defaults to 'negative_stock'. */
  reason?: 'negative_stock' | 'return_cost_difference';
}

export type NegativeStockVarianceActor = AuthContext | { tenantId: string; accountId: string; userId?: number | null };

function resolveActorScope(actor: NegativeStockVarianceActor): {
  tenantId: string;
  accountId: string;
  userId: number | null;
} {
  if ('role' in actor) {
    const scope = requireTenantScope(actor);
    return {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      userId: actor.userId ? Number(actor.userId) : null,
    };
  }
  const tenantId = String(actor.tenantId || '').trim();
  const accountId = String(actor.accountId || '').trim() || tenantId;
  if (!tenantId) throw new Error('Tenant scope is required to post negative-stock COGS variance');
  return {
    tenantId,
    accountId,
    userId: actor.userId ? Number(actor.userId) : null,
  };
}

/**
 * Posts a balanced GL adjustment entry for negative-stock COGS variance
 * (INV-NEGATIVE-STOCK-COGS-VARIANCE) inside the receipt transaction so
 * GL 1140 remains identically equal to stock_qty * cost_price after a
 * receipt settles previously oversold units at a different unit cost.
 *
 * Uses official system account 5190 (Purchase Price / COGS Variance,
 * account_group='cogs') resolved via resolveSystemAccountByCode:
 * - cogsVariance > 0: Dr 5190 / Cr 1140 (actual cost exceeded booked short-sale cost)
 * - cogsVariance < 0: Dr 1140 / Cr 5190 (actual cost came in below booked short-sale cost)
 */
export class PostNegativeStockCogsVarianceSlice {
  constructor(private readonly bound: PostNegativeStockCogsVarianceBoundDeps) {}

  async postNegativeStockCogsVariance(
    queryable: DbOrTx,
    params: PostNegativeStockCogsVarianceParams,
    actor: NegativeStockVarianceActor,
  ): Promise<{ posted: boolean; journalEntryId: number | null; totalVariance: number }> {
    const rawItems = (params.items || []).filter(
      (item) => Number.isFinite(item.cogsVariance) && Math.abs(item.cogsVariance) > 1e-9,
    );
    if (rawItems.length === 0) {
      return { posted: false, journalEntryId: null, totalVariance: 0 };
    }

    const scope = resolveActorScope(actor);
    await this.bound.ensureTenantFoundationForScope(queryable, {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
    });

    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const unit = 10 ** -moneyDigits;
    const roundedItems = rawItems
      .map((item) => ({
        ...item,
        roundedVariance: this.bound.toMoney(item.cogsVariance, moneyDigits),
      }))
      .filter((item) => Math.abs(item.roundedVariance) >= unit / 2);

    if (roundedItems.length === 0) {
      return { posted: false, journalEntryId: null, totalVariance: 0 };
    }

    const entryDate = params.entryDate ?? new Date();
    const settings = await this.bound.getTenantAccountingSettings(queryable, scope.tenantId);
    if (!settings) throw new Error('Accounting settings missing');

    const configuredInventoryAccountId = Number(settings.inventory_account_id || 0);
    const inventoryAccountId =
      configuredInventoryAccountId > 0
        ? configuredInventoryAccountId
        : await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '1140');
    if (!(inventoryAccountId > 0)) {
      throw new Error('Inventory account not configured and fallback 1140 not found');
    }

    const varianceAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '5190');
    if (!(varianceAccountId > 0)) {
      throw new Error('COGS variance account 5190 not found');
    }

    await assertAutomatedJournalPeriodOpen(queryable, scope.tenantId, entryDate, [
      inventoryAccountId,
      varianceAccountId,
    ]);

    const headerBranchId = params.branchId ? Number(params.branchId) : null;
    const headerLocationId = params.locationId ? Number(params.locationId) : null;
    const docLabel = String(params.docLabel || '').trim() || `${params.sourceType}#${params.sourceId}`;
    const lines: JournalLineDraft[] = [];
    let totalVariance = 0;
    const isReturn = params.reason === 'return_cost_difference';
    const varianceLabel = isReturn ? 'فروق تكلفة مرتجع/إلغاء شراء' : 'فروق تكلفة البيع بالسالب';
    const stockLabel = isReturn ? 'تسوية مخزون مرتجع/إلغاء شراء' : 'تسوية مخزون البيع بالسالب';
    const reverseStockLabel = isReturn ? 'تسوية عكسية لمخزون مرتجع/إلغاء شراء' : 'تسوية عكسية لمخزون البيع بالسالب';

    for (const item of roundedItems) {
      const variance = item.roundedVariance;
      const amount = this.bound.toMoney(Math.abs(variance), moneyDigits);
      const itemBranchId =
        item.branchId !== undefined ? (item.branchId ? Number(item.branchId) : null) : headerBranchId;
      const itemLocationId =
        item.locationId !== undefined ? (item.locationId ? Number(item.locationId) : null) : headerLocationId;
      const itemLabel = String(item.productName || '').trim() || `#${item.productId}`;
      totalVariance = this.bound.toMoney(totalVariance + variance, moneyDigits);

      if (variance > 0) {
        this.bound.addLine(
          lines,
          {
            accountId: varianceAccountId,
            description: `${varianceLabel} (${itemLabel}) - ${docLabel}`,
            debit: amount,
            credit: 0,
            partnerType: 'none',
            partnerId: null,
            branchId: itemBranchId,
            locationId: itemLocationId,
          },
          moneyDigits,
        );
        this.bound.addLine(
          lines,
          {
            accountId: inventoryAccountId,
            description: `${stockLabel} (${itemLabel}) - ${docLabel}`,
            debit: 0,
            credit: amount,
            partnerType: 'none',
            partnerId: null,
            branchId: itemBranchId,
            locationId: itemLocationId,
          },
          moneyDigits,
        );
      } else {
        this.bound.addLine(
          lines,
          {
            accountId: inventoryAccountId,
            description: `${reverseStockLabel} (${itemLabel}) - ${docLabel}`,
            debit: amount,
            credit: 0,
            partnerType: 'none',
            partnerId: null,
            branchId: itemBranchId,
            locationId: itemLocationId,
          },
          moneyDigits,
        );
        this.bound.addLine(
          lines,
          {
            accountId: varianceAccountId,
            description: `عكس ${varianceLabel} (${itemLabel}) - ${docLabel}`,
            debit: 0,
            credit: amount,
            partnerType: 'none',
            partnerId: null,
            branchId: itemBranchId,
            locationId: itemLocationId,
          },
          moneyDigits,
        );
      }
    }

    const entryId = await this.bound.insertPostedJournal(queryable, {
      sourceType: 'negative_stock_cogs_variance',
      sourceId: params.sourceId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate,
      description: `قيد تسوية ${varianceLabel} - ${docLabel}`,
      branchId: headerBranchId,
      locationId: headerLocationId,
      createdBy: scope.userId,
      postedBy: scope.userId,
      lines,
    });
    return { posted: true, journalEntryId: entryId, totalVariance };
  }
}
