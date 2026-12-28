import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { applyCustomerSubledgerEntry, recordCustomerLedgerEntry } from '../../../../common/utils/partner-ledger-writer';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { AUDIT_EVENT_CODES, AuditService } from '../../../../core/audit/audit.service';
import {
  AccountingPostingService,
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
  type MoneyDigits,
} from '../../../accounting/accounting-door';
import { moveVanStock, sortItemsByProductId } from '../van-common.util';
import { restoreReturnedInventoryBatches, restoreReturnedPharmacyBatchesVan } from '../van-inventory-batches.helper';
import {
  aggregateFieldReturnLines,
  computeEffectiveSaleLineNetUnit,
  fetchLateDiscountTotals,
  isDamagedReturnReason,
  requireDamagedLocationId,
  tripAvailableCash,
} from './refund-legs-cluster.slice';
import {
  computeFieldReturnExactTotal,
  fetchPriorReturnedGoods,
  isReturnPriceAboveNet,
} from './field-return-exact-value.helper';
import { exactBaseQty, roundBaseQty } from '../../../../common/utils/unit-base-qty.util';

export type ApproveFieldReturnBoundDeps = {
  resolveSaleRefundLegs(
    q: any,
    tenantId: string,
    sale: {
      id: number;
      payment_type?: string | null;
      total?: unknown;
      paid_amount?: unknown;
      store_credit_used?: unknown;
      customer_id?: number | null;
    },
    moneyDigits: MoneyDigits,
    opts: {
      excludeReturnId?: number | null;
      priorReturns?: Array<{ id?: unknown; refund_method?: string | null; total_amount?: unknown }> | null;
    },
  ): Promise<{ paymentMethod: string; cashRemaining: number; creditRemaining: number; totalRemaining: number }>;
  assertRefundMethodCoveredByLegs(
    legs: { paymentMethod: string; cashRemaining: number; creditRemaining: number; totalRemaining?: number },
    refundMethod: 'credit' | 'cash' | 'account',
    totalAmount: number,
    moneyDigits: MoneyDigits,
  ): void;
};

export class ApproveFieldReturnSlice {
  private readonly bound: ApproveFieldReturnBoundDeps;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly accountingPosting: AccountingPostingService,
    bound: ApproveFieldReturnBoundDeps,
    private readonly audit?: AuditService,
  ) {
    this.bound = bound;
  }

  private async resolveSaleRefundLegs(
    q: any,
    tenantId: string,
    sale: {
      id: number;
      payment_type?: string | null;
      total?: unknown;
      paid_amount?: unknown;
      store_credit_used?: unknown;
      customer_id?: number | null;
    },
    moneyDigits: MoneyDigits,
    opts: {
      excludeReturnId?: number | null;
      priorReturns?: Array<{ id?: unknown; refund_method?: string | null; total_amount?: unknown }> | null;
    } = {},
  ): Promise<{ paymentMethod: string; cashRemaining: number; creditRemaining: number; totalRemaining: number }> {
    return this.bound.resolveSaleRefundLegs(q, tenantId, sale, moneyDigits, opts);
  }

  private assertRefundMethodCoveredByLegs(
    legs: { paymentMethod: string; cashRemaining: number; creditRemaining: number; totalRemaining?: number },
    refundMethod: 'credit' | 'cash' | 'account',
    totalAmount: number,
    moneyDigits: MoneyDigits,
  ): void {
    return this.bound.assertRefundMethodCoveredByLegs(legs, refundMethod, totalAmount, moneyDigits);
  }

  /**
   * Approves a pending field return, crediting the customer and moving stock.
   */
  async approveFieldReturn(tenantId: string, accountId: string, returnId: number, approvedByUserId: number) {
    return this.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      const ret = await trxAny
        .selectFrom('van_field_returns')
        .selectAll()
        .where('id', '=', returnId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!ret) throw new AppError('طلب المرتجع غير موجود', 'RETURN_NOT_FOUND', 404);
      if (ret.status !== 'pending_approval') {
        throw new AppError(`طلب المرتجع تمت معالجته بالفعل بحالة (${ret.status})`, 'RETURN_ALREADY_PROCESSED', 409);
      }

      // Lock the trip row first: approval-time provenance re-validation
      // below reads the rep's sales and other returns, and this lock
      // serializes concurrent approvals for the same trip (and against
      // settleTrip, which takes the same lock) so two approvals cannot
      // both pay out against the same remaining quantity.
      const lockedTrip = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id', 'status'])
        .where('id', '=', ret.trip_id)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      // INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL (user order
      // 2026-12-03): a field return is a post-trip adjustment the
      // supervisor reviews after settlement, so approval accepts a
      // trip that is 'open' OR 'settled'. Settlement never checks
      // for pending returns, so requiring an open trip stranded
      // them with no reopen path (live emad trial 2026-12-03:
      // return VRET-261203-0001 on settled trip #9). A missing trip
      // still fails, and a cash refund on a settled trip fails
      // closed below (the cash was delivered to the safe at
      // settlement, so the trip's cash_collected is stale).
      if (!lockedTrip || (lockedTrip.status !== 'open' && lockedTrip.status !== 'settled')) {
        throw new AppError('رحلة التوزيع المحددة مغلقة أو غير صالحة', 'INVALID_TRIP', 400);
      }

      // Book digits resolved once on THIS transaction handle (D4), AFTER
      // the trip lock above: the custody-guard spec pins the settings
      // read after the lock, and the cash check + net-unit caps below
      // both use these digits.
      const moneyDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));

      const trip = await trxAny
        .selectFrom('van_sales_trips as vt')
        .leftJoin('stock_locations as van', (join: any) =>
          join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
        )
        .select([
          'vt.id',
          'vt.van_location_id',
          'vt.source_warehouse_id',
          'vt.cash_collected',
          'van.branch_id as vanBranchId',
        ])
        .where('vt.id', '=', ret.trip_id)
        .where('vt.tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!trip) throw new AppError('رحلة التوزيع المربوطة بالمرتجع غير صالحة', 'INVALID_TRIP', 400);

      const items = typeof ret.items_json === 'string' ? JSON.parse(ret.items_json) : ret.items_json || [];
      let totalAmount = Number(ret.total_amount || 0);
      // P0-06: manufacturing_defect is quarantined exactly like
      // damaged/expired — it was previously excluded here and fell
      // back into sellable van stock.
      const isDamaged = isDamagedReturnReason(ret.return_reason);
      const branchId = trip.vanBranchId ? Number(trip.vanBranchId) : null;
      const refundMethod: 'credit' | 'cash' | 'account' =
        ret.refund_method === 'cash' ? 'cash' : ret.refund_method === 'account' ? 'account' : 'credit';
      let accountDebtPart = 0;
      let accountStoreCreditPart = 0;

      if (refundMethod === 'cash') {
        // INV-VAN-FIELD-RETURN-POST-SETTLEMENT-APPROVAL: a cash
        // refund on a SETTLED trip fails closed, before the custody
        // guard below — the cash was delivered to the safe at
        // settlement, so the trip's cash_collected is stale history
        // and deducting from it would silently overstate the safe.
        // A settled cash refund is a safe-side adjustment, never a
        // trip-custody deduction; it stays rejected until the
        // supervisor handles it outside this approval.
        if (lockedTrip.status === 'settled') {
          throw new AppError(
            'لا يمكن اعتماد مرتجع نقدي بعد تسوية الرحلة — النقدية المحصلة سُلّمت للخزنة عند التسوية ولم تعد بعهدة المندوب',
            'RETURN_CASH_REFUND_AFTER_SETTLEMENT',
            400,
          );
        }
        // Custody guard (van F5): this check runs inside the transaction
        // on the trip row freshly re-read AFTER the FOR UPDATE lock
        // above, so a concurrent approval waits for the lock and then
        // sees the first approval's committed deduction — two cash
        // refunds can never both pay out against the same balance
        // (the deduction below is a relative SQL update, exact under
        // the lock). The tolerance is one minor unit of the tenant's
        // book currency, never a hardcoded 0.01 — 0.01 is ten minor
        // units on a 3-decimal tenant and let a refund overdraw the
        // rep's custody by up to that much, even sequentially.
        const tolerance = 1 / 10 ** moneyDigits;
        // P1-01/P1-37: available custody = cash_collected (already
        // net of approved refunds) minus recorded trip expenses —
        // never gross collected, and cash_refunds is not subtracted
        // a second time.
        const custody = await tripAvailableCash(
          trxAny,
          tenantId,
          Number(ret.trip_id),
          trip.cash_collected,
          moneyDigits,
        );
        const repCash = custody.available;
        if (totalAmount > repCash + tolerance) {
          throw new AppError(
            `الصافي المتاح بعهدة المندوب بالرحلة بعد خصم مصروفات الرحلة (${repCash} ج.م) لا يكفي لاعتماد مرتجع نقدي بقيمة (${totalAmount} ج.م)`,
            'INSUFFICIENT_REP_CASH_FOR_REFUND',
            400,
          );
        }
      }

      // APPROVAL-TIME PROVENANCE RE-VALIDATION (van F3): submit-time
      // checks run outside any transaction, so the basis they verified
      // can evaporate before approval — the sale edited down or
      // cancelled, or another return approved first. (A settled trip
      // no longer evaporates the basis: approval accepts settled
      // trips, so settlement is not a failure cause here.)
      // Approval trusts nothing from submission: it re-reads the
      // current sales/returns state inside this transaction (under
      // the trip lock above) and fails closed, leaving the request
      // pending_approval for a human to reject or re-examine. No
      // fraud-radar event is recorded here: a changed basis is often
      // a legitimate edit, not an attempted fraud.
      const returnItems = (items || []).map((i: any) => ({ ...i, productId: Number(i.productId) }));
      // INV-VAN-FIELD-RETURN-CARTON-QTY: the matched sale lines are
      // needed again at stock posting (each line's own multiplier);
      // hoisted out of the provenance block so the restock loop can
      // read them without a second query.
      let linkedSaleLines: any[] = [];
      if (ret.sale_id) {
        const sale = await trxAny
          .selectFrom('sales as s')
          .leftJoin('van_sales_trips as vt', (join: any) =>
            join.onRef('vt.id', '=', 's.van_trip_id').onRef('vt.tenant_id', '=', 's.tenant_id'),
          )
          .select([
            's.id',
            's.status',
            's.customer_id',
            's.payment_type',
            's.total',
            's.paid_amount',
            's.store_credit_used',
            sql<number | null>`cast(to_jsonb(s)->>'delivery_fee' as numeric)`.as('delivery_fee'),
            sql<number | null>`cast(to_jsonb(s)->>'service_charge' as numeric)`.as('service_charge'),
            sql<number | null>`cast(to_jsonb(s)->>'tip_amount' as numeric)`.as('tip_amount'),
            sql<number | null>`coalesce(s.delivery_rep_id, vt.rep_id)`.as('resolved_rep_id'),
            sql<string | null>`to_jsonb(s)->>'transfer_review_status'`.as('transfer_review_status'),
          ])
          .where('s.id', '=', ret.sale_id)
          .where('s.tenant_id', '=', tenantId)
          .executeTakeFirst();
        if (!sale) throw new AppError('الفاتورة الأصلية غير موجودة', 'SALE_NOT_FOUND', 404);
        if (sale.status !== 'posted') {
          throw new AppError(
            'الفاتورة الأصلية غير مرحّلة أو تم إلغاؤها بعد تقديم المرتجع',
            'RETURN_SALE_NOT_POSTED',
            400,
          );
        }
        if (Number(sale.customer_id) !== Number(ret.customer_id)) {
          throw new AppError('الفاتورة المحددة لا تخص هذا العميل', 'SALE_CUSTOMER_MISMATCH', 400);
        }
        if (sale.resolved_rep_id != null && Number(sale.resolved_rep_id) !== Number(ret.rep_id)) {
          throw new AppError(
            'لا يمكن عمل مرتجع على فاتورة تخص مندوباً آخر — عهد وحسابات كل مندوب معزولة تماماً',
            'SALE_REP_MISMATCH',
            403,
          );
        }
        linkedSaleLines = await trxAny
          .selectFrom('sale_items')
          .selectAll()
          .where('sale_id', '=', ret.sale_id)
          .where('tenant_id', '=', tenantId)
          .execute();
        const priorReturns = await trxAny
          .selectFrom('van_field_returns')
          .select(['id', 'items_json', 'refund_method', 'total_amount'])
          .where('sale_id', '=', ret.sale_id)
          .where('tenant_id', '=', tenantId)
          .where(sql<boolean>`status in ('approved', 'pending_approval')`)
          .execute();
        const alreadyReturnedBySaleItem = new Map<number, number>();
        for (const prior of priorReturns) {
          // Exclude this return itself: it is pending_approval and
          // would otherwise count its own quantity against itself.
          if (Number(prior.id) === Number(returnId)) continue;
          const parsed = typeof prior.items_json === 'string' ? JSON.parse(prior.items_json) : prior.items_json || [];
          for (const it of parsed) {
            if (it.saleItemId) {
              const sid = Number(it.saleItemId);
              alreadyReturnedBySaleItem.set(sid, (alreadyReturnedBySaleItem.get(sid) || 0) + Number(it.qty || 0));
            } else if (it.productId) {
              // P0-04: attribute a product-only legacy item to its
              // line when the product is unique on this sale.
              const candidates = linkedSaleLines.filter((sl: any) => Number(sl.product_id) === Number(it.productId));
              if (candidates.length === 1) {
                const sid = Number(candidates[0].id);
                alreadyReturnedBySaleItem.set(sid, (alreadyReturnedBySaleItem.get(sid) || 0) + Number(it.qty || 0));
              }
            }
          }
        }
        // Also subtract quantities already returned via standard /returns documents.
        try {
          const tableReg = await sql<{ ri: string | null; rd: string | null }>`
            select to_regclass('public.return_items')::text as ri, to_regclass('public.return_documents')::text as rd
          `.execute(trxAny);
          if (tableReg.rows?.[0]?.ri && tableReg.rows?.[0]?.rd) {
            const stdReturned = await trxAny
              .selectFrom('return_items as ri')
              .innerJoin('return_documents as rd', (join: any) =>
                join.onRef('rd.id', '=', 'ri.return_document_id').onRef('rd.tenant_id', '=', 'ri.tenant_id'),
              )
              .select(['ri.sale_item_id', sql<number>`coalesce(sum(cast(ri.qty as numeric)), 0)`.as('qty')])
              .where('rd.return_type', '=', 'sale')
              .where('rd.invoice_id', '=', ret.sale_id)
              .where('rd.tenant_id', '=', tenantId)
              .where('ri.tenant_id', '=', tenantId)
              .where('ri.sale_item_id', 'is not', null)
              .groupBy('ri.sale_item_id')
              .execute();
            for (const row of stdReturned || []) {
              const sid = Number(row.sale_item_id || 0);
              if (sid > 0) {
                alreadyReturnedBySaleItem.set(sid, (alreadyReturnedBySaleItem.get(sid) || 0) + Number(row.qty || 0));
              }
            }
          }
        } catch {
          // Minimal schema without return_documents/return_items
        }
        // P0-04/P0-05 at approval too: aggregate duplicate lines
        // and require productId == the sale line's product before
        // any quantity is trusted — a request recorded before these
        // guards (or tampered after submit) cannot approve past
        // the sold quantity or restock a different product.
        const aggregated = aggregateFieldReturnLines(returnItems, linkedSaleLines);
        const lateDiscount = await fetchLateDiscountTotals(trxAny, tenantId, Number(ret.sale_id));
        const saleForNetUnit = { ...sale, lateDiscountAmount: lateDiscount.amount };
        for (const item of returnItems) {
          const line = aggregated.lineByItem.get(item);
          const netUnit = computeEffectiveSaleLineNetUnit(line, saleForNetUnit, linkedSaleLines, moneyDigits);
          if (isReturnPriceAboveNet(Number(item.unitPrice), netUnit, moneyDigits)) {
            throw new AppError(
              `سعر المرتجع (${item.unitPrice}) يتجاوز السعر الصافي بعد الخصم بالفاتورة الأصلية (${netUnit})`,
              'RETURN_PRICE_EXCEEDS_NET',
              400,
            );
          }
        }
        for (const [saleItemId, requestedQty] of aggregated.qtyBySaleItemId) {
          const line = linkedSaleLines.find((sl: any) => Number(sl.id) === saleItemId);
          const soldQty = Number(line.qty || 0);
          const alreadyReturned = alreadyReturnedBySaleItem.get(saleItemId) || 0;
          const remainingReturnableQty = Number((soldQty - alreadyReturned).toFixed(3));
          if (requestedQty > remainingReturnableQty + 0.001) {
            throw new AppError(
              `الكمية المطلوب ردها (${requestedQty}) تتجاوز المتبقي القابل للرد من الفاتورة الأصلية (${Math.max(0, remainingReturnableQty)}) — بيع ${soldQty}، مرتجع سابقاً ${alreadyReturned}`,
              'RETURN_QTY_EXCEEDS_SOLD',
              400,
            );
          }
        }
        // INV-VAN-RETURN-ROUNDING-EXACT-REMAINDER: approval
        // re-derives the exact line values the same way submit
        // records them, so a pending row recorded by an older
        // screen at rounded-unit x qty (100.03 on a 100 invoice)
        // approves at the exact 100 instead of dying against the
        // leg cap. Only rounding differences move: the price cap
        // above already refused any price above net beyond
        // rounding, a materially lower agreed amount is respected,
        // and an unadjusted total keeps the recorded amount.
        {
          const priorGoods = await fetchPriorReturnedGoods(trxAny, tenantId, Number(ret.sale_id), returnId);
          const exact = computeFieldReturnExactTotal({
            items: returnItems,
            lineByItem: aggregated.lineByItem,
            qtyBySaleItemId: aggregated.qtyBySaleItemId,
            saleLines: linkedSaleLines,
            saleForNetUnit,
            priorQtyBySaleItem: alreadyReturnedBySaleItem,
            priorGoodsAmount: priorGoods.amount,
            priorGoodsDocs: priorGoods.docs,
            lateAmount: lateDiscount.amount,
            moneyDigits,
          });
          if (exact.adjusted && exact.total !== totalAmount) {
            totalAmount = exact.total;
            await trxAny
              .updateTable('van_field_returns')
              .set({ total_amount: totalAmount, updated_at: sql`NOW()` })
              .where('id', '=', returnId)
              .where('tenant_id', '=', tenantId)
              .execute();
          }
        }
        // INV-VAN-RETURN-METHOD-MATCH: the refund method must match
        // the original sale's payment legs (the provenance re-check
        // above re-reads the sale inside this transaction, so the
        // legs are current — a sale edited between submit and
        // approval cannot smuggle a wrong-leg refund through).
        // priorReturns is reused here so the leg consumption and the
        // quantity re-check above read the same snapshot.
        const legs = await this.resolveSaleRefundLegs(trxAny, tenantId, sale, moneyDigits, {
          excludeReturnId: returnId,
          priorReturns,
        });
        this.assertRefundMethodCoveredByLegs(legs, refundMethod, totalAmount, moneyDigits);
        // INV-VAN-RETURN-ACCOUNT-UNREVIEWED-TRANSFER: an account
        // return on an InstaPay/card sale grants debt relief /
        // store credit — real money — while the transfer that paid
        // for the goods is still pending_review (not yet matched
        // to the bank statement). Approving before confirmation
        // lets a never-arrived transfer become spendable credit
        // with the goods back in the van. The return stays
        // pending_approval; confirm the transfer in transfer
        // review first, then approve. Submit is not blocked: the
        // goods are physically back and must be recorded.
        if (refundMethod === 'account' && String(sale.transfer_review_status || '') === 'pending_review') {
          throw new AppError(
            'تحويل الفاتورة دي (إنستاباي/بطاقة) لسه ما اتراجعش واتأكد وصوله في البنك — أكّد التحويل من مراجعة التحويلات الأول، وبعدين اعتمد المرتجع عشان الرصيد ما يتسجلش على فلوس ما وصلتش',
            'RETURN_TRANSFER_NOT_REVIEWED',
            409,
          );
        }
      } else {
        // INV-VAN-RETURN-UNLINKED-UI-REMOVED: a field return without
        // its original sale is refused at approval, with the same
        // code submit uses — the legacy aggregate-history branch
        // that re-validated unlinked rows against the rep total
        // sold qty and highest net unit is deleted. A historical
        // unlinked row stays pending_approval for a supervisor to
        // reject; it can never pay out stock, credit, or a journal.
        throw new AppError(
          'المرتجع الميداني يتطلب ربطه بالفاتورة الأصلية — المرتجع بدون فاتورة غير مسموح اعتماده',
          'RETURN_REQUIRES_SALE_ID',
          400,
        );
      }

      // INV-VAN-RETURN-METHOD-MATCH: a credit refund must never
      // drive the customer's balance below zero. The leg check above
      // bounds a linked refund by the sale's credit leg, but a
      // collection since the sale may already have lowered the
      // balance below that leg. The customer row is locked FOR UPDATE here,
      // before any stock work, so two concurrent approvals cannot
      // both pass the floor against the same balance. Fail closed,
      // never silently clamp: the request stays pending_approval for
      // a human to settle the remainder.
      if (refundMethod === 'account') {
        // INV-VAN-RETURN-ACCOUNT-CREDIT: debt first, remainder to
        // store credit — balance never goes below zero.
        const custRow = await trxAny
          .selectFrom('customers')
          .select(['balance', 'store_credit_balance'])
          .where('id', '=', ret.customer_id)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        const balanceBefore = Math.max(0, Number(custRow?.balance || 0));
        accountDebtPart = roundMoney(Math.min(totalAmount, balanceBefore), moneyDigits);
        accountStoreCreditPart = roundMoney(totalAmount - accountDebtPart, moneyDigits);
      }
      if (refundMethod === 'credit') {
        const tolerance = 1 / 10 ** moneyDigits;
        const custRow = await trxAny
          .selectFrom('customers')
          .select(['balance'])
          .where('id', '=', ret.customer_id)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        const balanceBefore = Number(custRow?.balance || 0);
        if (totalAmount > balanceBefore + tolerance) {
          throw new AppError(
            `رصيد العميل الحالي (${roundMoney(balanceBefore, moneyDigits)}) أقل من قيمة المرتجع كائتمان (${roundMoney(totalAmount, moneyDigits)}) — لا يمكن أن يصبح رصيد العميل سالباً نتيجة مرتجع`,
            'REFUND_EXCEEDS_CUSTOMER_BALANCE',
            400,
          );
        }
      }

      let targetLocationId = Number(trip.van_location_id);
      if (isDamaged) {
        // P0-06 fail-closed: branch damaged location first, then
        // any active central damaged location, else refuse — the
        // old code silently fell back to the sellable van location
        // when no damaged location existed.
        targetLocationId = await requireDamagedLocationId(trxAny, tenantId, branchId, Number(trip.van_location_id));
      }

      const itemsWithCost: {
        productId: number;
        qty: number;
        costPrice: number;
        saleItemId: number | null;
        unitMultiplier?: number;
      }[] = [];
      // INV-VAN-GENERIC-FEFO: approved-only prior returns per sale line
      // (sale units), for the batch restore's skip below — pending
      // returns have not restored any batch yet, so they must not be
      // skipped (skipping them would under-restore the batch).
      const approvedReturnedBySaleItem = new Map<number, number>();
      if (ret.sale_id) {
        const approvedPriors = await trxAny
          .selectFrom('van_field_returns')
          .select(['id', 'items_json'])
          .where('sale_id', '=', ret.sale_id)
          .where('tenant_id', '=', tenantId)
          .where('status', '=', 'approved')
          .execute();
        for (const prior of approvedPriors) {
          if (Number(prior.id) === Number(returnId)) continue;
          const parsed = typeof prior.items_json === 'string' ? JSON.parse(prior.items_json) : prior.items_json || [];
          for (const it of parsed) {
            if (it.saleItemId) {
              const sid = Number(it.saleItemId);
              approvedReturnedBySaleItem.set(sid, (approvedReturnedBySaleItem.get(sid) || 0) + Number(it.qty || 0));
            }
          }
        }
      }
      const sortedReturnItems: any[] = sortItemsByProductId(
        (items || []).map((i: any) => ({ ...i, productId: Number(i.productId) })),
      );
      // Mirror postVanFieldReturn.vanFieldReturnCogsAmount eligibility:
      // a return whose EVERY item resolves unambiguously to a single
      // sale line with a finite non-negative frozen cost_price.
      // P1-04/P1-05: damaged/expired/manufacturing-defect returns are
      // eligible on the SAME frozen basis — the unit is quarantined
      // in the damaged location at its frozen sale-line cost
      // (Dr 1140 / Cr 5100), so GL 1140 equals the stock ledger and
      // the write-off to 5300 happens later at disposal. Only an
      // ambiguous/unresolvable line falls back to current cost.
      const resolvedLineByItem = new Map<any, any>();
      let allItemsEligibleForFrozenCost = linkedSaleLines.length > 0;
      for (const item of sortedReturnItems) {
        const qty = Number(item.qty || 0);
        if (!(qty > 0)) continue;
        const pid = Number(item.productId);
        let matched: any | undefined;
        if (item.saleItemId != null) {
          matched = linkedSaleLines.find(
            (sl: any) => Number(sl.id) === Number(item.saleItemId) && Number(sl.product_id) === pid,
          );
        } else {
          const candidates = linkedSaleLines.filter((sl: any) => Number(sl.product_id) === pid);
          if (candidates.length === 1) matched = candidates[0];
        }
        if (
          !matched ||
          matched.cost_price == null ||
          !Number.isFinite(Number(matched.cost_price)) ||
          Number(matched.cost_price) < 0
        ) {
          allItemsEligibleForFrozenCost = false;
        } else {
          resolvedLineByItem.set(item, matched);
        }
      }
      // Provisional movements already added this return's goods to
      // stock at submit. Their per-product totals let the WAC
      // re-blend below use the CURRENT global quantity at approval
      // (stock may have been sold/replenished since submit) while
      // still blending item-by-item like sequential stock moves.
      // Loaded lazily inside the item loop, after the first product
      // lock — provenance/custody re-validation above must stay the
      // first thing approval touches.
      let provisionalTotalByProduct: Map<number, number> | null = null;
      const provisionalProcessedByProduct = new Map<number, number>();
      const negativeStockVariances: Array<{
        productId: number;
        cogsVariance: number;
        branchId?: number | null;
        locationId?: number | null;
      }> = [];
      for (const item of sortedReturnItems) {
        const qty = Number(item.qty || 0);
        if (qty <= 0) continue;
        // P0-05: restock/COGS use the sale line's own product —
        // validation above already required item.productId to equal
        // it, and this keeps the line authoritative regardless.
        const pidLine =
          item.saleItemId != null
            ? linkedSaleLines.find((sl: any) => Number(sl.id) === Number(item.saleItemId))
            : linkedSaleLines.find((sl: any) => Number(sl.product_id) === Number(item.productId));
        const pid = pidLine ? Number(pidLine.product_id) : Number(item.productId);

        // INV-VAN-FIELD-RETURN-CARTON-QTY: qty is in SALE units
        // (cartons); van stock is in PIECES. Convert with the matched
        // DB sale line's own multiplier — never the client value.
        // Movement unit_cost records actual per-piece COST (frozen sale
        // cost when eligible, else current product WAC), never selling price.
        const linkedLine =
          item.saleItemId != null
            ? linkedSaleLines.find((sl: any) => Number(sl.id) === Number(item.saleItemId))
            : linkedSaleLines.find((sl: any) => Number(sl.product_id) === Number(pid));
        const rawMultiplier = linkedLine ? Number(linkedLine.unit_multiplier ?? 1) : 1;
        const unitMultiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 1;
        const pieceQty = exactBaseQty(qty, unitMultiplier);

        // CANONICAL LOCK ORDER: Lock products first!
        const prod = await trxAny
          .selectFrom('products')
          .select(['cost_price', 'stock_qty'])
          .where('id', '=', pid)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        const currentProductCost = Number(prod?.cost_price || 0);

        const eligibleFrozenLine = allItemsEligibleForFrozenCost ? resolvedLineByItem.get(item) : undefined;
        const frozenBaseUnitCost = eligibleFrozenLine
          ? Number((Number(eligibleFrozenLine.cost_price) / unitMultiplier).toFixed(6))
          : currentProductCost;

        if (!provisionalTotalByProduct) {
          const provisionalRows: Array<{ product_id: unknown; qty: unknown }> = await trxAny
            .selectFrom('stock_movements')
            .select(['product_id', 'qty'])
            .where('tenant_id', '=', tenantId)
            .where('reference_type', '=', 'van_field_return')
            .where('reference_id', '=', returnId)
            .where('movement_type', '=', 'van_sale_return_provisional')
            .execute();
          provisionalTotalByProduct = new Map<number, number>();
          for (const row of provisionalRows) {
            const key = Number(row.product_id);
            provisionalTotalByProduct.set(key, (provisionalTotalByProduct.get(key) || 0) + Number(row.qty || 0));
          }
        }
        const provisionalTotal = provisionalTotalByProduct.get(pid) || 0;
        const hasProvisional = provisionalTotal > 0;
        const firstItemForProduct = !provisionalProcessedByProduct.has(pid);
        if (hasProvisional) {
          provisionalProcessedByProduct.set(pid, (provisionalProcessedByProduct.get(pid) || 0) + pieceQty);
        }
        // INV-VAN-RETURN-SERVER-MULTIPLIER (approve qty check): the
        // provisional qty recorded at submit must equal the approved
        // qty converted with the DB sale line's multiplier. A return
        // recorded before that rule (client multiplier 1 on a
        // 12-piece carton) left 1 piece in stock for a 12-piece
        // approval — approval tops up / reverses the difference
        // once per product instead of silently approving against
        // the wrong stock. An excess already resold fails closed.
        let provisionalCorrection: { globalAfter: number } | null = null;
        if (hasProvisional && firstItemForProduct && !isDamaged) {
          let expectedPieces = 0;
          for (const other of sortedReturnItems) {
            const otherQty = Number(other.qty || 0);
            if (!(otherQty > 0)) continue;
            const otherLine =
              other.saleItemId != null
                ? linkedSaleLines.find((sl: any) => Number(sl.id) === Number(other.saleItemId))
                : linkedSaleLines.find((sl: any) => Number(sl.product_id) === Number(other.productId));
            if (!otherLine || Number(otherLine.product_id) !== pid) continue;
            const otherRawMult = Number(otherLine.unit_multiplier ?? 1);
            const otherMult = Number.isFinite(otherRawMult) && otherRawMult > 0 ? otherRawMult : 1;
            expectedPieces += exactBaseQty(otherQty, otherMult);
          }
          const delta = Number((expectedPieces - provisionalTotal).toFixed(3));
          if (Math.abs(delta) > 0.0005) {
            try {
              provisionalCorrection = await moveVanStock(trx, {
                productId: pid,
                delta,
                locationId: targetLocationId,
                tenantId,
                accountId,
                userId: approvedByUserId,
                movementType: 'van_sale_return_provisional_correction',
                note: `تصحيح كمية مرتجع مؤقت عند الاعتماد (${ret.doc_no}) — المتوقع ${expectedPieces} قطعة بمعامل سطر الفاتورة، المسجل مؤقتاً ${provisionalTotal}`,
                referenceType: 'van_field_return',
                referenceId: returnId,
                skipGlobalUpdate: false,
                unitCost: frozenBaseUnitCost,
              });
            } catch {
              throw new AppError(
                `كمية المرتجع المؤقتة المسجلة (${provisionalTotal} قطعة) لا تطابق كمية الاعتماد بمعامل سطر الفاتورة (${expectedPieces} قطعة) والفرق مش متاح في العربية — راجع مخزون العربية قبل الاعتماد`,
                'RETURN_PROVISIONAL_QTY_MISMATCH',
                409,
              );
            }
          }
        }
        // Approval-time global qty: current products.stock_qty (read
        // under the product lock above), minus this return's
        // provisional qty not yet blended — never the submit-time
        // movement after_qty, which is stale if stock moved since.
        const provisionalGlobalAfter = hasProvisional
          ? Number(
              (
                Number(prod?.stock_qty || 0) -
                (provisionalTotal - (provisionalProcessedByProduct.get(pid) || 0))
              ).toFixed(3),
            )
          : 0;
        const moveResult = hasProvisional
          ? {
              scopeBefore: 0,
              scopeAfter: 0,
              globalBefore: 0,
              globalAfter: provisionalCorrection ? provisionalCorrection.globalAfter : provisionalGlobalAfter,
            }
          : await moveVanStock(trx, {
              productId: pid,
              delta: pieceQty,
              locationId: targetLocationId,
              tenantId,
              accountId,
              userId: approvedByUserId,
              movementType: 'van_sale_return',
              note: `مرتجع عميل معتمد (${ret.doc_no}) - سبب: ${ret.return_reason}`,
              referenceType: 'van_field_return',
              referenceId: returnId,
              skipGlobalUpdate: false,
              unitCost: frozenBaseUnitCost,
            });

        // Re-blend WAC ONLY when GL 1140 will be debited at the frozen sale
        // cost (allItemsEligibleForFrozenCost — damaged quarantine
        // included, P1-04/P1-05) with non-zero
        // frozen cost (postVanFieldReturn skips zero frozen cost on 1140).
        if (
          allItemsEligibleForFrozenCost &&
          eligibleFrozenLine &&
          Number(eligibleFrozenLine.cost_price) > 0 &&
          typeof this.accountingPosting?.revalueStockReceipt === 'function'
        ) {
          const valuation = await this.accountingPosting.revalueStockReceipt(
            trx,
            tenantId,
            pid,
            moveResult.globalAfter,
            pieceQty,
            roundMoney(pieceQty * frozenBaseUnitCost, moneyDigits),
          );
          if (valuation && valuation.cogsVariance !== 0) {
            negativeStockVariances.push({
              productId: pid,
              cogsVariance: valuation.cogsVariance,
              branchId,
              locationId: targetLocationId,
            });
          }
        }

        // INV-VAN-GENERIC-FEFO: restore the generic batches the original
        // sale consumed, newest allocation first. Approval requires a
        // linked sale, so every approved return has a sale line to
        // attribute the original batch to.
        // Damaged returns skip the restore — the goods leave the
        // saleable ledger instead of returning to it.
        if (linkedLine && !isDamaged && ret.sale_id && !hasProvisional) {
          const priorApproved = approvedReturnedBySaleItem.get(Number(linkedLine.id)) || 0;
          await restoreReturnedPharmacyBatchesVan(
            trx,
            Number(ret.sale_id),
            Number(linkedLine.id),
            pid,
            roundBaseQty(priorApproved, unitMultiplier),
            pieceQty,
            { tenantId, accountId },
          );
          await restoreReturnedInventoryBatches(
            trx,
            Number(ret.sale_id),
            Number(linkedLine.id),
            pid,
            roundBaseQty(priorApproved, unitMultiplier),
            pieceQty,
            { tenantId, accountId },
          );
        }

        // itemsWithCost keeps SALE-unit qty on purpose:
        // postVanFieldReturn's COGS mirror expects sold units and
        // converts to base units itself via each line's multiplier —
        // passing pieces there would 12x the COGS reversal.
        itemsWithCost.push({
          productId: pid,
          qty,
          costPrice: currentProductCost,
          saleItemId: item.saleItemId != null ? Number(item.saleItemId) : null,
          unitMultiplier,
        });
      }

      if (refundMethod === 'account') {
        if (accountDebtPart > 0) {
          await applyCustomerSubledgerEntry(trx, {
            customerId: Number(ret.customer_id),
            entryType: 'return',
            amount: -accountDebtPart,
            note: `مرتجع بضاعة ميداني معتمد (#${ret.doc_no}) - خصم من مديونية العميل`,
            referenceType: 'van_field_return',
            referenceId: returnId,
            vanTripId: ret.trip_id,
            tenantId,
            accountId,
            createdBy: approvedByUserId,
          });
        }
        if (accountStoreCreditPart > 0) {
          await trxAny
            .updateTable('customers')
            .set({ store_credit_balance: sql`COALESCE(store_credit_balance, 0) + ${accountStoreCreditPart}` })
            .where('id', '=', ret.customer_id)
            .where('tenant_id', '=', tenantId)
            .execute();
          const custAfter = await trxAny
            .selectFrom('customers')
            .select(['balance'])
            .where('id', '=', ret.customer_id)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          await recordCustomerLedgerEntry(trx, {
            customerId: Number(ret.customer_id),
            entryType: 'return',
            amount: 0,
            balanceAfter: Number(custAfter?.balance || 0),
            note: `مرتجع بضاعة ميداني معتمد (#${ret.doc_no}) - رصيد في حساب العميل ${accountStoreCreditPart} ج.م`,
            referenceType: 'van_field_return',
            referenceId: returnId,
            vanTripId: ret.trip_id,
            tenantId,
            accountId,
            createdBy: approvedByUserId,
          });
        }
      } else if (refundMethod === 'credit') {
        await applyCustomerSubledgerEntry(trx, {
          customerId: Number(ret.customer_id),
          entryType: 'return',
          amount: -totalAmount,
          note: `مرتجع بضاعة ميداني معتمد (#${ret.doc_no}) - خصم من الحساب`,
          referenceType: 'van_field_return',
          referenceId: returnId,
          vanTripId: ret.trip_id,
          tenantId,
          accountId,
          createdBy: approvedByUserId,
        });
      } else {
        // Immediate Cash Refund from Van: deduct from cash_collected and track cash_refunds
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            cash_refunds: sql`COALESCE(cash_refunds, 0) + ${totalAmount}`,
            cash_collected: sql`cash_collected - ${totalAmount}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', ret.trip_id)
          .where('tenant_id', '=', tenantId)
          .execute();

        const currentCust = await trxAny
          .selectFrom('customers')
          .select(['balance'])
          .where('id', '=', ret.customer_id)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const balanceAfter = Number(currentCust?.balance || 0);

        await recordCustomerLedgerEntry(trx, {
          customerId: Number(ret.customer_id),
          entryType: 'return',
          amount: 0,
          balanceAfter,
          note: `مرتجع بضاعة نقدي فوري مسدد من عهدة المندوب (#${ret.doc_no}) بقيمة ${totalAmount}`,
          referenceType: 'van_field_return',
          referenceId: returnId,
          vanTripId: ret.trip_id,
          tenantId,
          accountId,
          createdBy: approvedByUserId,
        });
      }

      await trxAny
        .updateTable('van_sales_trips')
        .set({
          returns_amount: sql`returns_amount + ${totalAmount}`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', ret.trip_id)
        .where('tenant_id', '=', tenantId)
        .execute();

      // P1-07 hardening: conditional flip — only a still-pending
      // row may become approved; zero rows means another decision
      // already landed and this whole transaction rolls back.
      const flipped = await trxAny
        .updateTable('van_field_returns')
        .set({
          status: 'approved',
          approved_by: approvedByUserId,
          approved_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', returnId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending_approval')
        .returning(['id'])
        .executeTakeFirst();
      if (!flipped) {
        throw new AppError('طلب المرتجع تمت معالجته بالفعل', 'RETURN_ALREADY_PROCESSED', 409);
      }

      const auth: AuthContext = {
        userId: approvedByUserId,
        sessionId: 'van-field-return-approval',
        username: 'admin',
        role: 'admin',
        permissions: ['accounting'],
        tenantId,
        accountId,
      };
      await this.accountingPosting.postVanFieldReturn(
        trx,
        returnId,
        {
          customerId: Number(ret.customer_id),
          totalAmount,
          refundMethod,
          accountDebtPart,
          accountStoreCreditPart,
          items: itemsWithCost,
          // INV-VAN-FIELD-RETURN-COGS-RESIDUAL-MIRROR: the sale link,
          // per-item sale-line link, and damaged flag decide whether
          // the reversal uses the shared residual basis or the legacy
          // plain computation; the posting method reads the frozen
          // costs itself and never trusts the caller cost for the
          // mirror path.
          saleId: ret.sale_id ? Number(ret.sale_id) : null,
          isDamaged,
          branchId,
          locationId: targetLocationId,
          repId: ret.rep_id ? Number(ret.rep_id) : null,
        },
        auth,
      );
      if (
        negativeStockVariances.length > 0 &&
        typeof this.accountingPosting?.postNegativeStockCogsVariance === 'function'
      ) {
        await this.accountingPosting.postNegativeStockCogsVariance(
          trx,
          {
            sourceType: 'van_field_return',
            sourceId: returnId,
            docLabel: ret.doc_no || `VFR-${returnId}`,
            items: negativeStockVariances,
            branchId,
            locationId: targetLocationId,
          },
          auth,
        );
      }

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'اعتماد مرتجع ميداني',
          `اعتماد المرتجع الميداني ${ret.doc_no || `#${returnId}`} للعميل #${Number(ret.customer_id)} من الرحلة #${Number(ret.trip_id)} بقيمة ${totalAmount} (${refundMethod})`,
          { userId: approvedByUserId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_RETURN_APPROVED },
        );
      }

      return { ok: true, returnId, status: 'approved' };
    });
  }
}
