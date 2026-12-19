import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { generatePhoneSearchVariants } from '../../../core/utils/phone-utils';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import {
  applyCustomerStoreCreditEntry,
  applyCustomerSubledgerEntry,
  recordSupplierLedgerEntry,
} from '../../../common/utils/partner-ledger-writer';
import type { RawBuilder } from 'kysely';

export interface CustomerOpeningBalancesSliceBoundDeps {
  tenantPredicate: (actor: AuthContext, alias?: string) => RawBuilder<boolean>;
  tenantId: (actor: AuthContext) => string;
  tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };
}

export class CustomerOpeningBalancesSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly accountingPosting: AccountingPostingService,
    private readonly bound: CustomerOpeningBalancesSliceBoundDeps,
  ) {}

  private tenantPredicate(actor: AuthContext, alias?: string) {
    return this.bound.tenantPredicate(actor, alias);
  }

  private tenantId(actor: AuthContext): string {
    return this.bound.tenantId(actor);
  }

  private tenantFields(actor: AuthContext) {
    return this.bound.tenantFields(actor);
  }

  async customerNameExists(name: string, actor: AuthContext, excludeId?: number): Promise<boolean> {
    const row = await this.db
      .selectFrom('customers')
      .select(['id'])
      .where('is_active', '=', true)
      .where(sql`LOWER(name)`, '=', name.toLowerCase())
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();

    return Boolean(row && (!excludeId || Number(row.id) !== excludeId));
  }

  async findCustomerByPhone(
    phone: string,
    actor: AuthContext,
    excludeId?: number,
  ): Promise<{ id: number; name: string; phone: string } | null> {
    const trimmed = String(phone || '').trim();
    if (!trimmed) return null;
    const variants = generatePhoneSearchVariants(trimmed);
    let query = this.db
      .selectFrom('customers')
      .select(['id', 'name', 'phone'])
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor))
      .where('phone', 'in', variants);
    if (excludeId) query = query.where('id', '!=', excludeId);
    const row = await query.orderBy('id', 'asc').executeTakeFirst();
    if (!row) return null;
    return { id: Number(row.id), name: row.name, phone: row.phone || '' };
  }

  buildDuplicatePhoneWarning(existing: { id: number; name: string; phone: string }): Record<string, unknown> {
    return {
      message: `هذا الهاتف مسجل بالفعل للعميل ${existing.name}`,
      existingCustomer: { id: String(existing.id), name: existing.name, phone: existing.phone },
    };
  }

  async supplierNameExists(name: string, actor: AuthContext, excludeId?: number): Promise<boolean> {
    const row = await this.db
      .selectFrom('suppliers')
      .select(['id'])
      .where('is_active', '=', true)
      .where(sql`LOWER(name)`, '=', name.toLowerCase())
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();

    return Boolean(row && (!excludeId || Number(row.id) !== excludeId));
  }

  async addCustomerOpeningBalance(
    customerId: number,
    amount: number,
    actor: AuthContext,
    db: Kysely<Database>,
  ): Promise<void> {
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(db, this.tenantId(actor)));
    const openingBalance = roundMoney(Number(amount || 0), moneyDigits);
    if (Math.abs(openingBalance) <= 0.0001) return;

    const tenantScope = this.tenantFields(actor);
    // Canonical single-owner move (new customer: balance starts at
    // 0, so the increment is the opening balance, with the exact
    // stored balance as balance_after).
    await applyCustomerSubledgerEntry(db, {
      customerId,
      entryType: 'opening_balance',
      amount: openingBalance,
      note: 'رصيد افتتاحي',
      referenceType: 'customer',
      referenceId: customerId,
      createdBy: actor.userId,
      branchId: null,
      locationId: null,
      tenantId: tenantScope.tenant_id,
      accountId: tenantScope.account_id,
      moneyDigits,
    });

    await this.accountingPosting.postCustomerOpeningBalance(db, customerId, openingBalance, actor);
  }

  /**
   * Opening store credit (admin-entered on customer create): the
   * wallet (2150 subledger) and its GL leg land in the caller's
   * transaction together — Dr opening equity 3200 / Cr customer
   * advances 2150 for a positive wallet, mirrored for a negative
   * correction. Before this, the wallet was seeded on the insert
   * with no journal at all, so 2150 understated the wallet from
   * day one. Prospective only: wallets seeded before this keep
   * their historical GL gap (no backfill).
   */
  async addCustomerOpeningStoreCredit(
    customerId: number,
    amount: number,
    actor: AuthContext,
    db: Kysely<Database>,
  ): Promise<void> {
    const tenantScope = this.tenantFields(actor);
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(db, tenantScope.tenant_id));
    const openingCredit = roundMoney(Number(amount || 0), moneyDigits);
    if (Math.abs(openingCredit) <= 0.0001) return;
    await this.accountingPosting.ensureTenantFoundationForScope(db, {
      tenantId: tenantScope.tenant_id,
      accountId: tenantScope.account_id,
    });
    const storeCreditAccountId = await this.accountingPosting.resolveSystemAccountByCode(
      db,
      tenantScope.tenant_id,
      '2150',
    );
    const openingEquityId = await this.accountingPosting.resolveSystemAccountByCode(db, tenantScope.tenant_id, '3200');
    await applyCustomerStoreCreditEntry(db, {
      tenantId: tenantScope.tenant_id,
      customerId,
      amount: openingCredit,
      moneyDigits,
    });
    const value = Math.abs(openingCredit);
    const grant = openingCredit > 0;
    await this.accountingPosting.postDomainJournal(db, {
      sourceType: 'customer_opening_store_credit',
      sourceId: customerId,
      tenantId: tenantScope.tenant_id,
      accountId: tenantScope.account_id,
      entryDate: new Date(),
      description: `رصيد متجر افتتاحي للعميل #${customerId}`,
      branchId: null,
      locationId: null,
      createdBy: actor.userId,
      postedBy: actor.userId,
      lines: [
        {
          accountId: grant ? openingEquityId : storeCreditAccountId,
          debit: value,
          credit: 0,
          description: 'رصيد متجر افتتاحي - مقابل حقوق الملكية الافتتاحية',
          partnerType: grant ? 'none' : 'customer',
          partnerId: grant ? null : customerId,
          branchId: null,
          locationId: null,
        },
        {
          accountId: grant ? storeCreditAccountId : openingEquityId,
          debit: 0,
          credit: value,
          description: 'رصيد متجر افتتاحي - دفعات مقدمة من العملاء',
          partnerType: grant ? 'customer' : 'none',
          partnerId: grant ? customerId : null,
          branchId: null,
          locationId: null,
        },
      ],
    });
  }

  async addSupplierOpeningBalance(
    supplierId: number,
    amount: number,
    actor: AuthContext,
    db: Kysely<Database>,
  ): Promise<void> {
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(db, this.tenantId(actor)));
    const openingBalance = roundMoney(Number(amount || 0), moneyDigits);
    if (Math.abs(openingBalance) <= 0.0001) return;

    const tenantScope = this.tenantFields(actor);
    await recordSupplierLedgerEntry(db, {
      supplierId,
      entryType: 'opening_balance',
      amount: openingBalance,
      balanceAfter: openingBalance,
      note: 'رصيد افتتاحي',
      referenceType: 'supplier',
      referenceId: supplierId,
      createdBy: actor.userId,
      branchId: null,
      locationId: null,
      tenantId: tenantScope.tenant_id,
      accountId: tenantScope.account_id,
      moneyDigits,
    });

    await db
      .updateTable('suppliers')
      .set({ balance: openingBalance, updated_at: sql`NOW()` })
      .where('id', '=', supplierId)
      .where(this.tenantPredicate(actor))
      .execute();

    await this.accountingPosting.postSupplierOpeningBalance(db, supplierId, openingBalance, actor);
  }
}
