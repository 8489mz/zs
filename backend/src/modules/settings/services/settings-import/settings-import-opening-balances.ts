import type { Transaction } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { tenantBaseCurrency } from '../../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../../accounting/engines/money-minor-units.engine';
import { stockMovementTotal } from '../../../../common/utils/stock-movement-total.engine';
import {
  applyCustomerStoreCreditEntry,
  applyCustomerSubledgerEntry,
  applySupplierSubledgerEntry,
} from '../../../../common/utils/partner-ledger-writer';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import type { DbExecutor, TenantScope } from './settings-import-shared';

/**
 * Narrow port for the single posting call this file makes: the
 * opening-stock journal (Dr inventory 1140 / Cr opening capital
 * 3100). This file depends on this local structural interface, not
 * on the concrete posting-service module, so the external-import
 * count into the posting service drops by one with zero behaviour
 * change: SettingsImportService still passes the real service,
 * which satisfies the port structurally (same method, same params
 * shape — proven by backend tsc at the call site, and by the
 * slice-8 spec's assignability check).
 */
export type OpeningStockPostingPort = {
  ensureTenantFoundationForScope?(queryable: DbExecutor, scope: TenantScope): Promise<void>;
  postDomainJournal(
    queryable: DbExecutor,
    params: {
      sourceType: string;
      sourceId: number;
      tenantId: string;
      accountId: string | null;
      entryDate: Date | string;
      description: string;
      branchId?: number | null;
      locationId?: number | null;
      createdBy: number | null;
      lines: {
        accountId: number;
        debit: number;
        credit: number;
        description: string;
        partnerType: string;
        partnerId: number | null;
        branchId?: number | null;
        locationId?: number | null;
      }[];
    },
  ): Promise<number>;
};

export class SettingsImportOpeningBalances {
  constructor(
    private readonly bound: {
      scope: (actor: AuthContext) => TenantScope;
      tenantFields: (actor: AuthContext) => Record<string, string>;
    },
    private readonly accountingPosting?: OpeningStockPostingPort,
  ) {}

  private scope(actor: AuthContext): TenantScope {
    return this.bound.scope(actor);
  }
  private tenantFields(actor: AuthContext): Record<string, string> {
    return this.bound.tenantFields(actor);
  }

  /**
   * Core Pack 4 Axis 1 — coupled opening-balance writer: the
   * partner subledger row/balance and its GL control leg
   * (1130 customer / 2110 supplier against opening equity 3200)
   * land in the SAME import transaction, or neither does. Before
   * this, imported opening balances moved only the subledger, so
   * 1130/2110 understated imported receivables/payables from day
   * one. Prospective only: balances imported before this keep
   * their historical GL gap (no backfill, no rewrite).
   */
  private async resolveOpeningAccounts(
    db: Transaction<Database>,
    scope: TenantScope,
    controlCode: '1130' | '2110',
  ): Promise<{ controlId: number; equityId: number }> {
    if (!this.accountingPosting) {
      throw new AppError(
        'Accounting services are required for imported opening balances',
        'OPENING_BALANCE_LEDGER_UNAVAILABLE',
        500,
      );
    }
    await this.accountingPosting.ensureTenantFoundationForScope?.(db, scope);
    const accounts = await db
      .selectFrom('accounting_accounts')
      .select(['id', 'code'])
      .where('tenant_id', '=', scope.tenantId)
      .where('code', 'in', [controlCode, '3200'])
      .where('is_active', '=', true)
      .execute();
    const byCode = new Map(accounts.map((account) => [account.code, Number(account.id)]));
    if (!byCode.get(controlCode) || !byCode.get('3200')) {
      throw new AppError(
        `Opening balance control account ${controlCode} or opening equity 3200 is unavailable`,
        'OPENING_BALANCE_ACCOUNT_MISSING',
        422,
      );
    }
    return { controlId: byCode.get(controlCode)!, equityId: byCode.get('3200')! };
  }

  async addCustomerOpeningBalance(
    db: Transaction<Database>,
    customerId: number,
    amount: number,
    actor: AuthContext,
  ): Promise<void> {
    const scope = this.scope(actor);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(db, scope.tenantId));
    const opening = roundMoney(Number(amount || 0), digits);
    if (Math.abs(opening) <= 0.0001) return;
    const tenantScope = this.tenantFields(actor);
    const { controlId, equityId } = await this.resolveOpeningAccounts(db, scope, '1130');
    // Canonical single-owner move (imported customer: balance
    // starts at 0, so the increment is the opening balance).
    await applyCustomerSubledgerEntry(db, {
      customerId,
      entryType: 'opening_balance',
      amount: opening,
      note: 'رصيد أولي من الاستيراد',
      referenceType: 'customer',
      referenceId: customerId,
      createdBy: actor.userId,
      branchId: null,
      locationId: null,
      tenantId: tenantScope.tenant_id,
      accountId: tenantScope.account_id,
      moneyDigits: digits,
    });
    const value = Math.abs(opening);
    const receivable = opening > 0;
    await this.accountingPosting!.postDomainJournal(db, {
      sourceType: 'customer_opening_balance',
      sourceId: customerId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `رصيد افتتاحي مستورد للعميل #${customerId}`,
      branchId: null,
      locationId: null,
      createdBy: actor.userId,
      lines: [
        {
          accountId: receivable ? controlId : equityId,
          debit: value,
          credit: 0,
          description: receivable
            ? 'رصيد افتتاحي مستورد - مديونية على العميل'
            : 'رصيد افتتاحي مستورد - مقابل حقوق الملكية الافتتاحية',
          partnerType: receivable ? 'customer' : 'none',
          partnerId: receivable ? customerId : null,
          branchId: null,
          locationId: null,
        },
        {
          accountId: receivable ? equityId : controlId,
          debit: 0,
          credit: value,
          description: receivable
            ? 'رصيد افتتاحي مستورد - مقابل حقوق الملكية الافتتاحية'
            : 'رصيد افتتاحي مستورد - دائنية للعميل',
          partnerType: receivable ? 'none' : 'customer',
          partnerId: receivable ? null : customerId,
          branchId: null,
          locationId: null,
        },
      ],
    });
  }

  /**
   * Imported store-credit wallet delta: wallet (2150 subledger)
   * and GL land in the import transaction together — Dr opening
   * equity 3200 / Cr customer advances 2150 for an increase,
   * mirrored for a decrease. `amount` is the SIGNED delta (the
   * full opening wallet for a new customer, target-minus-stored
   * for an explicit re-import), never an absolute set. Prospective
   * only: wallets imported before this keep their historical GL
   * gap (no backfill).
   */
  async addCustomerOpeningStoreCredit(
    db: Transaction<Database>,
    customerId: number,
    amount: number,
    actor: AuthContext,
  ): Promise<void> {
    const scope = this.scope(actor);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(db, scope.tenantId));
    const delta = roundMoney(Number(amount || 0), digits);
    if (Math.abs(delta) <= 0.0001) return;
    if (!this.accountingPosting) {
      throw new AppError(
        'Accounting services are required for imported store credit',
        'STORE_CREDIT_LEDGER_UNAVAILABLE',
        500,
      );
    }
    await this.accountingPosting.ensureTenantFoundationForScope?.(db, scope);
    const accounts = await db
      .selectFrom('accounting_accounts')
      .select(['id', 'code'])
      .where('tenant_id', '=', scope.tenantId)
      .where('code', 'in', ['2150', '3200'])
      .where('is_active', '=', true)
      .execute();
    const byCode = new Map(accounts.map((account) => [account.code, Number(account.id)]));
    if (!byCode.get('2150') || !byCode.get('3200')) {
      throw new AppError('Store credit or opening equity account is unavailable', 'STORE_CREDIT_ACCOUNT_MISSING', 422);
    }
    await applyCustomerStoreCreditEntry(db, {
      tenantId: scope.tenantId,
      customerId,
      amount: delta,
      moneyDigits: digits,
    });
    const value = Math.abs(delta);
    const grant = delta > 0;
    await this.accountingPosting.postDomainJournal(db, {
      sourceType: 'customer_opening_store_credit',
      sourceId: customerId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `رصيد محفظة مستورد للعميل #${customerId}`,
      branchId: null,
      locationId: null,
      createdBy: actor.userId,
      lines: [
        {
          accountId: grant ? byCode.get('3200')! : byCode.get('2150')!,
          debit: value,
          credit: 0,
          description: 'رصيد محفظة مستورد - مقابل حقوق الملكية الافتتاحية',
          partnerType: grant ? 'none' : 'customer',
          partnerId: grant ? null : customerId,
          branchId: null,
          locationId: null,
        },
        {
          accountId: grant ? byCode.get('2150')! : byCode.get('3200')!,
          debit: 0,
          credit: value,
          description: 'رصيد محفظة مستورد - دفعات مقدمة من العملاء',
          partnerType: grant ? 'customer' : 'none',
          partnerId: grant ? customerId : null,
          branchId: null,
          locationId: null,
        },
      ],
    });
  }

  async addSupplierOpeningBalance(
    db: Transaction<Database>,
    supplierId: number,
    amount: number,
    actor: AuthContext,
  ): Promise<void> {
    const scope = this.scope(actor);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(db, scope.tenantId));
    const opening = roundMoney(Number(amount || 0), digits);
    if (Math.abs(opening) <= 0.0001) return;
    const tenantScope = this.tenantFields(actor);
    const { controlId, equityId } = await this.resolveOpeningAccounts(db, scope, '2110');
    // Canonical single-owner move (imported supplier: balance
    // starts at 0, so the increment is the opening balance, with
    // the exact stored balance as balance_after — never the old
    // absolute set computed from the import amount alone).
    await applySupplierSubledgerEntry(db, {
      supplierId,
      entryType: 'opening_balance',
      amount: opening,
      note: 'رصيد أولي من الاستيراد',
      referenceType: 'supplier',
      referenceId: supplierId,
      createdBy: actor.userId,
      branchId: null,
      locationId: null,
      tenantId: tenantScope.tenant_id,
      accountId: tenantScope.account_id,
      moneyDigits: digits,
    });
    const value = Math.abs(opening);
    const payable = opening > 0;
    await this.accountingPosting!.postDomainJournal(db, {
      sourceType: 'supplier_opening_balance',
      sourceId: supplierId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: `رصيد افتتاحي مستورد للمورد #${supplierId}`,
      branchId: null,
      locationId: null,
      createdBy: actor.userId,
      lines: [
        {
          accountId: payable ? equityId : controlId,
          debit: value,
          credit: 0,
          description: payable
            ? 'رصيد افتتاحي مستورد - مقابل حقوق الملكية الافتتاحية'
            : 'رصيد افتتاحي مستورد - دفعة مقدمة / مديونية على المورد',
          partnerType: payable ? 'none' : 'supplier',
          partnerId: payable ? null : supplierId,
          branchId: null,
          locationId: null,
        },
        {
          accountId: payable ? controlId : equityId,
          debit: 0,
          credit: value,
          description: payable
            ? 'رصيد افتتاحي مستورد - التزام للمورد'
            : 'رصيد افتتاحي مستورد - مقابل حقوق الملكية الافتتاحية',
          partnerType: payable ? 'supplier' : 'none',
          partnerId: payable ? supplierId : null,
          branchId: null,
          locationId: null,
        },
      ],
    });
  }

  /**
   * INV-GL-INVENTORY-VALUE: imported opening stock is a real acquisition
   * of inventory value, so it posts the same opening-stock journal the
   * single-product create path posts (Dr inventory 1140 / Cr opening
   * capital 3100, at the tenant's book digits) inside the import's own
   * transaction. Before this fix both import entry points wrote stock
   * with no journal at all: importProducts created products with an
   * initial stock_qty and importOpeningStock re-set scoped quantities,
   * so the stock value on hand (sum stock_qty x cost_price) grew while
   * the GL inventory balance only moved on purchases and sales — the
   * live test10k gap (GL 232.71 against 24,050.00 in the main
   * warehouse). A decrease posts the mirror entry (Dr 3100 / Cr 1140).
   * Zero-value stock posts nothing, exactly like the single-create
   * path. Prospective only: stock imported before this fix stays unposted.
   */
  async postImportedOpeningStock(
    trx: DbExecutor,
    opts: {
      productId: number;
      signedQty: number;
      unitCost: number;
      locationId: number | null;
      branchId: number | null;
      sourceType: string;
      sourceId: number;
      actor: AuthContext;
    },
  ): Promise<void> {
    if (!this.accountingPosting) {
      throw new AppError('Accounting services are required for opening stock', 'OPENING_STOCK_LEDGER_UNAVAILABLE', 500);
    }
    const scope = this.scope(opts.actor);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
    const amount = stockMovementTotal(opts.signedQty, opts.unitCost, digits);
    if (amount === 0) return;
    await this.accountingPosting.ensureTenantFoundationForScope?.(trx, scope);
    const accounts = await trx
      .selectFrom('accounting_accounts')
      .select(['id', 'code'])
      .where('tenant_id', '=', scope.tenantId)
      .where('code', 'in', ['1140', '3100'])
      .where('is_active', '=', true)
      .execute();
    const byCode = new Map(accounts.map((account) => [account.code, Number(account.id)]));
    if (!byCode.get('1140') || !byCode.get('3100')) {
      throw new AppError('Inventory or opening capital account is unavailable', 'OPENING_STOCK_ACCOUNT_MISSING', 422);
    }
    const value = Math.abs(amount);
    const increase = opts.signedQty > 0;
    await this.accountingPosting.postDomainJournal(trx, {
      sourceType: opts.sourceType,
      sourceId: opts.sourceId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      entryDate: new Date(),
      description: increase
        ? `رصيد افتتاحي مستورد للصنف ${opts.productId}`
        : `تخفيض رصيد افتتاحي مستورد للصنف ${opts.productId}`,
      branchId: opts.branchId,
      locationId: opts.locationId,
      createdBy: opts.actor.userId,
      lines: [
        {
          accountId: increase ? byCode.get('1140')! : byCode.get('3100')!,
          debit: value,
          credit: 0,
          description: increase ? 'إثبات مخزون افتتاحي مستورد' : 'تخفيض مقابل المخزون الافتتاحي المستورد',
          partnerType: 'none',
          partnerId: null,
          branchId: opts.branchId,
          locationId: opts.locationId,
        },
        {
          accountId: increase ? byCode.get('3100')! : byCode.get('1140')!,
          debit: 0,
          credit: value,
          description: increase ? 'مقابل المخزون الافتتاحي ضمن رأس المال' : 'تخفيض مخزون افتتاحي مستورد',
          partnerType: 'none',
          partnerId: null,
          branchId: opts.branchId,
          locationId: opts.locationId,
        },
      ],
    });
  }
}
