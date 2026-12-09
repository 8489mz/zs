import { BadRequestException } from '@nestjs/common';
import { sql } from 'kysely';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { recordCustomerLedgerEntry, recordSupplierLedgerEntry } from '../../../../common/utils/partner-ledger-writer';

export class SyncSubLedgersSlice {
  constructor() {}

  async syncCustomerSubLedger(
    trx: any,
    auth: AuthContext,
    customerId: number,
    amount: number,
    entryType: string,
    note: string,
    chequeId: number,
  ): Promise<void> {
    const tenantId = String(auth.tenantId || '');
    const accountId = String(auth.accountId || tenantId);
    const updated = await trx
      .updateTable('customers')
      .set({
        balance: sql`COALESCE(balance, 0) + ${amount}`,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', customerId)
      .where('tenant_id', '=', tenantId)
      .returning(['balance'])
      .executeTakeFirst();

    if (!updated) throw new BadRequestException('الشريك لا يتبع المنشأة؛ تم إلغاء العملية بالكامل.');

    const chequeDate = await trx
      .selectFrom('accounting_cheques')
      .select(['last_action_date', 'issue_date'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', chequeId)
      .executeTakeFirstOrThrow();
    await recordCustomerLedgerEntry(trx, {
      customerId,
      entryType,
      amount,
      // Exact returned balance, never re-rounded to 2dp: the partner balance
      // is a SQL increment of book-digit amounts, and balance_after
      // must equal it (partner-subledger precedent). toFixed(2)
      // diverged by up to 0.005 on 3-decimal tenants.
      balanceAfter: Number(updated.balance),
      note,
      referenceType: 'pdc_cheque',
      referenceId: chequeId,
      createdAt: new Date(chequeDate.last_action_date || chequeDate.issue_date),
      createdBy: auth.userId ? Number(auth.userId) : null,
      branchId: null,
      locationId: null,
      tenantId,
      accountId,
    });
  }

  async syncSupplierSubLedger(
    trx: any,
    auth: AuthContext,
    supplierId: number,
    amount: number,
    entryType: string,
    note: string,
    chequeId: number,
  ): Promise<void> {
    const tenantId = String(auth.tenantId || '');
    const accountId = String(auth.accountId || tenantId);
    const updated = await trx
      .updateTable('suppliers')
      .set({
        balance: sql`COALESCE(balance, 0) + ${amount}`,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', supplierId)
      .where('tenant_id', '=', tenantId)
      .returning(['balance'])
      .executeTakeFirst();

    if (!updated) throw new BadRequestException('الشريك لا يتبع المنشأة؛ تم إلغاء العملية بالكامل.');

    const chequeDate = await trx
      .selectFrom('accounting_cheques')
      .select(['last_action_date', 'issue_date'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', chequeId)
      .executeTakeFirstOrThrow();
    await recordSupplierLedgerEntry(trx, {
      supplierId,
      entryType,
      amount,
      // Exact returned balance, never re-rounded to 2dp: see the customer
      // sync above (partner-subledger precedent).
      balanceAfter: Number(updated.balance),
      note,
      referenceType: 'pdc_cheque',
      referenceId: chequeId,
      createdAt: new Date(chequeDate.last_action_date || chequeDate.issue_date),
      createdBy: auth.userId ? Number(auth.userId) : null,
      branchId: null,
      locationId: null,
      tenantId,
      accountId,
    });
  }
}
