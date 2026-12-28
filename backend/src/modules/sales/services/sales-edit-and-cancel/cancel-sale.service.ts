import { tenantBaseCurrency } from '../../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../../accounting/engines/money-minor-units.engine';
import {
  applyCancelledSaleWacReblend,
  parseSaleLineFrozenCosts,
  recordWacMovementAccumulation,
  type WacProductAccumulator,
} from '../../helpers/sale-edit-wac.helper';
import { AppError } from '../../../../common/errors/app-error';
import { recordStockMovement } from '../../../../common/utils/stock-movement-writer';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../../core/auth/utils/tenant-boundary';
import { calculateRestoredStockQuantity, roundSaleResidual } from '../../helpers/sales-write.helper';
import { applyCustomerStoreCreditEntry } from '../../../../common/utils/partner-ledger-writer';
import { releaseInstallmentPlanOnSaleCancel } from '../sale-installment-plan.helper';
import { parseCustomerBalanceSnapshot } from '../../engines/pos-overpayment.engine';
import { assertSaleNotZatcaSigned } from '../../../tax-integration/services/zatca/zatca-invoice-status';
import { negateContribution, tripSaleContribution } from '../../../../common/utils/van-trip-counters.engine';
import { loadServiceProductIds } from '../../../../common/utils/service-products.util';
import { restoreImportLotsFromCancelledSale } from '../../../import-sales/helpers/import-lot-allocation.helper';
import { type Kysely, sql } from '../../../../database/kysely';
import {
  type SalesEditAndCancelDeps,
  applyTripCounterDelta,
  assertSaleHasNoVanLateDiscount,
  assertVanTripNotSettled,
  lockVanTripRow,
  resolveSalePriorCustomerDebtAndRepCash,
  isReceivableInCourierCustody,
} from './sales-edit-and-cancel-types';
import type { PreparedWasteAndShiftRefreshService } from './prepared-waste-and-shift-refresh.service';

export class CancelSaleService {
  constructor(
    private readonly db: SalesEditAndCancelDeps['db'],
    private readonly tx: SalesEditAndCancelDeps['tx'],
    private readonly audit: SalesEditAndCancelDeps['audit'],
    private readonly authz: SalesEditAndCancelDeps['authz'],
    private readonly finance: SalesEditAndCancelDeps['finance'],
    private readonly query: SalesEditAndCancelDeps['query'],
    private readonly accountingPosting: SalesEditAndCancelDeps['accountingPosting'],
    private readonly logger: SalesEditAndCancelDeps['logger'],
    private readonly releaseSaleSerials: SalesEditAndCancelDeps['releaseSaleSerials'],
    private readonly restoreSalePharmacyBatches: SalesEditAndCancelDeps['restoreSalePharmacyBatches'],
    private readonly restoreSaleInventoryBatches: SalesEditAndCancelDeps['restoreSaleInventoryBatches'],
    private readonly lockSaleStockRows: SalesEditAndCancelDeps['lockSaleStockRows'],
    private readonly detectPreparedWasteSale: PreparedWasteAndShiftRefreshService['detectPreparedWasteSale'],
    private readonly refreshClosedShiftForPostCloseChange: PreparedWasteAndShiftRefreshService['refreshClosedShiftForPostCloseChange'],
    private readonly ownerAlerts?: SalesEditAndCancelDeps['ownerAlerts'],
  ) {}

  async cancelSale(
    saleId: number,
    reason: string,
    managerPin: string,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    // INV-VAN-PAYMENT-REVERSAL-AUDIT: cancelling a posted invoice is
    // a money reversal — the reason is mandatory server-side for
    // every actor (the dialog already required it; an API caller
    // must not bypass it), so the reversals page always shows why.
    if (String(reason || '').trim().length < 3)
      throw new AppError('سبب إلغاء الفاتورة إجباري — اكتب سبباً واضحاً قبل التأكيد.', 'CANCEL_REASON_REQUIRED', 400);
    const isAdmin = auth.role === 'admin' || auth.role === 'super_admin';
    // INV-SALE-CANCEL-PASSWORD: every actor, admin included, proves
    // supervisor password/PIN server-side before cancelling.
    if (!managerPin) throw new AppError('كلمة مرور المشرف مطلوبة لإلغاء الفاتورة.', 'MANAGER_AUTH_REQUIRED', 400);
    const cancelApproval = await this.authz.authorizeDiscountOverride(managerPin, auth, this.db);
    let cancelAlertMeta: { docNo: string; total: number; branchName: string | null; moneyDigits: number } | null = null;
    await this.tx.runInTransaction(this.db, async (trx) => {
      // Cancel previously had no book-digits resolution: its reversal
      // residuals rounded with toFixed(2). Resolve the tenant's digits
      // on this transaction handle, as create/update do, before any
      // reversal amount is computed.
      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
      // forUpdate is mandatory here: without the row lock two concurrent cancel requests both read
      // status='posted', both pass the guard below, and stock is restored twice while the sale
      // journal is reversed twice. The lock serializes them so the second one hits the guard.
      const sale = await trx
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', saleId)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .forUpdate()
        .executeTakeFirst();
      if (!sale) throw new AppError('Sale not found', 'SALE_NOT_FOUND', 404);
      if (sale.exchange_return_id)
        throw new AppError('فاتورة استبدال مترابطة؛ استخدم مرتجعاً بدلاً من إلغائها', 'EXCHANGE_IMMUTABLE', 422);
      if (sale.status === 'cancelled') throw new AppError('Sale already cancelled', 'SALE_ALREADY_CANCELLED', 400);
      if (sale.status !== 'posted')
        throw new AppError('Only posted sales can be cancelled', 'SALE_CANCEL_STATUS_FORBIDDEN', 400);
      // INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: an account-excess
      // sale cancels keep-payment style (below) — invoice/stock/
      // revenue reverse, retained money stays on the customer
      // account, no cash refund and no whole-journal mirror.
      const balanceSnapshot = parseCustomerBalanceSnapshot(
        (sale as { customer_balance_snapshot?: unknown }).customer_balance_snapshot,
      );
      const isAccountExcessSale = Boolean(balanceSnapshot && balanceSnapshot.accountExcess > 0 && sale.customer_id);
      // INV-SPIRIT-POST-CLOSE-EDIT: cancelling after the original shift
      // closed was never blocked; the post-close fact is recorded in the
      // audit event below, and the closed shift's stored figures are
      // refreshed (recompute + stamp) below — a cancel normally nets to
      // the same figures, so the refresh writes nothing. Cash attribution
      // for a closed original shift already falls back to the cancelling
      // user's open shift (see below).
      const cancelOriginalShift = await trx
        .selectFrom('cashier_shifts')
        .select(['id', 'status'])
        .where('tenant_id', '=', scope.tenantId)
        .where('opened_by', '=', Number(sale.created_by || 0))
        .where('created_at', '<=', sale.created_at)
        .where(sql<boolean>`(closed_at is null or closed_at >= ${sale.created_at})`)
        .where(sql<boolean>`(${sale.branch_id}::int is null or branch_id is null or branch_id = ${sale.branch_id})`)
        .orderBy('id', 'desc')
        .executeTakeFirst();
      const postCloseCancel = cancelOriginalShift ? String(cancelOriginalShift.status || '') !== 'open' : false;
      const postCloseCancelShiftId = postCloseCancel && cancelOriginalShift ? Number(cancelOriginalShift.id) : null;
      // Same immutability as the edit path: cancelling a signed invoice
      // would reverse books the signed attestation still describes.
      assertSaleNotZatcaSigned(sale.zatca_status);
      // A field sale's trip counters were raised at creation time and
      // must be reversed with the cancellation. Lock the trip row now
      // (before any stock work, the order settleTrip uses); the
      // reversal itself runs below, after the cancellation guards. A
      // settled trip's invoice is refused outright below (P0-09).
      const tripId = Number(sale.van_trip_id || 0) || null;
      const tripState = tripId ? await lockVanTripRow(trx, scope.tenantId, tripId) : null;
      const tripOpen = Boolean(tripState?.open);
      // P0-09/P1-12: cancelling a settled-trip invoice would reverse
      // figures the settlement already closed the rep's custody on.
      // Refused on the locked trip row, regardless of the prospective
      // delivery_status='settled' stamp (historical settled sales may
      // not carry it); correction is by return only.
      assertVanTripNotSettled(tripState);
      // Neon hardening (2026-12-26): a VAN invoice cancel is a
      // supervisor-only void on an OPEN trip — never the rep/cashier
      // who sold it, never after submission/settlement. The void
      // itself posts the reversal journal below; prior returns and
      // later payments already refuse above/below.
      if (tripId) {
        const isSupervisor = isAdmin || (auth.permissions || []).includes('deliveryRepsAdmin');
        if (!isSupervisor)
          throw new AppError(
            'إلغاء فاتورة فان للمشرف فقط — المندوب أو الكاشير لا يلغي فاتورته',
            'VAN_CANCEL_SUPERVISOR_ONLY',
            403,
          );
        const tripRow = await trx
          .selectFrom('van_sales_trips')
          .select(['status', 'settlement_status'])
          .where('id', '=', tripId)
          .where('tenant_id', '=', scope.tenantId)
          .executeTakeFirst();
        if (
          !tripRow ||
          tripRow.status !== 'open' ||
          tripRow.settlement_status === 'settled' ||
          tripRow.settlement_status === 'submitted_by_rep'
        )
          throw new AppError(
            'إلغاء فاتورة الفان متاح فقط والرحلة مفتوحة؛ بعد التقديم أو التصفية استخدم مرتجعاً أو تسوية محاسبية',
            'VAN_CANCEL_TRIP_NOT_OPEN',
            409,
          );
      }
      const existingReturn = await trx
        .selectFrom('return_documents')
        .select('id')
        .where('return_type', '=', 'sale')
        .where('invoice_id', '=', saleId)
        .where('tenant_id', '=', scope.tenantId)
        .limit(1)
        .executeTakeFirst();
      if (existingReturn)
        throw new AppError('لا يمكن إلغاء فاتورة لها مرتجعات؛ استخدم تسوية محاسبية.', 'SALE_CANCEL_HAS_RETURNS', 400);
      // A later customer receipt is a separate financial transaction. Cancelling
      // the entire sale would reverse the original receivable while leaving that
      // receipt's ledger entry in place, producing a fictitious customer credit.
      // These invoices must be handled via an explicit return/credit note.
      const laterAllocations = await trx
        .selectFrom('payment_allocations')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('invoice_type', '=', 'sale')
        .where('invoice_id', '=', saleId)
        .limit(1)
        .executeTakeFirst();
      if (laterAllocations) {
        throw new AppError(
          'لا يمكن إلغاء فاتورة تم تحصيل سداد لاحق عليها؛ استخدم مرتجعاً أو تسوية محاسبية',
          'SALE_CANCEL_HAS_LATER_PAYMENTS',
          422,
        );
      }
      const originalPaymentTotal = await trx
        .selectFrom('sale_payments')
        .select(sql<number>`coalesce(sum(amount), 0)`.as('amount'))
        .where('tenant_id', '=', scope.tenantId)
        .where('sale_id', '=', saleId)
        .executeTakeFirst();
      const recordedSalePayments = Number(originalPaymentTotal?.amount || 0);
      if (recordedSalePayments > 0 && Number(sale.paid_amount || 0) > recordedSalePayments + 0.009) {
        throw new AppError(
          'الفاتورة تحتوي على تحصيلات لاحقة غير مرتبطة؛ يجب تسويتها قبل الإلغاء',
          'SALE_CANCEL_PAYMENT_RECONCILIATION_REQUIRED',
          409,
        );
      }

      // Guard against cancelling a sale that already has an active/approved van field return.
      let existingVanReturn: { id: number } | undefined;
      try {
        const vfrReg = await sql<{ tbl: string | null }>`
          select to_regclass('public.van_field_returns')::text as tbl
        `.execute(trx);
        if (vfrReg.rows?.[0]?.tbl) {
          existingVanReturn = (await (trx as unknown as Kysely<Record<string, Record<string, unknown>>>)
            .selectFrom('van_field_returns')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .where('sale_id', '=', saleId)
            .where(sql<boolean>`status in ('pending', 'pending_approval', 'approved')`)
            .limit(1)
            .executeTakeFirst()) as { id: number } | undefined;
        }
      } catch {
        existingVanReturn = undefined;
      }
      if (existingVanReturn) {
        throw new AppError(
          'لا يمكن إلغاء فاتورة عليها مرتجع ميداني مسجل أو معتمد؛ راجع المرتجعات الميدانية أولاً',
          'SALE_CANCEL_HAS_VAN_RETURNS',
          409,
        );
      }

      await assertSaleHasNoVanLateDiscount(trx, scope.tenantId, saleId, 'cancel');

      // Kitchen consumption is irreversible once preparation starts. Reversing the
      // original sale journal would re-credit consumed ingredient inventory and
      // reverse historical COGS. After prep, require the financial-only return path.
      if (sale.delivery_status === 'settled') {
        throw new AppError(
          'لا يمكن إلغاء طلب دليفري تمت تسوية عهدته؛ استخدم مرتجعاً مالياً',
          'DELIVERY_SETTLED_CANCEL_USE_RETURN',
          409,
        );
      }
      // Reverse the cancelled sale's trip-counter contribution while
      // the trip row is still locked by this transaction.
      if (tripOpen && tripId) {
        const paymentRows = await trx
          .selectFrom('sale_payments')
          .select(['amount', 'payment_channel'])
          .where('sale_id', '=', saleId)
          .where('tenant_id', '=', scope.tenantId)
          .execute();
        let oldLedgerCredit: number | null = null;
        if (String(sale.payment_channel || '').toLowerCase() === 'mixed') {
          const ledgerRow = await trx
            .selectFrom('customer_ledger')
            .select('amount')
            .where('reference_type', '=', 'sale')
            .where('reference_id', '=', saleId)
            .where('entry_type', '=', 'sale_credit')
            .where('tenant_id', '=', scope.tenantId)
            .orderBy('id', 'desc')
            .executeTakeFirst();
          oldLedgerCredit = ledgerRow ? Number(ledgerRow.amount || 0) : null;
        }
        const oldContribution = tripSaleContribution({
          total: sale.total,
          paidAmount: sale.paid_amount,
          paymentChannel: sale.payment_channel,
          payments: paymentRows,
          ledgerCreditAmount: oldLedgerCredit ?? undefined,
        });
        await applyTripCounterDelta(trx, scope.tenantId, tripId, negateContribution(oldContribution));
      }
      const isPreparedWaste = await this.detectPreparedWasteSale(trx, sale, scope.tenantId);
      const items = await trx
        .selectFrom('sale_items')
        .selectAll()
        .where('sale_id', '=', saleId)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .execute();
      await releaseInstallmentPlanOnSaleCancel(trx, scope.tenantId, saleId);
      await this.lockSaleStockRows(trx, scope, items);
      await this.restoreSalePharmacyBatches(trx, saleId, items, scope, false);
      await this.restoreSaleInventoryBatches(trx, saleId, items, scope, false);
      await restoreImportLotsFromCancelledSale(trx, { tenantId: scope.tenantId, saleId });
      const restoredWacByProduct: WacProductAccumulator = new Map();
      const serviceIds = await loadServiceProductIds(
        trx,
        scope.tenantId,
        items.map((line) => line.product_id),
      );
      for (const item of [...items].sort((a, b) => Number(a.product_id || 0) - Number(b.product_id || 0))) {
        if (!item.product_id) continue;
        const frozenCosts = parseSaleLineFrozenCosts(item);
        const product = await trx
          .selectFrom('products')
          .select(['stock_qty'])
          .where('id', '=', item.product_id)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .executeTakeFirst();
        if (!product)
          throw new AppError(
            'لا يمكن إلغاء البيع: الصنف الأصلي مفقود ويحتاج تسوية مخزون',
            'SALE_CANCEL_PRODUCT_RECONCILIATION_REQUIRED',
            409,
          );
        const { restoreQty } = calculateRestoredStockQuantity(product.stock_qty, item.qty, item.unit_multiplier);

        const allocations = await trx
          .selectFrom('sale_line_stock_allocations')
          .selectAll()
          .where('sale_line_id', '=', item.id)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .execute();

        if (allocations.length > 0) {
          for (const alloc of allocations) {
            // If meal was already prepared in kitchen, cooked food and consumed ingredients must not be restored to physical inventory
            if (isPreparedWaste) {
              continue;
            }
            const qtyToRestore = Number(alloc.quantity || 0);

            // Find branch for this location
            const locData = await trx
              .selectFrom('stock_locations')
              .select('branch_id')
              .where('id', '=', alloc.location_id)
              .where('tenant_id', '=', scope.tenantId)
              .executeTakeFirst();
            if (!locData)
              throw new AppError(
                'مخزن الفاتورة لم يعد صالحاً؛ يلزم تسوية قبل الإلغاء',
                'SALE_CANCEL_LOCATION_RECONCILIATION_REQUIRED',
                409,
              );
            const branchId = locData.branch_id ?? sale.branch_id;

            const move = await recordStockMovement(trx, {
              productId: alloc.product_id,
              delta: qtyToRestore,
              branchId: branchId,
              locationId: alloc.location_id,
              tenantId: scope.tenantId,
              accountId: scope.accountId,
              allowNegative: true,
              movementType: 'sale_cancel',
              referenceType: 'sale',
              referenceId: saleId,
              reason: 'sale_cancel',
              note: `Cancel S-${saleId}`,
              createdBy: auth.userId,
              moneyDigits,
            });
            if (frozenCosts.hasValidCost) {
              const allocPid = Number(alloc.product_id);
              const unitCost =
                allocPid === Number(item.product_id)
                  ? frozenCosts.parentBaseUnitCost
                  : frozenCosts.modifierBaseUnitCosts.get(allocPid);
              if (unitCost !== undefined) {
                recordWacMovementAccumulation(restoredWacByProduct, allocPid, qtyToRestore, unitCost, move.globalAfter);
              }
            }
          }
        } else {
          // Fallback for legacy sales without allocations
          // A service never left stock, so there is nothing to restore.
          if (isPreparedWaste || serviceIds.has(Number(item.product_id))) {
            continue;
          }
          const move = await recordStockMovement(trx, {
            productId: Number(item.product_id),
            delta: restoreQty,
            branchId: sale.branch_id,
            locationId: sale.location_id,
            tenantId: scope.tenantId,
            accountId: scope.accountId,
            movementType: 'sale_cancel',
            referenceType: 'sale',
            referenceId: saleId,
            reason: 'sale_cancel',
            note: `Cancel S-${saleId}`,
            createdBy: auth.userId,
            moneyDigits,
          });
          if (frozenCosts.hasValidCost) {
            recordWacMovementAccumulation(
              restoredWacByProduct,
              Number(item.product_id),
              restoreQty,
              frozenCosts.parentBaseUnitCost,
              move.globalAfter,
            );
          }
        }
      }
      await applyCancelledSaleWacReblend(trx, this.accountingPosting, {
        tenantId: scope.tenantId,
        roundBookMoney: (value) => roundMoney(value, moneyDigits),
        restoredByProduct: restoredWacByProduct,
        saleId,
        docLabel: sale.doc_no || `S-${saleId}`,
        branchId: sale.branch_id ? Number(sale.branch_id) : null,
        locationId: sale.location_id ? Number(sale.location_id) : null,
        auth,
      });

      await this.releaseSaleSerials(trx, saleId, scope.tenantId);
      const collectibleTotal = Math.max(0, Number(sale.total || 0) - Number(sale.store_credit_used || 0));
      const originalPayments = await trx
        .selectFrom('sale_payments')
        .select(['amount', 'payment_channel'])
        .where('sale_id', '=', saleId)
        .where('tenant_id', '=', scope.tenantId)
        .execute();
      const originalPaid = originalPayments.length
        ? originalPayments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0)
        : Number(sale.paid_amount || 0);
      const { oldCustomerDebt: remainingDebt } = await resolveSalePriorCustomerDebtAndRepCash(trx, {
        tenantId: scope.tenantId,
        saleId,
        saleOrigin: sale.sale_origin,
        paymentType: sale.payment_type,
        collectibleTotal,
        recordedPaid: originalPaid,
        moneyDigits,
      });
      // Read before reverseSaleJournal: it also reverses the custody reclassification.
      const inCourierCustody = await isReceivableInCourierCustody(trx, this.accountingPosting, sale, saleId, auth);
      if (sale.customer_id && remainingDebt > 0 && !inCourierCustody) {
        await this.finance.createCustomerLedgerEntry(
          trx,
          sale.customer_id,
          -remainingDebt,
          `عكس فاتورة بيع S-${saleId}`,
          saleId,
          auth,
        );
      }
      if (originalPayments.length === 0 && originalPaid > 0 && sale.payment_channel === 'mixed') {
        throw new AppError(
          'فاتورة قديمة بمدفوعات مختلطة دون تفاصيل تحتاج تسوية قبل الإلغاء',
          'SALE_CANCEL_PAYMENT_RECONCILIATION_REQUIRED',
          409,
        );
      }
      const cashRefundTotal = isAccountExcessSale
        ? 0
        : originalPayments.length > 0
          ? originalPayments
              .filter((payment) => payment.payment_channel === 'cash')
              .reduce((sum, payment) => sum + Number(payment.amount || 0), 0)
          : sale.payment_channel === 'cash'
            ? originalPaid
            : 0;
      // INV-POS-VAN-TRIP-NO-DOUBLE-COUNT: a cash sale on an open van trip
      // never entered any cashier drawer (its cash sat in rep custody and
      // its trip counter was already decremented above), so cancelling it
      // must not withdraw cash from a drawer or demand an open shift.
      const isUnsettledVanRepCash = Boolean(tripOpen && String(sale.collection_status || '') === 'prepaid_by_rep');
      // A rep-prepaid delivery's cash never entered a drawer (the rep holds
      // it and shift expected cash excludes it): mirror the sale-linked row
      // written at creation, with no shift and no drawer requirement.
      const isRepHeldDeliveryCash = !tripId && String(sale.collection_status || '') === 'prepaid_by_rep';
      if (cashRefundTotal > 0 && isRepHeldDeliveryCash) {
        await this.finance.addTreasuryTransaction(
          trx,
          -roundSaleResidual(cashRefundTotal, moneyDigits),
          `إلغاء فاتورة بيع S-${saleId}`,
          saleId,
          auth,
          sale.branch_id,
          sale.location_id,
        );
      } else if (cashRefundTotal > 0 && !isUnsettledVanRepCash) {
        // INV-CROSS-SHIFT-CANCEL-CASH-ATTRIBUTION: the refund belongs
        // to the shift that took the sale's cash — the opener's shift
        // whose window contains the sale, branch-scoped like the
        // fallback lookup and hasOpenCashierShift (one open shift
        // per user, so the creator's open shift on the branch is
        // the drawer that took the cash) — so that shift nets the
        // restored receipt (computeShiftCancelledSaleCashReceipts)
        // against the refund and the cancelling shift is untouched.
        // Only when that original shift is closed does the refund
        // fall back to the cancelling user's latest open shift on the
        // branch, as before; the closed shift's stored figures are
        // refreshed separately by the stamped recompute below (a
        // cancel normally nets to the same figures), and admins with
        // no open shift keep the sale-linked row.
        const originalCashShift =
          Number(sale.created_by || 0) > 0 && sale.created_at
            ? await trx
                .selectFrom('cashier_shifts')
                .select(['id', 'status'])
                .where('tenant_id', '=', scope.tenantId)
                .where('opened_by', '=', Number(sale.created_by))
                .where('created_at', '<=', sale.created_at)
                .where(sql<boolean>`(closed_at is null or closed_at >= ${sale.created_at})`)
                .where(
                  sql<boolean>`(${sale.branch_id}::int is null or branch_id is null or branch_id = ${sale.branch_id})`,
                )
                .orderBy('id', 'desc')
                .forUpdate()
                .executeTakeFirst()
            : undefined;
        const refundShiftQuery = trx
          .selectFrom('cashier_shifts')
          .select('id')
          .where('opened_by', '=', auth.userId)
          .where('status', '=', 'open')
          .where('tenant_id', '=', scope.tenantId);
        const fallbackShift =
          originalCashShift && String(originalCashShift.status || '') === 'open'
            ? undefined
            : await (
                sale.branch_id == null
                  ? refundShiftQuery.where('branch_id', 'is', null)
                  : refundShiftQuery.where('branch_id', '=', sale.branch_id)
              )
                .orderBy('id', 'desc')
                .forUpdate()
                .executeTakeFirst();
        const refundShift =
          originalCashShift && String(originalCashShift.status || '') === 'open' ? originalCashShift : fallbackShift;
        if (!refundShift && !['admin', 'super_admin'].includes(auth.role)) {
          throw new AppError('يجب فتح وردية على الفرع قبل رد نقدية فاتورة ملغاة', 'OPEN_SHIFT_REQUIRED', 400);
        }
        await this.finance.addTreasuryTransaction(
          trx,
          -roundSaleResidual(cashRefundTotal, moneyDigits),
          `إلغاء فاتورة بيع S-${saleId}`,
          saleId,
          auth,
          sale.branch_id,
          sale.location_id,
          refundShift?.id || null,
        );
      }

      if (Number(sale.store_credit_used || 0) > 0 && sale.customer_id) {
        // Canonical wallet owner: atomic restore in this
        // transaction (the sale journal reversal credits GL 2150
        // back in the same transaction).
        await applyCustomerStoreCreditEntry(trx, {
          tenantId: scope.tenantId,
          customerId: Number(sale.customer_id),
          amount: Number(sale.store_credit_used || 0),
          moneyDigits,
        });
      }

      // Keep-payment reallocation: the invoice-applied portion
      // shifts to the customer's CURRENT prior debt first, then to
      // store credit; original prior/store portions stay untouched.
      let cancelledReallocation: { appliedToPriorBalance: number; newStoreCredit: number } | null = null;
      let cancelledSnapshotJson: string | null = null;
      if (isAccountExcessSale && balanceSnapshot && sale.customer_id) {
        const customerRow = await trx
          .selectFrom('customers')
          .select(['balance', 'store_credit_balance'])
          .where('id', '=', Number(sale.customer_id))
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .forUpdate()
          .executeTakeFirst();
        const currentPriorDebt = Math.max(0, Number(customerRow?.balance || 0));
        const appliedToPriorBalance = roundMoney(
          Math.min(balanceSnapshot.appliedToInvoice, currentPriorDebt),
          moneyDigits,
        );
        cancelledReallocation = {
          appliedToPriorBalance,
          newStoreCredit: roundMoney(
            Math.max(0, balanceSnapshot.appliedToInvoice - appliedToPriorBalance),
            moneyDigits,
          ),
        };
        if (cancelledReallocation.appliedToPriorBalance > 0) {
          await this.finance.addCustomerPaymentLedgerEntry(
            trx,
            Number(sale.customer_id),
            -cancelledReallocation.appliedToPriorBalance,
            `إلغاء فاتورة بيع S-${saleId} مع بقاء المدفوع — خصم من الحساب القديم`,
            'sale',
            saleId,
            auth,
            sale.branch_id,
            sale.location_id,
          );
        }
        if (cancelledReallocation.newStoreCredit > 0) {
          await applyCustomerStoreCreditEntry(trx, {
            tenantId: scope.tenantId,
            customerId: Number(sale.customer_id),
            amount: cancelledReallocation.newStoreCredit,
            moneyDigits,
          });
        }
        // Snapshot/status visibility: the frozen sale snapshot gains
        // the cancellation reallocation; the original figures stay.
        // customerRow was read AFTER the store-credit restore above,
        // so its wallet already includes the restored spend.
        const endingBalance = roundMoney(currentPriorDebt - cancelledReallocation.appliedToPriorBalance, moneyDigits);
        const endingStoreCredit = roundMoney(
          Number(customerRow?.store_credit_balance || 0) + cancelledReallocation.newStoreCredit,
          moneyDigits,
        );
        const updatedSnapshot = {
          ...balanceSnapshot,
          cancelledReallocation: {
            appliedToPriorBalance: cancelledReallocation.appliedToPriorBalance,
            newStoreCredit: cancelledReallocation.newStoreCredit,
            endingBalance,
            endingStoreCredit,
          },
          cancelled: {
            // The WHOLE retained tender stays on the account:
            // invoice-applied portion plus the original excess.
            keptOnAccountAmount: roundMoney(
              balanceSnapshot.appliedToInvoice + balanceSnapshot.accountExcess,
              moneyDigits,
            ),
            endingBalance,
            endingStoreCredit,
          },
        };
        cancelledSnapshotJson = JSON.stringify(updatedSnapshot);
      } else if (balanceSnapshot && sale.customer_id) {
        // Ordinary customer sale: payment refunded / debt reversed
        // above, so nothing stays on the account from this invoice.
        const customerRow = await trx
          .selectFrom('customers')
          .select(['balance', 'store_credit_balance'])
          .where('id', '=', Number(sale.customer_id))
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .forUpdate()
          .executeTakeFirst();
        cancelledSnapshotJson = JSON.stringify({
          ...balanceSnapshot,
          cancelled: {
            keptOnAccountAmount: 0,
            endingBalance: roundMoney(Math.max(0, Number(customerRow?.balance || 0)), moneyDigits),
            endingStoreCredit: roundMoney(Math.max(0, Number(customerRow?.store_credit_balance || 0)), moneyDigits),
          },
        });
      }

      // Reconcile Customer Loyalty Points on Cancellation (ZS-078)
      if (sale.customer_id) {
        const customerId = Number(sale.customer_id);

        // 1. Claw back earned points
        const earnLog = await trx
          .selectFrom('customer_loyalty_logs')
          .select(['points_change'])
          .where('sale_id', '=', saleId)
          .where('action_type', '=', 'earn')
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .executeTakeFirst();

        if (earnLog && Number(earnLog.points_change) > 0) {
          const earnedPoints = Number(earnLog.points_change);
          const previousClawbacks = await trx
            .selectFrom('customer_loyalty_logs')
            .select(sql<number>`COALESCE(SUM(ABS(points_change)), 0)`.as('total_clawed'))
            .where('sale_id', '=', saleId)
            .where('action_type', 'in', ['return_clawback', 'cancel_clawback', 'edit_clawback'])
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .executeTakeFirst();
          const alreadyClawed = Number(previousClawbacks?.total_clawed || 0);
          const clawbackDelta = Math.max(0, earnedPoints - alreadyClawed);

          if (clawbackDelta > 0) {
            const cust = await trx
              .selectFrom('customers')
              .select(['loyalty_points'])
              .where('id', '=', customerId)
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .forUpdate()
              .executeTakeFirst();
            const currentBal = Number(cust?.loyalty_points || 0);
            const balanceAfter = Math.max(0, Number((currentBal - clawbackDelta).toFixed(2)));

            await trx
              .updateTable('customers')
              .set({ loyalty_points: balanceAfter, updated_at: sql`NOW()` })
              .where('id', '=', customerId)
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .execute();

            await trx
              .insertInto('customer_loyalty_logs')
              .values({
                tenant_id: scope.tenantId,
                account_id: scope.accountId,
                customer_id: customerId,
                points_change: -clawbackDelta,
                balance_after: balanceAfter,
                action_type: 'cancel_clawback',
                sale_id: saleId,
                notes: `خصم ${clawbackDelta} نقطة ولاء مكتسبة بسبب إلغاء الفاتورة S-${saleId}`,
                created_at: sql`NOW()`,
              })
              .execute();
          }
        }

        // 2. Refund redeemed points
        const redeemLog = await trx
          .selectFrom('customer_loyalty_logs')
          .select(['points_change'])
          .where('sale_id', '=', saleId)
          .where('action_type', '=', 'redeem')
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .executeTakeFirst();

        if (redeemLog && Number(redeemLog.points_change) < 0) {
          const totalRedeemed = Math.abs(Number(redeemLog.points_change));
          const previousRefunds = await trx
            .selectFrom('customer_loyalty_logs')
            .select(sql<number>`COALESCE(SUM(points_change), 0)`.as('total_refunded'))
            .where('sale_id', '=', saleId)
            .where('action_type', 'in', ['return_refund', 'cancel_refund', 'edit_refund'])
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .executeTakeFirst();
          const alreadyRefunded = Number(previousRefunds?.total_refunded || 0);
          const refundDelta = Math.max(0, totalRedeemed - alreadyRefunded);

          if (refundDelta > 0) {
            const cust = await trx
              .selectFrom('customers')
              .select(['loyalty_points'])
              .where('id', '=', customerId)
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .forUpdate()
              .executeTakeFirst();
            const currentBal = Number(cust?.loyalty_points || 0);
            const balanceAfter = Number((currentBal + refundDelta).toFixed(2));

            await trx
              .updateTable('customers')
              .set({ loyalty_points: balanceAfter, updated_at: sql`NOW()` })
              .where('id', '=', customerId)
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .execute();

            await trx
              .insertInto('customer_loyalty_logs')
              .values({
                tenant_id: scope.tenantId,
                account_id: scope.accountId,
                customer_id: customerId,
                points_change: refundDelta,
                balance_after: balanceAfter,
                action_type: 'cancel_refund',
                sale_id: saleId,
                notes: `رد ${refundDelta} نقطة ولاء مستبدلة سابقاً بسبب إلغاء الفاتورة S-${saleId}`,
                created_at: sql`NOW()`,
              })
              .execute();
          }
        }
      }

      await trx
        .updateTable('sales')
        .set({
          ...(cancelledSnapshotJson ? { customer_balance_snapshot: cancelledSnapshotJson } : {}),
          status: 'cancelled',
          cancel_reason: String(reason || '').trim(),
          cancelled_by: auth.userId,
          cancelled_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', saleId)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .execute();
      await trx
        .insertInto('pos_audit_events')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          event_type: 'invoice_cancel',
          user_id: auth.userId,
          sale_id: saleId,
          product_id: null,
          amount: Number(sale.total || 0),
          reason: String(reason || '').trim(),
          metadata: {
            managerApproved: true,
            approvedByName: cancelApproval.authorizedByName,
            approvedById: cancelApproval.authorizedById ?? null,
            approvalMode: cancelApproval.mode,
            ...(postCloseCancel ? { postClose: true, originalShiftId: postCloseCancelShiftId } : {}),
          },
        })
        .execute();

      try {
        await this.accountingPosting.reverseSaleJournal(trx, saleId, String(reason || '').trim(), auth, {
          isPreparedWaste,
          ...(isAccountExcessSale && balanceSnapshot && cancelledReallocation && sale.customer_id
            ? {
                keepCustomerPayment: {
                  customerId: Number(sale.customer_id),
                  priorBalanceApplied: balanceSnapshot.appliedToPriorBalance,
                  storeCreditGranted: balanceSnapshot.newStoreCredit,
                  reallocatedToPriorBalance: cancelledReallocation.appliedToPriorBalance,
                  reallocatedToStoreCredit: cancelledReallocation.newStoreCredit,
                },
              }
            : {}),
        });
      } catch (error) {
        this.logger.error(
          `Failed to post reversal accounting journal for cancelled sale ${saleId}`,
          error instanceof Error ? error.stack : String(error),
        );
        throw error;
      }

      if (postCloseCancel && postCloseCancelShiftId) {
        await this.refreshClosedShiftForPostCloseChange(
          trx,
          postCloseCancelShiftId,
          saleId,
          'cancel',
          String(reason || '').trim(),
          auth,
        );
      }

      const cancelDocNo = String(sale.doc_no || `S-${saleId}`);
      const cancelTotal = Number(sale.total || 0);
      let cancelBranchName: string | null = null;
      if (this.ownerAlerts) {
        const branchRow = sale.branch_id
          ? await trx
              .selectFrom('branches')
              .select(['name'])
              .where('id', '=', Number(sale.branch_id))
              .where('tenant_id', '=', scope.tenantId)
              .executeTakeFirst()
              .catch(() => undefined)
          : undefined;
        cancelBranchName = branchRow?.name ? String(branchRow.name) : null;
        await this.ownerAlerts.enqueueSaleCancelled(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          saleId,
          docNo: cancelDocNo,
          total: cancelTotal,
          reason: String(reason || '').trim(),
          actorId: auth.userId,
          actorName: auth.username,
          branchName: cancelBranchName,
          postCloseCancel,
          originalShiftId: postCloseCancelShiftId,
          moneyDigits,
        });
      }
      cancelAlertMeta = { docNo: cancelDocNo, total: cancelTotal, branchName: cancelBranchName, moneyDigits };
      // Audit inside the transaction: a failure rolls the cancellation
      // back instead of erroring after it committed.
      await this.audit.logWithExecutor(
        trx,
        'إلغاء فاتورة بيع',
        `تم إلغاء الفاتورة S-${saleId} بواسطة ${auth.username}`,
        auth,
      );
    });

    if (this.ownerAlerts && cancelAlertMeta) {
      const m: { docNo: string; total: number; branchName: string | null; moneyDigits: number } = cancelAlertMeta;
      this.ownerAlerts.recordPostCommitVelocity({
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        userId: auth.userId,
        username: auth.username,
        kind: 'cancel',
        amount: m.total,
        docNo: m.docNo,
        branchName: m.branchName,
        moneyDigits: m.moneyDigits,
      });
    }

    return { ok: true, sales: (await this.query.listSales({}, auth)).sales };
  }
}
