import { AppError } from '../../../../common/errors/app-error';
import { todayTenantDate } from '../../../../common/utils/tenant-timezone.util';
import { AUDIT_EVENT_CODES, type AuditService } from '../../../../core/audit/audit.service';
import { verifyVanPriceProof, type VanPriceProofScope } from '../van-trip-lifecycle/van-price-proof.helper';
import {
  vanBaseTierType,
  vanOfferLinePrice,
  vanTierBasePrice,
  type VanMoneyDigits,
  type VanOfferPicker,
  type VanPricingTier,
} from './van-line-unit-price.helper';
import { exactBaseQty } from '../../../../common/utils/unit-base-qty.util';

type ListPriceResolver = (
  ...args: any[]
) => Promise<{ effectivePrice: number; basePrice: number; appliedRule: string }>;

/**
 * An invoice made before the phone received a new price. When the price
 * the rep charged equals the one the server itself signed earlier for
 * this trip, an offline sale posts at the amount collected and records a
 * management alert (never a suspicion event); an online one is asked to
 * confirm again at the new price.
 */

export interface VanOldPriceContext {
  scope: VanPriceProofScope;
  rawProof: unknown;
  offlineCreatedAt: Date | string | null | undefined;
  now: Date;
  businessTimezone: string;
  customerType: string | null;
  isCreditSale: boolean;
  paymentTerms: 'cash' | 'credit';
  bookDigits: VanMoneyDigits;
  toBookMoney: (value: unknown) => number;
  pickOffer: VanOfferPicker;
  resolveListPrice: ListPriceResolver;
  /** The customer's assigned list, read only when a price differs. */
  assignedPriceListId: () => Promise<number | null>;
}

export interface VanEarlierPrice {
  unitPrice: number;
  baseUnitPrice: number;
  pricingTierType: VanPricingTier;
  unitOfferSavings: number;
  list: { basePrice: number; effectivePrice: number; appliedRule: string };
}

interface AcceptedLine {
  productId: number;
  productName: string;
  qty: number;
  oldUnitPrice: number;
  newUnitPrice: number;
}

export class VanOldPriceBook {
  private readonly proof;
  private readonly accepted: AcceptedLine[] = [];
  private readonly belowCost: string[] = [];
  private readonly belowMinimum: string[] = [];

  constructor(private readonly ctx: VanOldPriceContext) {
    this.proof = verifyVanPriceProof(ctx.scope, ctx.rawProof);
  }

  /** The unit price the phone held for this line, from the signed values. */
  async earlierPrice(productId: number, inputQty: number, multiplier: number): Promise<VanEarlierPrice | null> {
    const { ctx, proof } = this;
    const item = proof?.items.get(productId);
    if (!proof || !item) return null;

    const assigned = await ctx.assignedPriceListId();
    const listId = assigned && proof.header.listIds.includes(assigned) ? assigned : proof.header.defaultListId;
    if (listId != null && proof.list?.id !== listId) return null;
    const list = listId != null ? proof.list : null;

    const tierBase = vanTierBasePrice(
      {
        retail_price: item.baseRetailPrice,
        wholesale_price: item.wholesalePrice,
        half_wholesale_price: item.halfWholesalePrice,
        credit_price: item.creditPrice,
      },
      ctx.customerType,
      ctx.isCreditSale,
    );
    // Every value the engine would read is handed to it, so it queries nothing.
    const listPrice = await ctx.resolveListPrice(
      undefined as never,
      ctx.scope.tenantId,
      list
        ? { priceListId: list.id, defaultDiscountPercent: list.defaultDiscountPercent, name: '', type: list.type }
        : null,
      productId,
      exactBaseQty(inputQty, multiplier),
      tierBase,
      {
        paymentTerms: ctx.paymentTerms,
        prefetchedCreditPrice: item.creditPrice,
        prefetchedListItems: (list?.items ?? [])
          .filter((row) => row.productId === productId)
          .sort((a, b) => b.minQuantity - a.minQuantity)
          .map((row) => ({
            min_quantity: row.minQuantity,
            fixed_price: row.fixedPrice,
            discount_percent: row.discountPercent,
          })),
        categoryId: null,
        costPrice: 0,
      },
      ctx.bookDigits,
    );

    const listApplies = listPrice.appliedRule !== 'none';
    const effectiveBasePrice = listApplies ? listPrice.effectivePrice : tierBase;
    const baseUnitPrice = ctx.toBookMoney(effectiveBasePrice * multiplier);
    const instant = ctx.offlineCreatedAt ? new Date(ctx.offlineCreatedAt) : ctx.now;
    const todayIso = todayTenantDate(ctx.businessTimezone, instant);
    const offerRows = item.offers.map((row) => ({
      offer_type: row.offerType,
      value: row.value,
      min_qty: row.minQty,
      start_date: row.startDate,
      end_date: row.endDate,
      bogo_buy_qty: row.bogoBuyQty,
      bogo_get_qty: row.bogoGetQty,
      bogo_discount_percent: row.bogoDiscountPercent,
      happy_hour_start: row.happyHourStart,
      happy_hour_end: row.happyHourEnd,
      days_of_week: row.daysOfWeek,
    }));
    const offer = listApplies
      ? null
      : vanOfferLinePrice({
          offer: ctx.pickOffer(
            offerRows,
            todayIso,
            inputQty,
            baseUnitPrice,
            instant,
            ctx.bookDigits,
            ctx.businessTimezone,
          ),
          inputQty,
          multiplier,
          effectiveBasePrice,
          toBookMoney: ctx.toBookMoney,
        });

    return {
      unitPrice: offer ? offer.unitPrice : baseUnitPrice,
      baseUnitPrice,
      pricingTierType: offer?.offerApplied ? 'offer' : vanBaseTierType(ctx.customerType, ctx.isCreditSale),
      unitOfferSavings: offer?.unitOfferSavings ?? 0,
      list: listPrice,
    };
  }

  /**
   * The earlier price this line posts at, or null to judge it against the
   * current price exactly as before. Only a gap outside the 0.05 band, in
   * either direction, looks at the proof.
   */
  async accept(line: {
    productId: number;
    productName: string;
    inputQty: number;
    multiplier: number;
    clientUnitPrice: unknown;
    currentUnitPrice: number;
  }): Promise<VanEarlierPrice | null> {
    if (!this.proof || line.clientUnitPrice == null) return null;
    const client = this.ctx.toBookMoney(line.clientUnitPrice);
    if (Math.abs(client - line.currentUnitPrice) <= 0.05) return null;
    const earlier = await this.earlierPrice(line.productId, line.inputQty, line.multiplier);
    if (!earlier || Math.abs(client - earlier.unitPrice) > 0.05) return null;

    if (!this.ctx.offlineCreatedAt) {
      if (client > line.currentUnitPrice) return null;
      throw new AppError('تم تحديث الأسعار، راجع الفاتورة بالسعر الجديد ثم أكدها', 'VAN_PRICES_UPDATED', 409);
    }
    this.accepted.push({
      productId: line.productId,
      productName: line.productName,
      qty: line.inputQty,
      oldUnitPrice: client,
      newUnitPrice: line.currentUnitPrice,
    });
    return earlier;
  }

  /** Alert notes on each accepted line's final net, after any invoice discount share. */
  noteBelowCurrent(
    lines: Array<{
      soldAtEarlierPrice: boolean;
      productName: string;
      costLineTotal: number;
      currentMinLineTotal: number;
    }>,
    allocations: Array<{ netLineTotal: number }> | null,
    saleItems: Array<{ line_total?: unknown }>,
  ) {
    lines.forEach((line, index) => {
      if (!line.soldAtEarlierPrice) return;
      const net = allocations ? allocations[index].netLineTotal : Number(saleItems[index].line_total || 0);
      if (net + 0.001 < line.costLineTotal) this.belowCost.push(line.productName);
      if (net + 0.001 < line.currentMinLineTotal) this.belowMinimum.push(line.productName);
    });
  }

  /** One row per invoice, on the sale's own transaction. */
  async recordAlert(
    audit: AuditService,
    executor: unknown,
    actor: Parameters<AuditService['logWithExecutor']>[3],
    sale: { repName: string; customerName: string; docNo: string },
  ): Promise<void> {
    if (!this.accepted.length || !this.proof || typeof audit?.logWithExecutor !== 'function') return;
    const totalDifference = this.ctx.toBookMoney(
      this.accepted.reduce((sum, line) => sum + (line.oldUnitPrice - line.newUnitPrice) * line.qty, 0),
    );
    await audit.logWithExecutor(
      executor as never,
      'بيع أوفلاين بسعر قديم قبل التحديث',
      JSON.stringify({
        repId: this.ctx.scope.repId,
        repName: sale.repName,
        customerName: sale.customerName,
        docNo: sale.docNo,
        saleTime: this.ctx.offlineCreatedAt,
        pricesIssuedAt: this.proof.header.issuedAt,
        priceVersion: this.proof.header.priceVersion,
        lines: this.accepted,
        totalDifference,
        ...(this.belowCost.length ? { belowCurrentCost: this.belowCost } : {}),
        ...(this.belowMinimum.length ? { belowCurrentMinimum: this.belowMinimum } : {}),
      }),
      actor,
      { eventCode: AUDIT_EVENT_CODES.VAN_OFFLINE_OLD_PRICE_SALE },
    );
  }
}
