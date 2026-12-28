import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { evaluateDamagedSwap } from '../../van-trip-reconciliation.engine';
import { tenantBaseCurrency, currencyMoneyDigits, type MoneyDigits } from '../../../accounting/accounting-door';
import type { VanCollectionsAndSwapsDeps } from './van-collections-and-swaps.types';
import {
  requireDamagedLocationId,
  resolveDamagedSwapPrices,
  validateDamagedSwapLinkage,
} from '../van-returns/refund-legs-cluster.slice';

// NOTE (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL): this file now holds
// the SUBMIT step only. It used to execute the swap immediately —
// dispensing sound van stock with no invoice, no supervisor approval
// and no proof of damaged receipt (live wave-C test 2026-12-03).
// The driver endpoint now only records a pending request: no stock
// move, no journal, no ledger. Execution lives in
// approve-damaged-swap.slice.ts and runs only when a supervisor
// approves the request. The file keeps its old name so the package
// renames no file; the class/method names below are the honest ones.
export class SubmitDamagedSwapSlice {
  constructor(private readonly deps: VanCollectionsAndSwapsDeps) {}

  private get anyDb(): any {
    return this.deps.db;
  }

  /**
   * Submit a damaged / broken goods swap request (استبدال التالف
   * والمعيب الفوري في الميدان — الطلب فقط). Validates the request
   * (trip open, quantities, products, van-stock availability, a
   * damaged location exists) and parks it at
   * status='pending_approval' until a supervisor approves it.
   * NOTHING moves here: no replacement leaves the van, no damaged
   * qty enters quarantine, no journal, no customer ledger row.
   */
  async submitDamagedSwap(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      tripId: number;
      // P1-02: customer + original sale are REQUIRED — a swap with
      // no proven sale behind it dispenses sound stock against an
      // unverifiable damaged claim.
      customerId: number;
      saleId: number;
      damagedProductId: number;
      damagedQty: number;
      damageReason?: string;
      replacementProductId: number;
      replacementQty: number;
      notes?: string;
      clientTxId?: string;
    },
  ): Promise<{
    ok: boolean;
    swapId: number;
    status: 'pending_approval' | 'approved' | 'rejected';
    damagedProductName: string;
    replacementProductName: string;
    damagedQty: number;
    replacementQty: number;
    priceDifference: number;
    messageAr: string;
  }> {
    // INV-VAN-DAMAGED-SWAP-JOURNAL-QUARANTINE: idempotent replay
    // BEFORE the trip-open check — a retry may arrive after the trip
    // closed, and it must return the original swap, not INVALID_TRIP.
    if (payload.clientTxId) {
      const prior = await this.findSwapByClientTxId(this.anyDb, tenantId, payload.tripId, payload.clientTxId);
      if (prior) return this.buildDamagedSwapResult(this.anyDb, tenantId, prior);
    }

    if (!(Number(payload.customerId) > 0) || !(Number(payload.saleId) > 0)) {
      throw new AppError(
        'استبدال التالف يتطلب تحديد العميل والفاتورة الأصلية — اختر العميل ثم فاتورته التي اشترى منها الصنف التالف',
        'SWAP_REQUIRES_CUSTOMER_AND_SALE',
        400,
      );
    }

    const trip = await this.anyDb
      .selectFrom('van_sales_trips as vt')
      .select(['vt.id', 'vt.status', 'vt.van_location_id', 'vt.source_warehouse_id'])
      .where('vt.id', '=', payload.tripId)
      .where('vt.tenant_id', '=', tenantId)
      .where('vt.rep_id', '=', repId)
      .executeTakeFirst();

    if (!trip || trip.status !== 'open') {
      throw new AppError(
        'رحلة التوزيع المحددة مغلقة أو تمت تصفيتها، ولا يمكن تسجيل استبدال عليها',
        'INVALID_TRIP',
        400,
      );
    }

    const damagedPid = Number(payload.damagedProductId);
    const replacementPid = Number(payload.replacementProductId);
    const damagedQty = Number(payload.damagedQty || 0);
    const replacementQty = Number(payload.replacementQty || 0);

    if (damagedQty <= 0 || replacementQty <= 0) {
      throw new AppError('كمية التالف وكمية البديل يجب أن تكون أكبر من الصفر', 'INVALID_QUANTITY', 400);
    }

    let createdSwapId = 0;
    let damagedProdName = '';
    let replacementProdName = '';
    let priceDiff = 0;
    // Set inside the transaction when the in-tx replay check finds the
    // original swap (race window between the pre-tx check and this tx).
    let replayedSwap: any = null;

    await this.deps.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      // Book digits resolved once on THIS transaction handle (D4).
      const bookDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));

      // Lock the trip row FIRST: it serializes concurrent submits and
      // retries on this trip, so the in-tx idempotency check below
      // cannot race a twin transaction (a FOR UPDATE read that finds
      // zero rows locks nothing — the trip row always exists here).
      const lockedTrip = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id', 'status', 'van_location_id', 'source_warehouse_id'])
        .where('id', '=', payload.tripId)
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .forUpdate()
        .executeTakeFirst();
      if (!lockedTrip || lockedTrip.status !== 'open') {
        throw new AppError(
          'رحلة التوزيع المحددة مغلقة أو تمت تصفيتها، ولا يمكن تسجيل استبدال عليها',
          'INVALID_TRIP',
          400,
        );
      }
      if (payload.clientTxId) {
        const priorInTx = await this.findSwapByClientTxId(trxAny, tenantId, payload.tripId, payload.clientTxId);
        if (priorInTx) {
          replayedSwap = priorInTx;
          return;
        }
      }
      const vanLocationId = Number(lockedTrip.van_location_id);

      // Canonical Lock Order: sort product IDs ascending to prevent deadlock
      const sortedProductIds = [damagedPid, replacementPid].sort((a, b) => a - b);
      // selectAll: tier price columns (half_wholesale_price) are
      // absent from minimal harnesses; naming them would abort.
      const lockedProds = await trxAny
        .selectFrom('products')
        .selectAll()
        .where('id', 'in', sortedProductIds)
        .where('tenant_id', '=', tenantId)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();

      const damagedProd = lockedProds.find((p: any) => Number(p.id) === damagedPid);
      const replacementProd = lockedProds.find((p: any) => Number(p.id) === replacementPid);

      if (!damagedProd) throw new AppError(`الصنف التالف #${damagedPid} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);
      if (!replacementProd)
        throw new AppError(`الصنف البديل #${replacementPid} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);

      damagedProdName = damagedProd.name || `صنف #${damagedPid}`;
      replacementProdName = replacementProd.name || `صنف #${replacementPid}`;

      // P1-02 linkage, inside the transaction under the trip lock
      // so two concurrent submits cannot both claim the same sold
      // quantity: customer/sale/product/quantity all proven against
      // the original invoice in this tenant.
      await validateDamagedSwapLinkage(trxAny, tenantId, {
        customerId: Number(payload.customerId),
        saleId: Number(payload.saleId),
        damagedProductId: damagedPid,
        damagedQty,
      });

      // Check current van stock for replacement product (submit-time
      // availability: an early refusal for a typo, not the authority
      // — approval re-checks it under lock, stock may move meanwhile).
      const vanStockRow = await trxAny
        .selectFrom('product_location_stock')
        .select([sql<number>`cast(coalesce(qty, 0) as numeric)`.as('qty')])
        .where('location_id', '=', vanLocationId)
        .where('product_id', '=', replacementPid)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      const availableVanStock = Number(vanStockRow?.qty || 0);

      // INV-VAN-DAMAGED-SWAP-CUSTOMER-PRICE: damaged side at what
      // the customer actually paid on the invoice (10 wholesale,
      // not 50 retail), replacement at the customer's tier.
      const swapPrices = await resolveDamagedSwapPrices(trxAny, tenantId, {
        saleId: Number(payload.saleId),
        customerId: Number(payload.customerId),
        damagedProductId: damagedPid,
        replacementProductId: replacementPid,
        replacementProd,
        damagedProd,
        moneyDigits: bookDigits,
      });
      const damagedPrice = swapPrices.damagedUnitPrice;
      const replacementPrice = swapPrices.replacementUnitPrice;

      const evalResult = evaluateDamagedSwap({
        damagedProductId: damagedPid,
        damagedQty,
        damagedUnitPrice: damagedPrice,
        damageReason: payload.damageReason || 'تالف / كسر أثناء التوزيع',
        replacementProductId: replacementPid,
        replacementQty,
        replacementUnitPrice: replacementPrice,
        availableVanStockQty: availableVanStock,
        moneyDigits: bookDigits,
      });

      if (!evalResult.allowed) {
        throw new AppError(
          evalResult.errorMessageAr || 'تعذر إتمام عملية الاستبدال',
          evalResult.reasonCode || 'SWAP_REJECTED',
          400,
        );
      }

      // The evaluated difference is indicative: approval recomputes
      // it from the prices at approval time and stores that value.
      priceDiff = evalResult.priceDifference;

      // INV-VAN-DAMAGED-SWAP-JOURNAL-QUARANTINE: the damaged qty must
      // NOT return to sellable van stock — mirror the returns path,
      // which routes damaged items to the tenant's damaged location.
      // Checked here so a request with nowhere to quarantine fails
      // fast; approval checks it again before executing.
      // P0-06 shared resolution: active damaged location on the
      // van's branch first, then any active central one, else
      // fail closed — never sellable van stock.
      const vanLocRow = await trxAny
        .selectFrom('stock_locations')
        .select(['branch_id'])
        .where('id', '=', vanLocationId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      await requireDamagedLocationId(
        trxAny,
        tenantId,
        vanLocRow?.branch_id ? Number(vanLocRow.branch_id) : null,
        vanLocationId,
      );

      // Record the pending swap row FIRST and ONLY: no stock move, no
      // journal, no ledger row until a supervisor approves it.
      const inserted = await (trxAny as any)
        .insertInto('van_damaged_swaps')
        .values({
          trip_id: payload.tripId,
          rep_id: repId,
          customer_id: Number(payload.customerId),
          // P1-02: persisted linkage (migration 0362 adds the
          // nullable column + index; historical rows keep NULL).
          sale_id: Number(payload.saleId),
          damaged_product_id: damagedPid,
          damaged_qty: damagedQty,
          damage_reason: payload.damageReason || 'تالف / كسر أثناء التوزيع',
          replacement_product_id: replacementPid,
          replacement_qty: replacementQty,
          price_difference: priceDiff,
          status: 'pending_approval',
          notes: payload.clientTxId
            ? `${payload.notes || ''} [tx:${payload.clientTxId}]`.trim()
            : payload.notes || null,
          tenant_id: tenantId,
          account_id: accountId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      createdSwapId = Number(inserted.id);
    });

    // A twin transaction won the race and this tx replayed: return the
    // original swap, never a second execution.
    if (replayedSwap) {
      return this.buildDamagedSwapResult(this.anyDb, tenantId, replayedSwap);
    }

    return {
      ok: true,
      swapId: createdSwapId,
      status: 'pending_approval',
      damagedProductName: damagedProdName,
      replacementProductName: replacementProdName,
      damagedQty,
      replacementQty,
      priceDifference: priceDiff,
      messageAr: this.submitPendingMessageAr(
        damagedQty,
        damagedProdName,
        replacementQty,
        replacementProdName,
        priceDiff,
      ),
    };
  }

  /**
   * Idempotency lookup for damaged swaps. There is no client_tx_id
   * column on van_damaged_swaps (migration 0315 deliberately adds
   * none): the `[tx:clientTxId]` tag in notes is the durable key, the
   * same pattern recordFieldSale uses for sales. `strpos` (not LIKE)
   * makes the match exact — a clientTxId containing LIKE wildcards
   * cannot match a different swap. Callers serialize on the trip row
   * FOR UPDATE before the in-transaction check, so the check is the
   * atomic guard; the swap journal's unique (source_type, source_id)
   * is the second backstop.
   */
  private async findSwapByClientTxId(db: any, tenantId: string, tripId: number, clientTxId: string): Promise<any> {
    const tag = `[tx:${clientTxId}]`;
    return db
      .selectFrom('van_damaged_swaps')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('trip_id', '=', tripId)
      .where(sql<boolean>`strpos(coalesce(notes, ''), ${tag}) > 0`)
      .orderBy('id', 'asc')
      .executeTakeFirst();
  }

  private submitPendingMessageAr(
    damagedQty: number,
    damagedProdName: string,
    replacementQty: number,
    replacementProdName: string,
    priceDiff: number,
  ): string {
    const diffNote =
      priceDiff > 0
        ? ` وفارق سعر متوقع مستحق على العميل قدره ${priceDiff.toFixed(2)} ج.م`
        : priceDiff < 0
          ? ` وفارق سعر متوقع مستحق لصالح العميل قدره ${Math.abs(priceDiff).toFixed(2)} ج.م`
          : '';
    return `تم إرسال طلب الاستبدال (${damagedQty} من ${damagedProdName} مقابل ${replacementQty} من ${replacementProdName}) للاعتماد — بانتظار موافقة المشرف قبل صرف البديل${diffNote}`;
  }

  private async buildDamagedSwapResult(
    db: any,
    tenantId: string,
    row: any,
  ): Promise<{
    ok: boolean;
    swapId: number;
    status: 'pending_approval' | 'approved' | 'rejected';
    damagedProductName: string;
    replacementProductName: string;
    damagedQty: number;
    replacementQty: number;
    priceDifference: number;
    messageAr: string;
  }> {
    const prodRows = await db
      .selectFrom('products')
      .select(['id', 'name'])
      .where('id', 'in', [Number(row.damaged_product_id), Number(row.replacement_product_id)])
      .where('tenant_id', '=', tenantId)
      .execute();
    const byId = new Map(prodRows.map((p: any) => [Number(p.id), p.name]));
    const damagedQty = Number(row.damaged_qty || 0);
    const replacementQty = Number(row.replacement_qty || 0);
    const priceDifference = Number(row.price_difference || 0);
    const damagedProdName = String(
      byId.get(Number(row.damaged_product_id)) || `صنف #${Number(row.damaged_product_id)}`,
    );
    const replacementProdName = String(
      byId.get(Number(row.replacement_product_id)) || `صنف #${Number(row.replacement_product_id)}`,
    );
    const status = row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending_approval';
    return {
      ok: true,
      swapId: Number(row.id),
      status,
      damagedProductName: damagedProdName,
      replacementProductName: replacementProdName,
      damagedQty,
      replacementQty,
      priceDifference,
      messageAr:
        status === 'pending_approval'
          ? this.submitPendingMessageAr(
              damagedQty,
              damagedProdName,
              replacementQty,
              replacementProdName,
              priceDifference,
            )
          : this.damagedSwapMessageAr(
              damagedQty,
              damagedProdName,
              replacementQty,
              replacementProdName,
              priceDifference,
            ),
    };
  }

  private damagedSwapMessageAr(
    damagedQty: number,
    damagedProdName: string,
    replacementQty: number,
    replacementProdName: string,
    priceDiff: number,
  ): string {
    const diffNote =
      priceDiff > 0
        ? ` وفارق سعر مستحق على العميل قدره ${priceDiff.toFixed(2)} ج.م`
        : priceDiff < 0
          ? ` وفارق سعر مستحق لصالح العميل قدره ${Math.abs(priceDiff).toFixed(2)} ج.م`
          : ' (استبدال متكافئ 1 لـ 1 بدون فارق سعري)';
    return `تم استبدال ${damagedQty} من (${damagedProdName}) بـ ${replacementQty} من (${replacementProdName}) بنجاح${diffNote}`;
  }
}
