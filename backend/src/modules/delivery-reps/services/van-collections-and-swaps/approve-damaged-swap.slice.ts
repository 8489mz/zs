import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { applyCustomerSubledgerEntry } from '../../../../common/utils/partner-ledger-writer';
import { evaluateDamagedSwap } from '../../van-trip-reconciliation.engine';
import { tenantBaseCurrency, currencyMoneyDigits, type MoneyDigits } from '../../../accounting/accounting-door';
import type { VanCollectionsAndSwapsDeps } from './van-collections-and-swaps.types';
import {
  requireDamagedLocationId,
  resolveDamagedSwapPrices,
  validateDamagedSwapLinkage,
} from '../van-returns/refund-legs-cluster.slice';

// INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL: the execution half of the
// damaged swap. The driver endpoint only submits a pending request
// (see the submit slice); nothing leaves the van until a supervisor
// approves it here. Approval re-validates everything under lock —
// the basis a submit verified can evaporate before approval (stock
// sold, trip settled, prices changed) — and fails closed, leaving
// the request pending_approval for a human to reject or re-examine.
export class ApproveDamagedSwapSlice {
  constructor(private readonly deps: VanCollectionsAndSwapsDeps) {}

  private get anyDb(): any {
    return this.deps.db;
  }

  /**
   * Approves a pending damaged swap and executes it: replacement
   * leaves the van, the damaged qty enters the quarantine location,
   * the price difference (if any) moves the customer ledger, and the
   * balanced journal posts — all in one transaction.
   */
  async approveDamagedSwap(
    tenantId: string,
    accountId: string,
    swapId: number,
    approvedByUserId: number,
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
    // Read the swap before the transaction: the journal auth context
    // is resolved on the pool handle BEFORE the transaction (a pool
    // read inside an open PGlite transaction waits forever on the
    // single connection — same reason the submit slice resolves
    // nothing inside its tx).
    const preRead = await this.anyDb
      .selectFrom('van_damaged_swaps')
      .select(['id', 'rep_id', 'trip_id', 'status'])
      .where('id', '=', swapId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!preRead) throw new AppError('طلب الاستبدال غير موجود', 'SWAP_NOT_FOUND', 404);

    // F20 (trial problem 38): the swap is rep-acted (driver
    // endpoint, trip locked by rep), so the journal names the rep's
    // login; the approving supervisor is recorded separately on the
    // swap row (approved_by_user_id).
    const systemAuth = await this.deps.resolveSystemAuthContext(tenantId, accountId, Number(preRead.rep_id));

    let result: {
      ok: boolean;
      swapId: number;
      status: 'pending_approval' | 'approved' | 'rejected';
      damagedProductName: string;
      replacementProductName: string;
      damagedQty: number;
      replacementQty: number;
      priceDifference: number;
      messageAr: string;
    } | null = null;

    await this.deps.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      const swap = await trxAny
        .selectFrom('van_damaged_swaps')
        .selectAll()
        .where('id', '=', swapId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!swap) throw new AppError('طلب الاستبدال غير موجود', 'SWAP_NOT_FOUND', 404);
      if (swap.status !== 'pending_approval') {
        throw new AppError(`طلب الاستبدال تمت معالجته بالفعل بحالة (${swap.status})`, 'SWAP_ALREADY_PROCESSED', 409);
      }

      // Lock the trip row first: approval-time re-validation below
      // reads van stock, and this lock serializes concurrent
      // approvals for the same trip (and against settleTrip, which
      // takes the same lock) so two approvals cannot both pay out
      // against the same remaining stock.
      const lockedTrip = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id', 'status', 'van_location_id', 'source_warehouse_id'])
        .where('id', '=', swap.trip_id)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      // Unlike field returns (post-trip adjustments), a swap deducts
      // sound goods from the van — on a settled trip the van stock
      // was already reconciled and returned, so there is no van stock
      // left to deduct from. Approval requires an open trip; a swap
      // that outlives its trip stays pending until the supervisor
      // rejects it.
      if (!lockedTrip || lockedTrip.status !== 'open') {
        throw new AppError(
          'رحلة التوزيع المحددة مغلقة أو تمت تصفيتها، ولا يمكن اعتماد استبدال عليها',
          'INVALID_TRIP',
          400,
        );
      }
      const vanLocationId = Number(lockedTrip.van_location_id);

      // Book digits resolved once on THIS transaction handle (D4),
      // AFTER the trip lock above.
      const bookDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));

      const damagedPid = Number(swap.damaged_product_id);
      const replacementPid = Number(swap.replacement_product_id);
      const damagedQty = Number(swap.damaged_qty || 0);
      const replacementQty = Number(swap.replacement_qty || 0);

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

      const damagedProdName = damagedProd.name || `صنف #${damagedPid}`;
      const replacementProdName = replacementProd.name || `صنف #${replacementPid}`;

      // P1-02 approval-time linkage re-validation: the basis a
      // submit verified can evaporate (sale cancelled, another
      // swap approved first). A legacy unlinked request fails
      // closed here — it stays pending for a supervisor to reject
      // and can never dispense sound stock.
      if (!(Number(swap.customer_id) > 0) || !(Number((swap as any).sale_id) > 0)) {
        throw new AppError(
          'طلب الاستبدال غير مربوط بعميل وفاتورة أصلية — لا يمكن اعتماده، ارفضه وأعد تقديمه مربوطاً بالفاتورة',
          'SWAP_REQUIRES_CUSTOMER_AND_SALE',
          400,
        );
      }
      const linkage = await validateDamagedSwapLinkage(trxAny, tenantId, {
        customerId: Number(swap.customer_id),
        saleId: Number((swap as any).sale_id),
        damagedProductId: damagedPid,
        damagedQty,
        excludeSwapId: swapId,
      });
      // P1-03: the damaged unit quarantines at its FROZEN sale-line
      // cost; the replacement leaves van stock at current cost.
      const damagedUnitCost = linkage.frozenUnitCostPerPiece;

      // Approval-time availability re-validation: the submit-time
      // check runs outside any transaction, so the stock it verified
      // can evaporate before approval (sold, swapped, settled).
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
        saleId: Number((swap as any).sale_id),
        customerId: Number(swap.customer_id),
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
        damageReason: String(swap.damage_reason || 'تالف / كسر أثناء التوزيع'),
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

      const priceDiff = evalResult.priceDifference;

      // INV-VAN-DAMAGED-SWAP-JOURNAL-QUARANTINE: the damaged qty must
      // NOT return to sellable van stock — it goes to the tenant's
      // damaged location. Fail closed when the tenant has none.
      const vanLocRow = await trxAny
        .selectFrom('stock_locations')
        .select(['branch_id'])
        .where('id', '=', vanLocationId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      const branchId = vanLocRow?.branch_id ? Number(vanLocRow.branch_id) : null;
      // P0-06 shared resolution: active damaged location on the
      // van's branch first, then any active central one, else
      // fail closed — never sellable van stock.
      const damagedLocationId = await requireDamagedLocationId(trxAny, tenantId, branchId, vanLocationId);

      // P1-07: conditional status flip BEFORE any stock moves —
      // only a still-pending row may be approved, atomically in
      // this transaction. Zero rows means another decision already
      // landed (409) and everything here rolls back.
      const flipped = await trxAny
        .updateTable('van_damaged_swaps')
        .set({
          status: 'approved',
          price_difference: priceDiff,
          approved_by_user_id: approvedByUserId,
          approved_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', swapId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending_approval')
        .returning(['id'])
        .executeTakeFirst();
      if (!flipped) {
        throw new AppError('طلب الاستبدال تمت معالجته بالفعل', 'SWAP_ALREADY_PROCESSED', 409);
      }

      // Deduct replacement stock from van
      await this.deps.moveVanStock(trx, {
        productId: replacementPid,
        delta: -replacementQty,
        locationId: vanLocationId,
        tenantId,
        accountId,
        userId: null,
        movementType: 'van_swap_out',
        note: `استبدال تالف فوري - صرف البديل (${replacementProdName})`,
        referenceType: 'van_sales_trip',
        referenceId: Number(swap.trip_id),
        skipGlobalUpdate: false,
        unitCost: Number(replacementProd.cost_price || 0),
      });

      // Receive damaged stock into the QUARANTINE (damaged) location —
      // never back into the van as sellable stock.
      await this.deps.moveVanStock(trx, {
        productId: damagedPid,
        delta: damagedQty,
        locationId: damagedLocationId,
        tenantId,
        accountId,
        userId: null,
        movementType: 'van_swap_damaged_in',
        note: `استبدال تالف فوري - استلام التالف (${damagedProdName}) إلى موقع التالف [${String(swap.damage_reason || 'كسر/تالف')}]`,
        referenceType: 'van_sales_trip',
        referenceId: Number(swap.trip_id),
        skipGlobalUpdate: false,
        unitCost: damagedUnitCost,
      });

      // If price difference exists and customer is specified, record difference in customer ledger
      if (priceDiff !== 0 && swap.customer_id) {
        const custRecord = await trxAny
          .selectFrom('customers')
          .select(['id', 'balance'])
          .where('id', '=', swap.customer_id)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        if (custRecord) {
          await applyCustomerSubledgerEntry(trx, {
            customerId: Number(swap.customer_id),
            // 'sale_credit' mislabels this row as a credit sale (trip
            // counters read sale_credit rows as sales); a swap price
            // adjustment is its own kind, and its GL mirror is the
            // 1130 leg of the van_damaged_swap journal below.
            entryType: 'swap_price_adjustment',
            amount: priceDiff,
            note: `فارق سعر استبدال تالف #${swapId}: ${replacementProdName} بدلاً من ${damagedProdName}`,
            referenceType: 'van_swap',
            referenceId: swapId,
            vanTripId: swap.trip_id,
            tenantId,
            accountId,
          });
        }
      }

      // The balanced GL journal for the whole swap — same transaction
      // as the stock moves, so a failure anywhere rolls everything
      // back together. The journal's 1130 leg mirrors the ledger row
      // above; with no customer there is no receivable leg to mirror.
      await this.deps.accountingPosting.postVanDamagedSwap(
        trx,
        swapId,
        {
          damagedQty,
          damagedUnitCost,
          replacementQty,
          replacementUnitCost: Number(replacementProd.cost_price || 0),
          priceDifference: priceDiff,
          customerId: swap.customer_id || null,
          branchId,
          locationId: vanLocationId,
          damagedLocationId,
          repId: swap.rep_id ? Number(swap.rep_id) : null,
        },
        systemAuth,
      );

      result = {
        ok: true,
        swapId,
        status: 'approved',
        damagedProductName: damagedProdName,
        replacementProductName: replacementProdName,
        damagedQty,
        replacementQty,
        priceDifference: priceDiff,
        messageAr: this.damagedSwapMessageAr(
          damagedQty,
          damagedProdName,
          replacementQty,
          replacementProdName,
          priceDiff,
        ),
      };
    });

    if (!result) throw new AppError('طلب الاستبدال غير موجود', 'SWAP_NOT_FOUND', 404);
    return result;
  }

  /**
   * Rejects a pending damaged swap with a reason. Moves nothing.
   */
  async rejectDamagedSwap(
    tenantId: string,
    swapId: number,
    rejectionReason: string,
    rejectedByUserId: number,
  ): Promise<{ ok: boolean; swapId: number; status: 'rejected' }> {
    // P1-07: rejection runs in a transaction with a row lock and a
    // conditional flip, exactly like approval — a request decided
    // by someone else in between can never be re-decided here.
    return this.deps.db.transaction().execute(async (trx) => {
      const trxAny = trx;
      const swap = await trxAny
        .selectFrom('van_damaged_swaps')
        .select(['id', 'status'])
        .where('id', '=', swapId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!swap) throw new AppError('طلب الاستبدال غير موجود', 'SWAP_NOT_FOUND', 404);
      if (swap.status !== 'pending_approval') {
        throw new AppError(`طلب الاستبدال تمت معالجته بالفعل بحالة (${swap.status})`, 'SWAP_ALREADY_PROCESSED', 409);
      }

      const flipped = await trxAny
        .updateTable('van_damaged_swaps')
        .set({
          status: 'rejected',
          rejected_reason: rejectionReason || 'تم الرفض بواسطة الإدارة',
          approved_by_user_id: rejectedByUserId,
          approved_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', swapId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending_approval')
        .returning(['id'])
        .executeTakeFirst();
      if (!flipped) {
        throw new AppError('طلب الاستبدال تمت معالجته بالفعل', 'SWAP_ALREADY_PROCESSED', 409);
      }

      return { ok: true, swapId, status: 'rejected' as const };
    });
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
