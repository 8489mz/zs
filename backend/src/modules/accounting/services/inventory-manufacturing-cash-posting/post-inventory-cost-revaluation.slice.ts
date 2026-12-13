import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { tenantBaseCurrency } from '../../accounting-currency';
import { assertAutomatedJournalPeriodOpen } from '../../accounting-period-lock';
import { currencyMoneyDigits } from '../../engines/money-minor-units.engine';
import type { DbOrTx, JournalLineDraft } from '../../accounting-posting.service';
import type { InventoryManufacturingCashPostingDeps } from './inventory-manufacturing-cash-posting.types';

export type PostInventoryCostRevaluationBoundDeps = {
  ensureTenantFoundation: (queryable: DbOrTx, auth: AuthContext) => Promise<void>;
  getTenantAccountingSettings: InventoryManufacturingCashPostingDeps['getTenantAccountingSettings'];
  toMoney: InventoryManufacturingCashPostingDeps['toMoney'];
  addLine: InventoryManufacturingCashPostingDeps['addLine'];
  insertPostedJournal: InventoryManufacturingCashPostingDeps['insertPostedJournal'];
  resolveSystemAccountByCode: InventoryManufacturingCashPostingDeps['resolveSystemAccountByCode'];
};

export interface PostInventoryCostRevaluationParams {
  productId: number;
  productName?: string | null;
  stockQty: number;
  oldCost: number;
  newCost: number;
  branchId?: number | null;
  locationId?: number | null;
  entryDate?: Date;
}

/**
 * Posts a balanced GL inventory revaluation entry when a stocked product's
 * unit cost_price is edited directly in master data, keeping GL 1140 equal
 * to stock_qty * cost_price across all sign combinations (positive/negative
 * stock x cost increase/decrease) while enforcing accounting period locks.
 */
export class PostInventoryCostRevaluationSlice {
  constructor(private readonly bound: PostInventoryCostRevaluationBoundDeps) {}

  async postInventoryCostRevaluation(
    queryable: DbOrTx,
    params: PostInventoryCostRevaluationParams,
    auth: AuthContext,
  ): Promise<{ posted: boolean; journalEntryId: number | null; delta: number }> {
    const scope = requireTenantScope(auth);
    await this.bound.ensureTenantFoundation(queryable, auth);

    const stockQty = Number(params.stockQty || 0);
    const oldCost = Number(params.oldCost || 0);
    const newCost = Number(params.newCost || 0);
    if (!Number.isFinite(stockQty) || !Number.isFinite(oldCost) || !Number.isFinite(newCost)) {
      return { posted: false, journalEntryId: null, delta: 0 };
    }
    if (Math.abs(stockQty) <= 0.00001 || Math.abs(newCost - oldCost) <= 0.0001) {
      return { posted: false, journalEntryId: null, delta: 0 };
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

    await assertAutomatedJournalPeriodOpen(queryable, scope.tenantId, entryDate, [inventoryAccountId]);

    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(queryable, scope.tenantId));
    const unit = 10 ** -moneyDigits;
    const oldValue = this.bound.toMoney(stockQty * oldCost, moneyDigits);
    const newValue = this.bound.toMoney(stockQty * newCost, moneyDigits);
    const revalDelta = this.bound.toMoney(newValue - oldValue, moneyDigits);
    if (Math.abs(revalDelta) < unit / 2) {
      return { posted: false, journalEntryId: null, delta: 0 };
    }

    const amount = this.bound.toMoney(Math.abs(revalDelta), moneyDigits);
    const branchId = params.branchId ? Number(params.branchId) : null;
    const locationId = params.locationId ? Number(params.locationId) : null;
    const label = String(params.productName || '').trim() || `#${params.productId}`;
    const lines: JournalLineDraft[] = [];

    if (revalDelta > 0) {
      const gainAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '7100');
      this.bound.addLine(
        lines,
        {
          accountId: inventoryAccountId,
          description: `إعادة تقييم زيادة تكلفة مخزون (${label})`,
          debit: amount,
          credit: 0,
          partnerType: 'none',
          partnerId: null,
          branchId,
          locationId,
        },
        moneyDigits,
      );
      this.bound.addLine(
        lines,
        {
          accountId: gainAccountId,
          description: `فروق إعادة تقييم مخزون دائنة (${label})`,
          debit: 0,
          credit: amount,
          partnerType: 'none',
          partnerId: null,
          branchId,
          locationId,
        },
        moneyDigits,
      );
    } else {
      const lossAccountId = await this.bound.resolveSystemAccountByCode(queryable, scope.tenantId, '5200');
      this.bound.addLine(
        lines,
        {
          accountId: lossAccountId,
          description: `فروق إعادة تقييم مخزون مدينة (${label})`,
          debit: amount,
          credit: 0,
          partnerType: 'none',
          partnerId: null,
          branchId,
          locationId,
        },
        moneyDigits,
      );
      this.bound.addLine(
        lines,
        {
          accountId: inventoryAccountId,
          description: `إعادة تقييم تخفيض تكلفة مخزون (${label})`,
          debit: 0,
          credit: amount,
          partnerType: 'none',
          partnerId: null,
          branchId,
          locationId,
        },
        moneyDigits,
      );
    }

    const entryId = await this.bound.insertPostedJournal(queryable, {
      sourceType: 'inventory_cost_revaluation',
      sourceId: params.productId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate,
      description: `قيد إعادة تقييم تكلفة المخزون - ${label} (${oldCost} → ${newCost})`,
      branchId,
      locationId,
      createdBy: auth.userId,
      postedBy: auth.userId,
      lines,
    });
    return { posted: true, journalEntryId: entryId, delta: revalDelta };
  }
}
