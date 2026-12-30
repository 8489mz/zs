import { Kysely, sql, type Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import { UpsertSupplierDto } from '../dto/upsert-supplier.dto';
import {
  buildSupplierSearchPredicate,
  calculatePagination,
  mapSupplierRow,
  parsePartnersListQuery,
} from '../helpers/partners-listing.helper';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import type { RawBuilder } from 'kysely';

export interface SupplierCrudSliceBoundDeps {
  tenantPredicate: (actor: AuthContext, alias?: string) => RawBuilder<boolean>;
  tenantId: (actor: AuthContext) => string;
  tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };
  supplierNameExists: (name: string, actor: AuthContext, excludeId?: number) => Promise<boolean>;
  addSupplierOpeningBalance: (
    supplierId: number,
    amount: number,
    actor: AuthContext,
    db: Transaction<Database>,
  ) => Promise<void>;
}

export class SupplierCrudSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly bound: SupplierCrudSliceBoundDeps,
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

  private async supplierNameExists(name: string, actor: AuthContext, excludeId?: number): Promise<boolean> {
    return this.bound.supplierNameExists(name, actor, excludeId);
  }

  private async addSupplierOpeningBalance(
    supplierId: number,
    amount: number,
    actor: AuthContext,
    db: Transaction<Database>,
  ): Promise<void> {
    return this.bound.addSupplierOpeningBalance(supplierId, amount, actor, db);
  }
  async listSuppliers(query: Record<string, unknown>, actor: AuthContext): Promise<Record<string, unknown>> {
    const { page, pageSize, q, filter, isUnpagedDefault } = parsePartnersListQuery(query);

    let listQuery = this.db
      .selectFrom('suppliers')
      .selectAll()
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor));
    let countQuery = this.db
      .selectFrom('suppliers')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor));
    let summaryQuery = this.db
      .selectFrom('suppliers')
      .select((eb) => [
        eb.fn.countAll<number>().as('total_suppliers'),
        sql<number>`coalesce(sum(balance), 0)`.as('total_balance'),
        sql<number>`coalesce(sum(case when trim(notes) <> '' then 1 else 0 end), 0)`.as('with_notes'),
      ])
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor));

    const searchPredicate = buildSupplierSearchPredicate(q);
    if (searchPredicate) {
      listQuery = listQuery.where(searchPredicate);
      countQuery = countQuery.where(searchPredicate);
      summaryQuery = summaryQuery.where(searchPredicate);
    }

    if (filter === 'balance' || filter === 'debt') {
      listQuery = listQuery.where('balance', '>', 0);
      countQuery = countQuery.where('balance', '>', 0);
      summaryQuery = summaryQuery.where('balance', '>', 0);
    } else if (filter === 'withNotes') {
      const notesPredicate = sql<boolean>`trim(notes) <> ''`;
      listQuery = listQuery.where(notesPredicate);
      countQuery = countQuery.where(notesPredicate);
      summaryQuery = summaryQuery.where(notesPredicate);
    }

    if (isUnpagedDefault) {
      // Prompt 9: legacy unpaged default capped at 1000; page beyond it.
      const rows = await listQuery.orderBy('id', 'asc').limit(1000).execute();
      return {
        suppliers: rows.map((row) => mapSupplierRow(row)),
        pagination: { page: 1, pageSize: 1000, totalItems: rows.length, truncated: rows.length >= 1000 },
      };
    }

    const [rows, countRow, summaryRow] = await Promise.all([
      listQuery
        .orderBy('id', 'asc')
        .limit(pageSize)
        .offset((page - 1) * pageSize)
        .execute(),
      countQuery.executeTakeFirstOrThrow(),
      summaryQuery.executeTakeFirstOrThrow(),
    ]);

    const totalItems = Number(countRow.count || 0);

    return {
      suppliers: rows.map((row) => mapSupplierRow(row)),
      pagination: calculatePagination(page, pageSize, totalItems),
      summary: {
        totalSuppliers: Number(summaryRow.total_suppliers || 0),
        totalBalance: Number(summaryRow.total_balance || 0),
        withNotes: Number(summaryRow.with_notes || 0),
      },
    };
  }

  /* INV-SUPPLIER-ADVANCE-OVERDRAFT-LIMIT: validate the supplier type and
   * overdraft limit in the service, not only in the DTO — the service is
   * the real path, and a caller flag must never be trusted on its own.
   * Returns the values to persist; undefined means "leave unchanged".
   * A null limit means no approved advance facility (default cap zero). The limit must fit
   * tenant book precision, like every money amount. */
  private async validateSupplierTypeAndLimit(
    payload: UpsertSupplierDto,
    actor: AuthContext,
  ): Promise<{ supplierType?: 'supplier' | 'freelancer'; overdraftLimit?: number | null }> {
    let supplierType: 'supplier' | 'freelancer' | undefined;
    if (payload.supplierType !== undefined) {
      if (payload.supplierType !== 'supplier' && payload.supplierType !== 'freelancer') {
        throw new AppError('Supplier type must be supplier or freelancer', 'SUPPLIER_TYPE_INVALID', 400);
      }
      supplierType = payload.supplierType;
    }
    let overdraftLimit: number | null | undefined;
    if (payload.overdraftLimit !== undefined) {
      if (payload.overdraftLimit === null) {
        overdraftLimit = null;
      } else {
        const limit = Number(payload.overdraftLimit);
        const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, this.tenantId(actor)));
        const scale = 10 ** digits;
        if (!Number.isFinite(limit) || limit < 0 || Math.abs(limit * scale - Math.round(limit * scale)) > 0.000001) {
          throw new AppError(
            'Overdraft limit must be zero or more with at most tenant currency minor-unit precision',
            'SUPPLIER_OVERDRAFT_LIMIT_INVALID',
            400,
          );
        }
        overdraftLimit = limit;
      }
    }
    return { supplierType, overdraftLimit };
  }

  /* INV-SUPPLIER-OVERDRAFT-LIMIT-AUTHORITY (2026-12-30): creating a
   * positive advance facility or RAISING it is an accounting act.
   * Authority = the 'accounting' permission, super_admin, or '*'.
   * Deliberately NOT plain 'admin' (the inventory template is
   * role=admin without accounting/accounts — a stock-keeper must not
   * open a cash facility) and NOT 'accounts' (that is the payout
   * permission itself; copying the opening-balance gate below, which
   * includes accounts, would preserve self-approval: the cashier
   * template holds suppliers+accounts). Lowering, zeroing, clearing
   * (null) and re-saving the same value stay free under 'suppliers'
   * so daily edits never block. */
  private assertCanRaiseOverdraftLimit(
    actor: AuthContext,
    oldLimit: number | null,
    newLimit: number | null | undefined,
  ): void {
    if (newLimit === undefined || newLimit === null) return;
    if (!(newLimit > (oldLimit ?? 0) + 0.0001)) return;
    const allowed =
      actor.role === 'super_admin' || actor.permissions.includes('*') || actor.permissions.includes('accounting');
    if (!allowed) {
      throw new AppError(
        'إنشاء حد دفعات مقدمة للمورد أو رفعه يتطلب صلاحية المحاسبة أو إدارة النظام؛ خفض الحد أو إلغاؤه متاح، واطلب من المحاسب أو المالك رفع الحد',
        'SUPPLIER_OVERDRAFT_LIMIT_FORBIDDEN',
        403,
      );
    }
  }

  async createSupplier(payload: UpsertSupplierDto, actor: AuthContext): Promise<Record<string, unknown>> {
    const name = String(payload.name || '').trim();
    if (!name) throw new AppError('Supplier name is required', 'SUPPLIER_NAME_REQUIRED', 400);
    if (await this.supplierNameExists(name, actor))
      throw new AppError('Supplier already exists', 'SUPPLIER_EXISTS', 400);
    const { supplierType, overdraftLimit } = await this.validateSupplierTypeAndLimit(payload, actor);
    this.assertCanRaiseOverdraftLimit(actor, null, overdraftLimit);
    // Prompt 6 [P5]: a non-zero opening balance on a NEW supplier is an
    // accounting act — management/accounting authority required.
    if (Math.abs(Number(payload.balance || 0)) > 0.0001) {
      const allowed =
        actor.role === 'admin' ||
        actor.role === 'super_admin' ||
        actor.permissions.includes('accounting') ||
        actor.permissions.includes('accounts');
      if (!allowed) {
        throw new AppError(
          'Supplier opening balance requires management or accounting permission',
          'SUPPLIER_OPENING_BALANCE_FORBIDDEN',
          403,
        );
      }
    }

    const inserted = await this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('suppliers')
        .values({
          name,
          phone: String(payload.phone || '').trim(),
          address: String(payload.address || '').trim(),
          balance: 0,
          notes: String(payload.notes || '').trim(),
          metadata: payload.metadata ? JSON.stringify(payload.metadata) : null,
          supplier_type: supplierType ?? 'supplier',
          overdraft_limit: overdraftLimit ?? null,
          is_active: true,
          ...this.tenantFields(actor),
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      await this.addSupplierOpeningBalance(Number(inserted.id), Number(payload.balance || 0), actor, trx);
      await this.audit.logWithExecutor(
        trx,
        'إضافة مورد',
        `تم إضافة المورد ${name} بواسطة ${actor.username} — حد الدفعات المقدمة: ${overdraftLimit ?? 'بدون حد (لا دفعات مقدمة)'}`,
        actor,
      );
      return inserted;
    });

    const listing = await this.listSuppliers({}, actor);
    return { ok: true, suppliers: listing.suppliers, id: inserted.id, supplier: { id: inserted.id, name } };
  }

  async updateSupplier(id: number, payload: UpsertSupplierDto, actor: AuthContext): Promise<Record<string, unknown>> {
    const name = String(payload.name || '').trim();
    if (!name) throw new AppError('Supplier name is required', 'SUPPLIER_NAME_REQUIRED', 400);
    if (await this.supplierNameExists(name, actor, id))
      throw new AppError('Supplier already exists', 'SUPPLIER_EXISTS', 400);
    const { supplierType, overdraftLimit } = await this.validateSupplierTypeAndLimit(payload, actor);

    // Read-compare-write under the supplier row lock in one
    // transaction: without it a lowering actor who read a stale high
    // limit could write above the current value (an unauthorised
    // raise), and the audit old/new pair could lie.
    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('suppliers')
        .select(['id', 'balance', 'overdraft_limit'])
        .where('id', '=', id)
        .where('is_active', '=', true)
        .where(this.tenantPredicate(actor))
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw new AppError('Supplier not found', 'SUPPLIER_NOT_FOUND', 404);

      const requestedBalance = Number(payload.balance ?? existing.balance ?? 0);
      if (Math.abs(Number(existing.balance || 0) - requestedBalance) > 0.0001) {
        throw new AppError(
          'Balance cannot be edited from supplier form; use opening balance/import/reconcile flow',
          'SUPPLIER_BALANCE_EDIT_FORBIDDEN',
          400,
        );
      }
      const oldLimit = existing.overdraft_limit == null ? null : Number(existing.overdraft_limit);
      this.assertCanRaiseOverdraftLimit(actor, oldLimit, overdraftLimit);

      await trx
        .updateTable('suppliers')
        .set({
          name,
          phone: String(payload.phone || '').trim(),
          address: String(payload.address || '').trim(),
          notes: String(payload.notes || '').trim(),
          metadata: payload.metadata ? JSON.stringify(payload.metadata) : null,
          ...(supplierType !== undefined ? { supplier_type: supplierType } : {}),
          ...(overdraftLimit !== undefined ? { overdraft_limit: overdraftLimit } : {}),
          updated_at: sql`NOW()`,
        })
        .where('id', '=', id)
        .where(this.tenantPredicate(actor))
        .execute();

      const limitChanged = overdraftLimit !== undefined && overdraftLimit !== oldLimit;
      await this.audit.logWithExecutor(
        trx,
        'تعديل مورد',
        limitChanged
          ? `تم تحديث المورد #${id} بواسطة ${actor.username} — حد الدفعات المقدمة: ${oldLimit ?? 'بدون حد'} ← ${overdraftLimit ?? 'بدون حد (لا دفعات مقدمة)'}`
          : `تم تحديث المورد #${id} بواسطة ${actor.username}`,
        actor,
      );
    });
    const listing = await this.listSuppliers({}, actor);
    return { ok: true, suppliers: listing.suppliers };
  }

  async deleteSupplier(id: number, actor: AuthContext): Promise<Record<string, unknown>> {
    const supplier = await this.db
      .selectFrom('suppliers')
      .select(['id', 'balance'])
      .where('id', '=', id)
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();

    if (!supplier) throw new AppError('Supplier not found', 'SUPPLIER_NOT_FOUND', 404);
    if (Math.abs(Number(supplier.balance || 0)) > 0.0001)
      throw new AppError('Supplier has outstanding balance', 'SUPPLIER_HAS_BALANCE', 400);

    const [purchaseCount, paymentCount, ledgerCount] = await Promise.all([
      this.db
        .selectFrom('purchases')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('supplier_id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('supplier_payments')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('supplier_id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('supplier_ledger')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('supplier_id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirstOrThrow(),
    ]);

    if (Number(purchaseCount.count || 0) || Number(paymentCount.count || 0) || Number(ledgerCount.count || 0)) {
      throw new AppError('Supplier has financial history and cannot be deleted', 'SUPPLIER_HAS_HISTORY', 400);
    }

    await this.db
      .updateTable('suppliers')
      .set({ is_active: false, updated_at: sql`NOW()` })
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .execute();
    await this.audit.log('حذف مورد', `تم تعطيل المورد #${id} بواسطة ${actor.username}`, actor);

    const listing = await this.listSuppliers({}, actor);
    return { ok: true, suppliers: listing.suppliers };
  }
}
