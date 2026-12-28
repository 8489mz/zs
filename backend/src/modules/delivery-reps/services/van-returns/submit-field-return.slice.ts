import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import {
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
  type MoneyDigits,
} from '../../../accounting/accounting-door';
import { generateDailySequenceNumber, moveVanStock, resolveRepLinkedUserId } from '../van-common.util';
import { offlineSaleTimestamps } from '../../../cash-drawer/helpers/cash-drawer.helper';
import { validateVanOfflineCreatedAt } from '../../van-offline-timestamps.helper';
import { VanFraudRadarService } from '../van-fraud-radar.service';
import { AuditService, AUDIT_EVENT_CODES } from '../../../../core/audit/audit.service';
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
import { findFieldReturnByClientTxId } from '../van-client-tx-idempotency.helper';
import { exactBaseQty, roundBaseQty } from '../../../../common/utils/unit-base-qty.util';
import { restoreReturnedInventoryBatches, restoreReturnedPharmacyBatchesVan } from '../van-inventory-batches.helper';

export type SubmitFieldReturnBoundDeps = {
  computeAlreadyReturnedQtyBySaleItem(tenantId: string, saleIds: number[]): Promise<Map<number, number>>;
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

export class SubmitFieldReturnSlice {
  private readonly bound: SubmitFieldReturnBoundDeps;

  constructor(
    private readonly db: Kysely<Database>,
    bound: SubmitFieldReturnBoundDeps,
    private readonly fraudRadar?: VanFraudRadarService,
    private readonly audit?: AuditService,
  ) {
    this.bound = bound;
  }

  private get anyDb(): any {
    return this.db;
  }

  private async computeAlreadyReturnedQtyBySaleItem(tenantId: string, saleIds: number[]): Promise<Map<number, number>> {
    return this.bound.computeAlreadyReturnedQtyBySaleItem(tenantId, saleIds);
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
   * Submits a field return request by the driver, recorded with 'pending_approval'
   * until approved by warehouse manager/admin.
   */
  async submitFieldReturn(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      tripId: number;
      customerId: number;
      saleId?: number | null;
      returnReason?:
        'damaged' | 'expired' | 'manufacturing_defect' | 'stagnant' | 'order_mismatch' | 'customer_request';
      refundMethod?: 'credit' | 'cash' | 'account';
      items: {
        productId: number;
        qty: number;
        unitPrice: number;
        saleItemId?: number;
        // INV-VAN-FIELD-RETURN-CARTON-QTY: carried for the form's own
        // unit display; the approval never trusts it — it reads the
        // multiplier from the DB sale line.
        unitMultiplier?: number;
        unitName?: string;
      }[];
      notes?: string;
      // INV-VAN-OFFLINE-PAYLOAD-PARITY: the offline outbox identity
      // of this return; persisted on van_field_returns.client_tx_id.
      clientTxId?: string;
      // INV-VAN-OFFLINE-TIMESTAMPS: the instant the return was made
      // offline (outbox createdAt, ISO with offset). Absent on the
      // online path.
      offlineCreatedAt?: string;
    },
  ) {
    // INV-VAN-OFFLINE-PAYLOAD-PARITY: a retry of an already-recorded
    // return replays the original BEFORE every gate below — after
    // the first submission the returnable quantity is consumed and
    // the offline stamp may be stale, so re-validating a true retry
    // would refuse it instead of confirming it (the sale path
    // dedups before its internal gates the same way). The database
    // column is the authority; the in-transaction recheck under
    // the trip lock below covers the concurrent case.
    if (payload.clientTxId) {
      const existingReturn = await findFieldReturnByClientTxId(this.anyDb, tenantId, payload.clientTxId);
      if (existingReturn) {
        return {
          ok: true,
          returnDocNo: existingReturn.doc_no,
          returnId: Number(existingReturn.id),
          status: existingReturn.status,
          totalAmount: Number(existingReturn.total_amount),
        };
      }
    }

    // INV-VAN-OFFLINE-TIMESTAMPS: the gate runs first, before any
    // read — a tampered or stale offline stamp fails fast.
    let offlineCreatedAt: Date | null;
    try {
      offlineCreatedAt = validateVanOfflineCreatedAt(payload.offlineCreatedAt);
    } catch (err) {
      await this.fraudRadar?.checkDateChangeAttempt?.({
        tenantId,
        accountId,
        repId,
        tripId: payload.tripId,
        offlineCreatedAt: payload.offlineCreatedAt,
        movementAr: 'مرتجع ميداني',
      });
      throw err;
    }

    // INV-VAN-RETURN-LINKAGE-PAYMENT-LOCK: every NEW field return must
    // name its original sale. Historical rows keep sale_id NULL (no
    // NOT NULL constraint — they still exist), but no new return may be
    // recorded unlinked: the leg check below can only run against a
    // sale, and an unlinked refund has no payment legs to match.
    // Refused before any other validation; nothing is written.
    if (payload.saleId == null || Number(payload.saleId) <= 0) {
      throw new AppError(
        'المرتجع الميداني يتطلب ربطه بالفاتورة الأصلية — اختر الفاتورة من قائمة فواتير العميل',
        'RETURN_REQUIRES_SALE_ID',
        400,
      );
    }
    if (!payload.items || !payload.items.length) {
      throw new AppError('يجب تحديد صنف واحد على الأقل للمرتجع', 'EMPTY_RETURN_ITEMS', 400);
    }

    // Book digits resolved once, before the transaction below opens
    // (D4): the return total and net-unit caps below round at book digits.
    const moneyDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));

    const trip = await this.anyDb
      .selectFrom('van_sales_trips')
      .select(['id', 'status', 'settlement_status', 'van_location_id', 'cash_collected'])
      .where('id', '=', payload.tripId)
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .executeTakeFirst();
    if (!trip || trip.status !== 'open') {
      throw new AppError('رحلة التوزيع المحددة مغلقة أو غير صالحة', 'INVALID_TRIP', 400);
    }
    // INV-VAN-RETURN-SUBMITTED-TRIP: once the rep submitted his
    // settlement declaration the trip figures are frozen for
    // supervisor review — a NEW return would move provisional
    // stock and reserve a refund under figures already declared.
    // The clientTxId replay above runs first, so a retry of a
    // return recorded before submission still confirms the
    // original instead of refusing it.
    if (String(trip.settlement_status || '') === 'submitted_by_rep') {
      throw new AppError(
        'الرحلة اتقدمت للتصفية ولسه بانتظار اعتماد المشرف — مش هينفع تسجيل مرتجع جديد عليها دلوقتي، استنى اعتماد التصفية أو كلّم المشرف',
        'TRIP_SUBMITTED_FOR_SETTLEMENT',
        409,
      );
    }

    const cust = await this.anyDb
      .selectFrom('customers')
      .select(['id', 'name'])
      .where('id', '=', payload.customerId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!cust) throw new AppError('العميل غير موجود', 'CUSTOMER_NOT_FOUND', 404);

    let totalAmount = 0;
    for (const item of payload.items) {
      const q = Number(item.qty || 0);
      const p = Number(item.unitPrice || 0);
      if (q <= 0) {
        throw new AppError('كمية المرتجع يجب أن تكون أكبر من صفر', 'INVALID_RETURN_QTY', 400);
      }
      if (p < 0) {
        throw new AppError('سعر المرتجع غير صالح', 'INVALID_RETURN_PRICE', 400);
      }
      totalAmount += q * p;
    }
    totalAmount = roundMoney(totalAmount, moneyDigits);

    // The sale is mandatory (guard above): validate against the original invoice lines and rep isolation
    let linkedSale: any = null;
    const sale = await this.anyDb
      .selectFrom('sales as s')
      .leftJoin('van_sales_trips as vt', (join: any) =>
        join.onRef('vt.id', '=', 's.van_trip_id').onRef('vt.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.doc_no',
        's.customer_id',
        's.payment_type',
        's.total',
        's.paid_amount',
        's.store_credit_used',
        // Fee/tip ride to_jsonb (minimal schemas read null) so the
        // net-price basis matches eligible sales exactly.
        sql<number | null>`cast(to_jsonb(s)->>'delivery_fee' as numeric)`.as('delivery_fee'),
        sql<number | null>`cast(to_jsonb(s)->>'service_charge' as numeric)`.as('service_charge'),
        sql<number | null>`cast(to_jsonb(s)->>'tip_amount' as numeric)`.as('tip_amount'),
        sql<number | null>`coalesce(s.delivery_rep_id, vt.rep_id)`.as('resolved_rep_id'),
      ])
      .where('s.id', '=', payload.saleId)
      .where('s.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!sale) throw new AppError('الفاتورة الأصلية غير موجودة', 'SALE_NOT_FOUND', 404);
    linkedSale = sale;
    if (Number(sale.customer_id) !== Number(payload.customerId)) {
      await this.fraudRadar?.recordSuspicionEvent({
        tenantId,
        accountId,
        repId,
        tripId: payload.tripId,
        customerId: payload.customerId,
        customerName: cust.name,
        eventCode: 'VAN_SUSPICION_FRAUDULENT_RETURN',
        wasBlocked: true,
        severity: 'high',
        titleAr: 'محاولة مرتجع على فاتورة تخص عميلاً آخر',
        detailsAr: `حاول المندوب رفع مرتجع للعميل "${cust.name}" مربوطاً بفاتورة #${sale.doc_no || sale.id} تخص عميلاً آخر.`,
        attemptedAmount: totalAmount,
        referenceType: 'sale',
        referenceId: Number(payload.saleId),
      });
      throw new AppError('الفاتورة المحددة لا تخص هذا العميل', 'SALE_CUSTOMER_MISMATCH', 400);
    }
    if (sale.resolved_rep_id != null && Number(sale.resolved_rep_id) !== Number(repId)) {
      await this.fraudRadar?.recordSuspicionEvent({
        tenantId,
        accountId,
        repId,
        tripId: payload.tripId,
        customerId: payload.customerId,
        customerName: cust.name,
        eventCode: 'VAN_SUSPICION_FRAUDULENT_RETURN',
        wasBlocked: true,
        severity: 'critical',
        titleAr: 'محاولة مرتجع عابر للمناديب على فاتورة زميل آخر',
        detailsAr: `حاول المندوب عمل مرتجع بقيمة ${totalAmount} ج.م للعميل "${cust.name}" على فاتورة (#${sale.doc_no || sale.id}) تخص مندوباً آخر (#${sale.resolved_rep_id}).`,
        attemptedAmount: totalAmount,
        referenceType: 'sale',
        referenceId: Number(payload.saleId),
      });
      throw new AppError(
        'لا يمكن عمل مرتجع على فاتورة تخص مندوباً آخر — عهد وحسابات كل مندوب معزولة تماماً',
        'SALE_REP_MISMATCH',
        403,
      );
    }

    const saleLines = await this.anyDb
      .selectFrom('sale_items')
      .selectAll()
      .where('sale_id', '=', payload.saleId)
      .where('tenant_id', '=', tenantId)
      .execute();

    const alreadyReturnedBySaleItem = await this.computeAlreadyReturnedQtyBySaleItem(tenantId, [
      Number(payload.saleId),
    ]);

    // P0-04/P0-05: resolve + aggregate FIRST. Every item must match
    // its sale line's product, and duplicate lines inside one
    // request sum together before the remaining-quantity check —
    // validating each copy independently let the same line be
    // returned twice over in a single submission.
    let aggregated: ReturnType<typeof aggregateFieldReturnLines>;
    try {
      aggregated = aggregateFieldReturnLines(payload.items, saleLines);
    } catch (err: any) {
      if (err?.code === 'ITEM_NOT_IN_SALE' || err?.code === 'RETURN_ITEM_PRODUCT_MISMATCH') {
        await this.fraudRadar?.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          customerName: cust.name,
          eventCode: 'VAN_SUSPICION_FRAUDULENT_RETURN',
          wasBlocked: true,
          severity: 'high',
          titleAr: 'محاولة رد صنف غير مطابق لسطر الفاتورة الأصلية',
          detailsAr: `حاول المندوب رد صنف على الفاتورة #${sale.doc_no || sale.id} لا يطابق سطرها الأصلي: ${err.message}`,
          attemptedAmount: totalAmount,
          referenceType: 'sale',
          referenceId: Number(payload.saleId),
        });
      }
      throw err;
    }
    const lateDiscount = await fetchLateDiscountTotals(this.anyDb, tenantId, Number(payload.saleId));
    const saleForNetUnit = { ...sale, lateDiscountAmount: lateDiscount.amount };
    for (const item of payload.items) {
      const line = aggregated.lineByItem.get(item);
      const netUnit = computeEffectiveSaleLineNetUnit(line, saleForNetUnit, saleLines, moneyDigits);
      if (isReturnPriceAboveNet(Number(item.unitPrice), netUnit, moneyDigits)) {
        await this.fraudRadar?.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          customerName: cust.name,
          eventCode: 'VAN_SUSPICION_FRAUDULENT_RETURN',
          wasBlocked: true,
          severity: 'critical',
          titleAr: 'تلاعب بتضخيم سعر المرتجع فوق السعر الصافي للبيع',
          detailsAr: `حاول المندوب رد الصنف "${line.product_name || item.productId}" بسعر (${item.unitPrice} ج.م) أعلى من سعر بيعه الصافي بعد الخصم (${netUnit} ج.م) لتضخيم رصيد العميل أو سحب كاش إضافي.`,
          attemptedAmount: totalAmount,
          referenceType: 'sale',
          referenceId: Number(payload.saleId),
        });
        throw new AppError(
          `سعر المرتجع (${item.unitPrice}) يتجاوز السعر الصافي بعد الخصم بالفاتورة الأصلية (${netUnit})`,
          'RETURN_PRICE_EXCEEDS_NET',
          400,
        );
      }
    }
    for (const [saleItemId, requestedQty] of aggregated.qtyBySaleItemId) {
      const line = saleLines.find((sl: any) => Number(sl.id) === saleItemId);
      const soldQty = Number(line.qty || 0);
      const alreadyReturned = alreadyReturnedBySaleItem.get(saleItemId) || 0;
      const remainingReturnableQty = Number((soldQty - alreadyReturned).toFixed(3));
      if (requestedQty > remainingReturnableQty + 0.001) {
        await this.fraudRadar?.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          customerName: cust.name,
          eventCode: 'VAN_SUSPICION_FRAUDULENT_RETURN',
          wasBlocked: true,
          severity: 'high',
          titleAr: 'محاولة رد كمية تتجاوز المباع في الفاتورة',
          detailsAr: `حاول المندوب رد كمية مجمعة (${requestedQty}) من الصنف "${line.product_name || line.product_id}" بينما المتبقي القابل للرد (${Math.max(0, remainingReturnableQty)}).`,
          attemptedAmount: totalAmount,
          referenceType: 'sale',
          referenceId: Number(payload.saleId),
        });
        throw new AppError(
          `الكمية المطلوب ردها (${requestedQty}) تتجاوز المتبقي القابل للرد من الفاتورة الأصلية (${Math.max(0, remainingReturnableQty)}) — بيع ${soldQty}، مرتجع سابقاً ${alreadyReturned}`,
          'RETURN_QTY_EXCEEDS_SOLD',
          400,
        );
      }
    }

    // INV-VAN-RETURN-ROUNDING-EXACT-REMAINDER: the recorded total
    // is computed by the server from each exact net line and the
    // cumulative quantity, never rounded-unit x qty (7 x 14.29 =
    // 100.03 against a 100 invoice died REFUND_METHOD_MISMATCH;
    // 3 x 6.67 = 20.01 against a 20 net). Only a rounding
    // difference is replaced — a materially lower agreed price is
    // respected — and a return closing the invoice takes the exact
    // remainder. The leg check below still bounds the final total.
    {
      const priorGoods = await fetchPriorReturnedGoods(this.anyDb, tenantId, Number(payload.saleId));
      totalAmount = computeFieldReturnExactTotal({
        items: payload.items,
        lineByItem: aggregated.lineByItem,
        qtyBySaleItemId: aggregated.qtyBySaleItemId,
        saleLines,
        saleForNetUnit,
        priorQtyBySaleItem: alreadyReturnedBySaleItem,
        priorGoodsAmount: priorGoods.amount,
        priorGoodsDocs: priorGoods.docs,
        lateAmount: lateDiscount.amount,
        moneyDigits,
      }).total;
    }

    // P0-06: a damaged / expired / manufacturing-defect return must
    // have somewhere quarantined to go BEFORE it is recorded — fail
    // fast here (approval re-resolves and fails closed again) so a
    // pending request never exists whose only restock target would
    // be sellable van stock.
    if (isDamagedReturnReason(payload.returnReason)) {
      const vanLoc = await this.anyDb
        .selectFrom('stock_locations')
        .select(['branch_id'])
        .where('id', '=', trip.van_location_id)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      await requireDamagedLocationId(
        this.anyDb,
        tenantId,
        vanLoc?.branch_id ? Number(vanLoc.branch_id) : null,
        Number(trip.van_location_id),
      );
    }

    if ((payload.refundMethod || 'credit') === 'cash') {
      // P1-01/P1-37: custody availability is the NET cash the rep
      // actually holds — cash_collected (already net of approved
      // refunds) minus recorded trip expenses, the same basis
      // settlement expects. Gross collected overstates the drawer
      // by every expense already paid out of it.
      const custody = await tripAvailableCash(this.anyDb, tenantId, payload.tripId, trip.cash_collected, moneyDigits);
      const currentTripCash = custody.available;
      if (totalAmount > currentTripCash + 1 / 10 ** moneyDigits) {
        await this.fraudRadar?.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          customerName: cust.name,
          eventCode: 'VAN_SUSPICION_FRAUDULENT_RETURN',
          wasBlocked: true,
          severity: 'high',
          titleAr: 'محاولة صرف مرتجع نقدي يتجاوز النقدية المحصلة بالرحلة',
          detailsAr: `حاول المندوب تسجيل مرتجع نقدي بقيمة (${totalAmount} ج.م) بينما الصافي المتاح بعهدته في الرحلة بعد المصروفات (${currentTripCash} ج.م).`,
          attemptedAmount: totalAmount,
        });
        throw new AppError(
          `الكاش اللي معاك دلوقتي ${currentTripCash} ج.م، وقيمة المرتجع ${totalAmount} ج.م — مش هينفع تدفع كاش. اختار «رصيد في حساب العميل» وهيتسجل له رصيد بعد موافقة المشرف`,
          'INSUFFICIENT_REP_CASH_FOR_REFUND',
          400,
        );
      }
    }

    // INV-VAN-RETURN-METHOD-MATCH: the refund method must match the
    // original sale's payment legs — cash-paid portions refund in
    // cash only, credit-owed portions as credit only, each leg only
    // up to what that leg paid (net of prior returns on the sale).
    // The custody check above runs first on purpose: a cash refund
    // that also exceeds the rep's held cash keeps its existing
    // INSUFFICIENT_REP_CASH_FOR_REFUND refusal.
    // INV-VAN-RETURN-LINKAGE-PAYMENT-LOCK: unconditional now — every
    // new return is linked (guard above), so the guard must not survive
    // as a dead branch a later change could re-open.
    const legs = await this.resolveSaleRefundLegs(this.anyDb, tenantId, linkedSale, moneyDigits, {});
    this.assertRefundMethodCoveredByLegs(legs, payload.refundMethod || 'credit', totalAmount, moneyDigits);

    // INV-SEQUENCE-NUMBER-FAIL-CLOSED: the insert, the locked MAX+1
    // numbering, and the rename run in one transaction. Validation
    // reads above stay outside; only the numbering unit is atomic.
    const created = await this.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      // INV-VAN-OFFLINE-PAYLOAD-PARITY: lock the trip row first,
      // then recheck the clientTxId on this transaction handle —
      // two concurrent submissions of the same offline return on
      // the same trip serialise on the lock, and the second one
      // replays the first instead of inserting a duplicate. The
      // (tenant_id, client_tx_id) unique index is the cross-trip
      // backstop: a cross-trip race rolls back whole and the
      // client's next retry replays via the early check above.
      // P1-01/P1-37: the trip row is locked for EVERY submission
      // (not only offline retries) so the custody re-check below
      // reads cash_collected + expenses serialised against
      // approvals and settlement on the same trip. The idempotent
      // replay still wins over the status/custody re-checks: a
      // retry of an already-recorded return confirms the original
      // even if the trip has since closed.
      const lockedTripRow = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id', 'status', 'settlement_status', 'cash_collected'])
        .where('id', '=', payload.tripId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (payload.clientTxId) {
        const existingReturn = await findFieldReturnByClientTxId(trxAny, tenantId, payload.clientTxId);
        if (existingReturn) {
          return {
            returnId: Number(existingReturn.id),
            docNo: existingReturn.doc_no,
            status: existingReturn.status,
            totalAmount: Number(existingReturn.total_amount),
          };
        }
      }
      if (!lockedTripRow || lockedTripRow.status !== 'open') {
        throw new AppError('رحلة التوزيع المحددة مغلقة أو غير صالحة', 'INVALID_TRIP', 400);
      }
      if (String(lockedTripRow.settlement_status || '') === 'submitted_by_rep') {
        throw new AppError(
          'الرحلة اتقدمت للتصفية ولسه بانتظار اعتماد المشرف — مش هينفع تسجيل مرتجع جديد عليها دلوقتي، استنى اعتماد التصفية أو كلّم المشرف',
          'TRIP_SUBMITTED_FOR_SETTLEMENT',
          409,
        );
      }
      if ((payload.refundMethod || 'credit') === 'cash') {
        const custody = await tripAvailableCash(
          trxAny,
          tenantId,
          payload.tripId,
          lockedTripRow.cash_collected,
          moneyDigits,
        );
        if (totalAmount > custody.available + 1 / 10 ** moneyDigits) {
          throw new AppError(
            `الكاش اللي معاك دلوقتي ${custody.available} ج.م، وقيمة المرتجع ${totalAmount} ج.م — مش هينفع تدفع كاش. اختار «رصيد في حساب العميل» وهيتسجل له رصيد بعد موافقة المشرف`,
            'INSUFFICIENT_REP_CASH_FOR_REFUND',
            400,
          );
        }
      }
      const tempDocNo = `TMP-VRET-${Date.now()}`;
      const [inserted] = await trxAny
        .insertInto('van_field_returns')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          doc_no: tempDocNo,
          trip_id: payload.tripId,
          rep_id: repId,
          customer_id: payload.customerId,
          sale_id: Number(payload.saleId),
          status: 'pending_approval',
          return_reason: payload.returnReason || null,
          refund_method: payload.refundMethod || 'credit',
          total_amount: totalAmount,
          items_json: JSON.stringify(payload.items),
          notes: payload.notes || null,
          // INV-VAN-OFFLINE-PAYLOAD-PARITY: persist the offline
          // identity in its own column inside this same return
          // transaction (unique per tenant, migration
          // 2040000000361) — the replay checks above read this
          // column, so without it a retry inserts a second
          // return. Spread only when sent, so a keyless return
          // insert is unchanged.
          ...(payload.clientTxId ? { client_tx_id: payload.clientTxId } : {}),
          // INV-VAN-OFFLINE-TIMESTAMPS: an offline return keeps its
          // original instant as created_at and carries the server
          // receipt instant as received_at. Online: the spread is
          // empty and the column defaults apply.
          ...offlineSaleTimestamps(offlineCreatedAt),
        })
        .returning(['id'])
        .execute();

      const returnId = Number(inserted.id);
      // INV-VAN-RETURN-PROVISIONAL-STOCK: the goods are physically
      // in the vehicle, so a non-damaged return enters sellable van
      // stock immediately (provisional movement, no GL/customer
      // settlement until supervisor approval). Approval sees the
      // provisional movement and does not move stock twice;
      // rejection reverses it, or refuses if already resold.
      if (!isDamagedReturnReason(payload.returnReason)) {
        for (const item of payload.items || []) {
          // INV-VAN-RETURN-SERVER-MULTIPLIER: the provisional piece
          // qty converts with the matched DB sale line's own
          // multiplier — the client-sent unitMultiplier is display
          // only and is never trusted, with or without saleItemId
          // (aggregateFieldReturnLines already resolved the line).
          const matchedLine = aggregated.lineByItem.get(item);
          const rawMult = Number(matchedLine?.unit_multiplier ?? 1);
          const mult = Number.isFinite(rawMult) && rawMult > 0 ? rawMult : 1;
          await moveVanStock(trx, {
            productId: Number(item.productId),
            delta: exactBaseQty(Number(item.qty || 0), mult > 0 ? mult : 1),
            locationId: Number(trip.van_location_id),
            tenantId,
            accountId,
            movementType: 'van_sale_return_provisional',
            note: 'مرتجع ميداني بانتظار اعتماد المشرف — بضاعة في العربية قابلة للبيع',
            referenceType: 'van_field_return',
            referenceId: returnId,
            skipGlobalUpdate: false,
            unitCost: 0,
          });
        }
        // Batch-tracked goods are only truly resellable when their
        // original FEFO batch is restored too; approval skips this
        // restore for provisional returns so it never happens twice.
        for (const [saleItemId, requestedQty] of aggregated.qtyBySaleItemId) {
          const line = saleLines.find((sl: any) => Number(sl.id) === saleItemId);
          if (!line) continue;
          const mult = Number(line.unit_multiplier || 1);
          const previousBaseQty = roundBaseQty(alreadyReturnedBySaleItem.get(saleItemId) || 0, mult);
          const returnBaseQty = exactBaseQty(requestedQty, mult > 0 ? mult : 1);
          await restoreReturnedPharmacyBatchesVan(
            trx,
            Number(payload.saleId),
            saleItemId,
            Number(line.product_id),
            previousBaseQty,
            returnBaseQty,
            { tenantId, accountId },
          );
          await restoreReturnedInventoryBatches(
            trx,
            Number(payload.saleId),
            saleItemId,
            Number(line.product_id),
            previousBaseQty,
            returnBaseQty,
            { tenantId, accountId },
          );
        }
      }
      const docNo = await generateDailySequenceNumber(trxAny, this.db, 'van_field_returns', 'doc_no', 'VRET', tenantId);
      await trxAny
        .updateTable('van_field_returns')
        .set({ doc_no: docNo })
        .where('id', '=', returnId)
        .where('tenant_id', '=', tenantId)
        .execute();

      // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): the submission
      // itself is the money action (it reserves the refund); the
      // approval writes its own row when it happens. In this same
      // transaction, so a rolled-back submission leaves no audit
      // trace and a committed one always has it. The actor is the
      // submitting rep's linked login, or null with the rep named in
      // the details when the rep has no linked login. The
      // function-check guards harnesses that pass a `{}` audit stub.
      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        const actorUserId = await resolveRepLinkedUserId(trxAny, tenantId, repId);
        const repRow = await trxAny
          .selectFrom('delivery_representatives')
          .select(['name'])
          .where('id', '=', Number(repId))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const repName = repRow?.name ? String(repRow.name).trim() : `مندوب #${Number(repId)}`;
        await this.audit.logWithExecutor(
          trx,
          'تقديم مرتجع ميداني',
          `قدّم المندوب ${repName} (#${Number(repId)}) مرتجعاً ميدانياً ${docNo} للعميل #${Number(payload.customerId)} من الرحلة #${Number(payload.tripId)} بقيمة ${totalAmount} (${payload.refundMethod || 'credit'}) بانتظار الاعتماد`,
          { userId: actorUserId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_RETURN_SUBMITTED },
        );
      }

      return { returnId, docNo, status: 'pending_approval', totalAmount };
    });

    return {
      ok: true,
      returnDocNo: created.docNo,
      returnId: created.returnId,
      status: created.status,
      totalAmount: created.totalAmount,
    };
  }
}
