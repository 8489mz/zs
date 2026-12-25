import { Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors/app-error';
import { applyCustomerSubledgerEntry, applySupplierSubledgerEntry } from '../../../common/utils/partner-ledger-writer';
import { recordTreasuryTransaction } from '../../../common/utils/treasury-transaction-writer';
import { Kysely, Transaction, sql } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { Database } from '../../../database/database.types';

type DbOrTx = Kysely<Database> | Transaction<Database>;
type Trx = Transaction<Database>;

@Injectable()
export class PurchasesFinanceService {
  async assertNoBlockingThreeWayMatch(queryable: DbOrTx, supplierId: number, tenantId: string): Promise<void> {
    const blocking = await queryable
      .selectFrom('purchases')
      .select(['doc_no', 'three_way_match_status'])
      .where('tenant_id', '=', tenantId)
      .where('supplier_id', '=', supplierId)
      .where('status', '!=', 'cancelled')
      .where((eb) =>
        eb.or([
          eb('three_way_match_status', 'in', [
            'quantity_mismatch',
            'price_mismatch',
            'tolerance_exceeded',
            'unmatched_grn',
            'service_rejected',
          ]),
          eb.and([
            eb.or([eb('po_id', 'is not', null), eb('grn_id', 'is not', null)]),
            eb.or([eb('three_way_match_status', 'is', null), eb('three_way_match_status', '=', 'unmatched')]),
          ]),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    if (blocking) {
      throw new AppError(
        `لا يمكن السداد: فاتورة المورد رقم (${blocking.doc_no || '—'}) لم تجتز المطابقة الثلاثية (الحالة: ${blocking.three_way_match_status}).`,
        'THREE_WAY_MATCH_BLOCKING',
        400,
      );
    }
  }

  private tenantScope(actor: AuthContext) {
    return requireTenantScope(actor);
  }

  private tenantPredicate(actor: AuthContext) {
    const scope = this.tenantScope(actor);
    return sql<boolean>`tenant_id = ${scope.tenantId}`;
  }

  async addSupplierLedgerEntry(
    queryable: Trx,
    supplierId: number,
    amount: number,
    entryType: string,
    note: string,
    referenceType: string,
    referenceId: number,
    actor: AuthContext,
    branchId: number | null,
    locationId: number | null,
  ): Promise<void> {
    const scope = this.tenantScope(actor);
    // Canonical single-owner move (Core Pack 4 Axis 1): balance +
    // supplier_ledger in the caller's transaction.
    await applySupplierSubledgerEntry(queryable, {
      supplierId,
      entryType,
      amount,
      note,
      referenceType,
      referenceId,
      branchId,
      locationId,
      createdBy: actor.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
    });
  }

  async addCustomerLedgerEntry(
    queryable: Trx,
    customerId: number,
    amount: number,
    note: string,
    referenceType: string,
    referenceId: number,
    actor: AuthContext,
    branchId: number | null,
    locationId: number | null,
    vanTripId: number | null = null,
  ): Promise<void> {
    const scope = this.tenantScope(actor);
    // Canonical single-owner move: balance increment + ledger row in
    // one gateway (customer-subledger-single-owner guard). A customer
    // outside the tenant throws CUSTOMER_NOT_IN_TENANT and writes
    // nothing, where the old split threw a generic no-row error after
    // the same tenant-scoped update matched nothing.
    await applyCustomerSubledgerEntry(queryable, {
      customerId,
      entryType: 'customer_payment',
      amount,
      note,
      referenceType,
      referenceId,
      branchId,
      locationId,
      createdBy: actor.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      ...(vanTripId ? { vanTripId } : {}),
    });
  }

  async addTreasuryTransaction(
    queryable: Trx,
    txnType: string,
    amount: number,
    note: string,
    referenceType: string,
    referenceId: number,
    actor: AuthContext,
    branchId: number | null,
    locationId: number | null,
    paymentChannel: 'cash' | 'bank' | 'card' | 'wallet' | 'instapay' = 'cash',
    // INV-DRAWER-DOCUMENT-CASH-LINK: drawer shift link, or the 1111 chart leg.
    cashLeg?: { cashierShiftId?: number | null; chartAccountId?: number } | null,
  ): Promise<void> {
    const scope = this.tenantScope(actor);
    await recordTreasuryTransaction(queryable, {
      txnType,
      amount,
      paymentChannel,
      note,
      referenceType,
      referenceId,
      branchId,
      locationId,
      createdBy: actor.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      cashierShiftId: cashLeg?.cashierShiftId ?? null,
      chartAccountId: cashLeg?.chartAccountId,
    });
  }
}
