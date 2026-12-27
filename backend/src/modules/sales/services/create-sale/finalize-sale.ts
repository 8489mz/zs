import { sql } from '../../../../database/kysely';
import { recordTreasuryTransaction } from '../../../../common/utils/treasury-transaction-writer';
import { roundMoney } from '../../../accounting/engines/money-minor-units.engine';
import { applyCustomerStoreCreditEntry } from '../../../../common/utils/partner-ledger-writer';
import { AppError } from '../../../../common/errors/app-error';
import { emitSaleOwnerAlertsInTrx } from '../../helpers/sales-owner-alert.helper';
import { assertCashDrawerSufficientForPayout } from '../../../../common/utils/cash-drawer-payout.util';
import type { CreateSaleContext, CreateSaleDeps } from './create-sale-types';

export class FinalizeSaleService {
  constructor(
    private readonly finance: CreateSaleDeps['finance'],
    private readonly accountingPosting: CreateSaleDeps['accountingPosting'],
    private readonly idempotency: CreateSaleDeps['idempotency'],
    private readonly transferKdsTicketStateInTrx: CreateSaleDeps['transferKdsTicketStateInTrx'],
    private readonly refreshClosedShiftsForBackdatedOfflineSale: CreateSaleDeps['refreshClosedShiftsForBackdatedOfflineSale'],
    private readonly ownerAlerts?: CreateSaleDeps['ownerAlerts'],
    private readonly cashDrawerService?: CreateSaleDeps['cashDrawerService'],
  ) {}

  /**
   * Phase 6 — store credit, loyalty redeem/earn, customer debt, treasury /
   * courier, postSale, the idempotency commit, the online-order release
   * and the backdated-offline shift refresh. Facade L1869-2114.
   */
  async finalizeSale(ctx: CreateSaleContext): Promise<void> {
    const {
      trx,
      scope,
      normalized,
      auth,
      customer,
      moneyDigits,
      pointsAfterRedeem,
      loyaltyDiscount,
      loyaltyEnabled,
      pointsPer100Egp,
      paidAmount,
      remainingDebt,
      collectibleTotal,
      isCodDelivery,
      payments,
      isDelivery,
      resolvedDeliveryFeeMode,
      collectionStatus,
      effectivePaymentType,
      deliveryRepId,
      docNo,
      id,
      vanTripId,
      onlineOrderToRelease,
      offlineCreatedAt,
      idemCtx,
    } = ctx;
    if (normalized.storeCreditUsed > 0 && customer) {
      // Canonical wallet owner: atomic spend with the sufficiency
      // guard in the same statement (postSale below debits GL 2150
      // in this transaction — wallet and GL land together).
      await applyCustomerStoreCreditEntry(trx, {
        tenantId: scope.tenantId,
        customerId: customer.id,
        amount: -normalized.storeCreditUsed,
        moneyDigits,
        requireSufficient: true,
        insufficientError: () => new AppError('Store credit exceeds available balance', 'STORE_CREDIT_EXCEEDED', 400),
      });
    }

    // INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: the retained excess
    // lands on the customer account in this same transaction —
    // prior debt reduced through the ledger (balance-forward, never
    // FIFO against old invoices), remainder granted to the store
    // wallet through its canonical writer. postSale below credits
    // 1130/2150 for the same amounts, so subledger, wallet and GL
    // move together or not at all.
    const snapshot = ctx.customerBalanceSnapshot;
    if (snapshot && customer && snapshot.appliedToPriorBalance > 0) {
      await this.finance.addCustomerPaymentLedgerEntry(
        trx,
        customer.id,
        -snapshot.appliedToPriorBalance,
        `خصم من الحساب القديم — زيادة مدفوعة مع فاتورة بيع S-${id}`,
        'sale',
        id,
        auth,
        normalized.branchId,
        normalized.locationId,
      );
    }
    if (snapshot && customer && snapshot.newStoreCredit > 0) {
      await applyCustomerStoreCreditEntry(trx, {
        tenantId: scope.tenantId,
        customerId: customer.id,
        amount: snapshot.newStoreCredit,
        moneyDigits,
      });
    }

    if (normalized.loyaltyPointsRedeemed > 0 && customer) {
      await trx
        .updateTable('customers')
        .set({ loyalty_points: pointsAfterRedeem, updated_at: sql`NOW()` })
        .where('id', '=', customer.id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .execute();

      await trx
        .insertInto('customer_loyalty_logs')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          customer_id: customer.id,
          points_change: -normalized.loyaltyPointsRedeemed,
          balance_after: pointsAfterRedeem,
          action_type: 'redeem',
          sale_id: id,
          notes: `استبدال ${normalized.loyaltyPointsRedeemed} نقطة بخصم ${loyaltyDiscount} ج.م في الفاتورة S-${id}`,
          created_at: sql`NOW()`,
        })
        .execute();
    }

    // Automatically award loyalty points based on paid amount
    if (customer && paidAmount > 0 && loyaltyEnabled && pointsPer100Egp > 0) {
      const pointsEarned = Math.floor((paidAmount / 100) * pointsPer100Egp);
      if (pointsEarned > 0) {
        const startingPoints =
          normalized.loyaltyPointsRedeemed > 0 ? pointsAfterRedeem : Number(customer?.loyalty_points || 0);
        const finalPoints = Number((startingPoints + pointsEarned).toFixed(2));

        await trx
          .updateTable('customers')
          .set({ loyalty_points: finalPoints, updated_at: sql`NOW()` })
          .where('id', '=', customer.id)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .execute();

        await trx
          .insertInto('customer_loyalty_logs')
          .values({
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            customer_id: customer.id,
            points_change: pointsEarned,
            balance_after: finalPoints,
            action_type: 'earn',
            sale_id: id,
            notes: `اكتساب ${pointsEarned} نقطة من مشتريات الفاتورة S-${id} (بمعدل ${pointsPer100Egp} نقطة لكل 100 ج.م)`,
            created_at: sql`NOW()`,
          })
          .execute();
      }
    }

    if (customer && remainingDebt > 0) {
      await this.finance.createCustomerLedgerEntry(
        trx,
        customer.id,
        remainingDebt,
        `فاتورة بيع S-${id}${paidAmount > 0 ? ' (متبقي آجل)' : ''}`,
        id,
        auth,
      );
    } else if (customer && remainingDebt === 0) {
      // INV-CUSTOMER-SUPPLIER-STATEMENTS: a fully-settled sale used to
      // write no customer-ledger row at all, so the invoice (and a
      // later return of it) vanished from the customer statement even
      // though the final balance was right. Post the charge and its
      // settlement as a pair netting to zero, so the document stays
      // visible while the balance stays exactly unchanged. The pair
      // must not go through createCustomerLedgerEntry: its limit gate
      // would block a settled sale for a customer near the limit.
      // 'sale_paid' (not 'sale_credit') keeps the van split-sale and
      // trip-counter readers, which take the latest 'sale_credit'
      // row as the unpaid portion, from mistaking this charge for
      // a debt.
      const settled = roundMoney(collectibleTotal - remainingDebt, moneyDigits);
      if (settled > 0) {
        await this.finance.addCustomerLedgerLeg(
          trx,
          customer.id,
          settled,
          'sale_paid',
          `فاتورة بيع S-${id}`,
          'sale',
          id,
          auth,
        );
        await this.finance.addCustomerPaymentLedgerEntry(
          trx,
          customer.id,
          -settled,
          `سداد فاتورة بيع S-${id}`,
          'sale',
          id,
          auth,
          normalized.branchId,
          normalized.locationId,
        );
      }
    }

    // Every cash leg received at creation enters treasury, a COD delivery
    // deposit included. INV-POS-VAN-TRIP-NO-DOUBLE-COUNT: cash on an open van
    // trip sits in rep custody and enters treasury once at trip settlement
    // (rep_cash_remittance), never at sale creation.
    if (!vanTripId) {
      for (const payment of payments) {
        if (payment.paymentChannel !== 'cash') continue;
        await this.finance.addTreasuryTransaction(
          trx,
          payment.amount,
          `فاتورة بيع S-${id} - نقدي`,
          id,
          auth,
          normalized.branchId,
          normalized.locationId,
        );
      }
    }

    if (!isCodDelivery) {
      // When a delivery order with a freelance courier is fully prepaid online (prepaid_online),
      // the courier takes their delivery fee in cash directly from the active cash drawer.
      // Auto-record a cash_out treasury transaction so the cashier's expected cash in drawer decreases accurately,
      // and post the matching GL journal (Dr 2115 Courier Payable / Cr 1110 Drawer Cash) after postSale.
      let prepaidCourierDrawerPayout: {
        amount: number;
        repLabel: string;
        branchId: number | null;
        locationId: number | null;
      } | null = null;
      if (isDelivery && resolvedDeliveryFeeMode === 'freelance_courier' && normalized.deliveryFee > 0) {
        // Only eligible when customer prepaid online in full (never for credit/COD)

        const isElectronicPaidInFull =
          payments.length > 0 &&
          payments.every((p) => p.paymentChannel === 'wallet' || p.paymentChannel === 'instapay') &&
          paidAmount + 0.0001 >= collectibleTotal;

        const isEligiblePrepaidOnlineDelivery =
          (collectionStatus === 'prepaid_online' || isElectronicPaidInFull) &&
          effectivePaymentType !== 'credit' &&
          collectionStatus !== 'cod' &&
          paidAmount + 0.0001 >= collectibleTotal;
        if (collectionStatus !== 'prepaid_by_rep' && isEligiblePrepaidOnlineDelivery) {
          const openShift = await trx
            .selectFrom('cashier_shifts')
            .select(['id', 'branch_id', 'location_id'])
            .where('opened_by', '=', auth.userId)
            .where('status', '=', 'open')
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .orderBy('id', 'desc')
            .forUpdate()
            .executeTakeFirst();

          if (openShift) {
            // Canonical drawer payout guard under the shift lock: the
            // courier fee leaves this drawer, so it may not drive the
            // live expected cash negative (Core Pack 4 Axis 2).
            if (this.cashDrawerService) {
              const expectedCash = await this.cashDrawerService.computeShiftExpectedCash(openShift.id, auth, trx);
              assertCashDrawerSufficientForPayout({
                amount: Math.abs(normalized.deliveryFee),
                expectedCash,
                digits: moneyDigits,
                blindBalance: auth.role === 'cashier',
              });
            }
            const repRow = deliveryRepId
              ? await trx
                  .selectFrom('delivery_representatives')
                  .select(['name'])
                  .where('id', '=', Number(deliveryRepId))
                  .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
                  .executeTakeFirst()
              : null;
            const repLabel = repRow?.name ? repRow.name : `مندوب #${deliveryRepId || ''}`;
            const payoutBranchId = normalized.branchId || openShift.branch_id;
            const payoutLocationId = normalized.locationId || openShift.location_id;

            await recordTreasuryTransaction(trx, {
              txnType: 'cash_out',
              amount: -Math.abs(normalized.deliveryFee),
              note: `صرف أجرة توصيل نقداً للمندوب ${repLabel} عن فاتورة #${docNo || id}`,
              referenceType: 'cashier_shift',
              referenceId: openShift.id,
              branchId: payoutBranchId,
              locationId: payoutLocationId,
              createdBy: auth.userId,
              tenantId: scope.tenantId,
              accountId: scope.accountId,
              paymentChannel: 'cash',
              moneyDigits,
            });

            prepaidCourierDrawerPayout = {
              amount: Math.abs(normalized.deliveryFee),
              repLabel,
              branchId: payoutBranchId ? Number(payoutBranchId) : null,
              locationId: payoutLocationId ? Number(payoutLocationId) : null,
            };

            // R8-A (M12): no stored expected_cash update here — the
            // live recompute (computeShiftCashDrawerMovements) already
            // nets this treasury leg for open shifts, and the close
            // path recomputes and overwrites; writing it here
            // subtracted the fee twice, and hr.service reads the
            // stored value as a fallback. The treasury leg above is
            // the record of the payout.
          }
        }
      }

      // A journal failure must roll back stock, tenders and the invoice together.
      await this.accountingPosting.postSale(trx, id, auth);
      if (prepaidCourierDrawerPayout && typeof this.accountingPosting.postPrepaidCourierDrawerPayout === 'function') {
        await this.accountingPosting.postPrepaidCourierDrawerPayout(
          trx,
          {
            saleId: id,
            docNo: String(docNo || id),
            amount: prepaidCourierDrawerPayout.amount,
            repLabel: prepaidCourierDrawerPayout.repLabel,
            branchId: prepaidCourierDrawerPayout.branchId,
            locationId: prepaidCourierDrawerPayout.locationId,
          },
          auth,
        );
      }
      await this.accountingPosting.clearPostingFailure(trx, scope, 'sale', id);
    } else {
      // A journal failure must roll back stock, tenders and the invoice together.
      await this.accountingPosting.postSale(trx, id, auth);
      await this.accountingPosting.clearPostingFailure(trx, scope, 'sale', id);
    }

    // Commit idempotency record atomically inside the business transaction
    if (idemCtx?.idempotencyKey && idemCtx?.operationType) {
      await this.idempotency.commitOperation(
        trx,
        {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          idempotencyKey: idemCtx.idempotencyKey,
          operationType: idemCtx.operationType,
        },
        { ok: true, saleId: id },
        String(id),
      );
    }

    if (onlineOrderToRelease) {
      const claimed = await trx
        .updateTable('online_orders')
        .set({
          sale_id: id,
          stock_reserved: false,
          status: normalized.orderType === 'delivery' ? 'shipped' : 'delivered',
          updated_at: new Date(),
        })
        .where('id', '=', onlineOrderToRelease.id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .where('sale_id', 'is', null)
        .where('status', 'in', ['pending', 'confirmed', 'processing'])
        .executeTakeFirst();
      if (!claimed || Number(claimed.numUpdatedRows || 0) !== 1) {
        throw new AppError('تم استخدام طلب المتجر في فاتورة أخرى', 'ORDER_ALREADY_INVOICED', 409);
      }

      if (onlineOrderToRelease.kitchen_draft_sale_id) {
        const draftSaleId = Number(onlineOrderToRelease.kitchen_draft_sale_id);
        if (draftSaleId && draftSaleId !== id) {
          // R4-E I17: move the kitchen ticket's progress BEFORE the draft
          // rows are deleted — the pointer is nulled below, so any later
          // transfer (retireKitchenDraft) would find nothing to move.
          // Trx-aware on purpose: the public transfer opens its own
          // transaction, which would nest inside this one.
          await this.transferKdsTicketStateInTrx(trx, scope.tenantId, draftSaleId, id);
          await trx
            .deleteFrom('sale_items')
            .where('sale_id', '=', draftSaleId)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .execute();
          await trx
            .deleteFrom('sales')
            .where('id', '=', draftSaleId)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .where('status', '=', 'draft')
            .execute();
          await trx
            .updateTable('online_orders')
            .set({ kitchen_draft_sale_id: null, updated_at: new Date() })
            .where('id', '=', onlineOrderToRelease.id)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .execute();
        }
      }
    }

    // INV-REST-SHIFT-CLOSE-CONTROL (I26): a sale posted into a
    // shift that closed while this transaction ran may need that
    // shift's stored figures corrected now, inside this
    // transaction, so the close record reflects the sale. Under
    // server-time dating (INV-OFFLINE-SYNC-SERVER-TIMESTAMP) the
    // timestamp matched here is the server sync instant, so a
    // closed shift can only contain it if it closed mid-sync —
    // a backdated offline sale no longer exists. A no-op when no
    // closed shift contains the timestamp.
    if (offlineCreatedAt) {
      await this.refreshClosedShiftsForBackdatedOfflineSale(
        trx,
        ctx.serverSyncAt,
        id,
        normalized.branchId,
        normalized.locationId,
        auth,
        scope.tenantId,
      );
    }

    ctx.ownerAlertVelocityMeta = await emitSaleOwnerAlertsInTrx(this.ownerAlerts, trx, {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      saleId: id,
      docNo: String(docNo || `S-${id}`),
      subtotal: ctx.subtotal,
      total: ctx.total,
      manualHeaderDiscount: Number(ctx.manualHeaderDiscount || 0),
      lineDiscountTotal: Number(ctx.lineDiscountTotal || 0),
      rawItems: normalized.items,
      preparedItems: ctx.preparedItems,
      allocationByItem: ctx.allocationByItem,
      manualPriceReductions: ctx.manualPriceReductions || [],
      auth,
      approvedByName: ctx.floorApproval?.authorizedByName || null,
      branchName: ctx.branch?.name ? String(ctx.branch.name) : null,
      moneyDigits,
    });
  }
}
