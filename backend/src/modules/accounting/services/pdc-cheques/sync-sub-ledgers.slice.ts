import { BadRequestException } from '@nestjs/common';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import {
  applyCustomerSubledgerEntry,
  applySupplierSubledgerEntry,
  assertSupplierPayableAvailableForDeduction,
} from '../../../../common/utils/partner-ledger-writer';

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
    // Cheque date first (read-only): a missing cheque now fails
    // before any balance move instead of after it inside the same
    // transaction — same rollback outcome, no partial write window.
    const chequeDate = await trx
      .selectFrom('accounting_cheques')
      .select(['last_action_date', 'issue_date'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', chequeId)
      .executeTakeFirstOrThrow();
    // Canonical single-owner move: balance increment + ledger row.
    // balance_after is the exact returned balance, never re-rounded
    // to 2dp (INV-PDC-SUBLEDGER-BALANCE-AFTER): the partner balance
    // is a SQL increment of book-digit amounts and balance_after
    // must equal it. toFixed(2) diverged by up to 0.005 on
    // 3-decimal tenants.
    await applyCustomerSubledgerEntry(trx, {
      customerId,
      entryType,
      amount,
      note,
      referenceType: 'pdc_cheque',
      referenceId: chequeId,
      createdAt: new Date(chequeDate.last_action_date || chequeDate.issue_date),
      createdBy: auth.userId ? Number(auth.userId) : null,
      branchId: null,
      locationId: null,
      tenantId,
      accountId,
      missingCustomerError: () => new BadRequestException('الشريك لا يتبع المنشأة؛ تم إلغاء العملية بالكامل.'),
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
    // Core Pack 4 Axis 1: an AP deduction (cheque issue / endorse /
    // restore of a bounced payable, amount < 0) locks the supplier
    // row and proves the amount is free payable — balance minus
    // reserved installments — before the balance moves. Call sites
    // also check before posting the journal; this is the defence
    // for every present and future sync caller. Credits back to AP
    // (bounce / return, amount > 0) need no availability proof.
    if (amount < 0) {
      await assertSupplierPayableAvailableForDeduction(trx, {
        tenantId,
        supplierId,
        amount: -amount,
        missingSupplierError: () => new BadRequestException('الشريك لا يتبع المنشأة؛ تم إلغاء العملية بالكامل.'),
      });
    }
    const chequeDate = await trx
      .selectFrom('accounting_cheques')
      .select(['last_action_date', 'issue_date'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', chequeId)
      .executeTakeFirstOrThrow();
    // Canonical single-owner move: balance increment + ledger row,
    // balance_after the exact stored balance, never re-rounded to
    // 2dp (INV-PDC-SUBLEDGER-BALANCE-AFTER).
    await applySupplierSubledgerEntry(trx, {
      supplierId,
      entryType,
      amount,
      note,
      referenceType: 'pdc_cheque',
      referenceId: chequeId,
      createdAt: new Date(chequeDate.last_action_date || chequeDate.issue_date),
      createdBy: auth.userId ? Number(auth.userId) : null,
      branchId: null,
      locationId: null,
      tenantId,
      accountId,
      missingSupplierError: () => new BadRequestException('الشريك لا يتبع المنشأة؛ تم إلغاء العملية بالكامل.'),
    });
  }
}
