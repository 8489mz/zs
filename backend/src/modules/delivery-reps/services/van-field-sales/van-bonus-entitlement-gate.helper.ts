import { AppError } from '../../../../common/errors/app-error';
import { isOfferActive } from '../../../sales/helpers/sales-write.helper';
import type { RecordVanSuspicionParams } from '../van-fraud-radar.service';
import { exactBaseQty } from '../../../../common/utils/unit-base-qty.util';

/*
 * BOGO bonus-entitlement gate (Package 2, P0-08), extracted verbatim
 * from ExecuteFieldSaleInternalSlice (file-size guard). Behaviour
 * unchanged: the sale slice records each line here while pricing,
 * then asserts entitlement after its item loop, inside the same
 * transaction, so a refusal still rolls the whole sale back.
 */
export class VanBonusEntitlementGate {
  constructor(private readonly toBookMoney: (value: unknown) => number) {}

  // P0-08 (bonus entitlement from PAID qty only): per-product
  // aggregates for the posting gate after the loop. paidBaseQty is
  // base units on non-bonus lines; bonusBaseQty is base units on
  // bonus lines; freeInsideBaseQty is base units already granted
  // INSIDE a paid line by the averaged BOGO pricing below (the
  // line qty includes its free units, priced in). The gate must
  // run after the loop: a bonus line can precede its paid line,
  // and whether the paid line was BOGO-averaged is only known
  // once it is priced. A refusal there rolls the whole sale
  // transaction back, stock moves included.
  private readonly bonusGateByProduct = new Map<
    number,
    {
      productName: string;
      paidBaseQty: number;
      bonusBaseQty: number;
      freeInsideBaseQty: number;
      bonusAttemptedValue: number;
      bonusEnabled: boolean;
    }
  >();
  private bonusGateAgg(pid: number, productName: string) {
    let agg = this.bonusGateByProduct.get(pid);
    if (!agg) {
      agg = {
        productName,
        paidBaseQty: 0,
        bonusBaseQty: 0,
        freeInsideBaseQty: 0,
        bonusAttemptedValue: 0,
        bonusEnabled: false,
      };
      this.bonusGateByProduct.set(pid, agg);
    }
    return agg;
  }

  recordLine(
    pid: number,
    productName: string,
    isBonus: boolean,
    baseQty: number,
    attemptedValueIncrement: number,
    bonusEnabled = false,
  ): void {
    // P0-08: record this line in the bonus-entitlement aggregates;
    // the gate itself runs after the loop (see bonusGateByProduct).
    // Before this, the gate only checked that SOME active BOGO
    // existed (or a PIN), never the entitled quantity: paid 3 on
    // buy-2-get-1 plus a bonus line of 5 posted in full.
    const agg = this.bonusGateAgg(pid, productName);
    // Per-item bonus permission from the product dashboard toggle:
    // a bonus line on a non-enabled item refuses in assertEntitlement
    // even when a BOGO promotion would entitle the quantity.
    agg.bonusEnabled = bonusEnabled;
    if (isBonus) {
      agg.bonusBaseQty = Number((agg.bonusBaseQty + baseQty).toFixed(4));
      agg.bonusAttemptedValue = this.toBookMoney(agg.bonusAttemptedValue + attemptedValueIncrement);
    } else {
      agg.paidBaseQty = Number((agg.paidBaseQty + baseQty).toFixed(4));
    }
  }

  recordFreeInside(pid: number, productName: string, freeUnits: number, multiplier: number): void {
    // P0-08 double-dip accounting: these free units are
    // already granted inside this paid line's qty, so the
    // post-loop gate subtracts them from both the true
    // paid qty and the total entitlement. Recorded for
    // any averaged BOGO (a partial-discount winner's
    // units are not fully free, so subtracting them is
    // the conservative side: a separate fully-free bonus
    // line then refuses).
    const agg = this.bonusGateAgg(pid, productName);
    agg.freeInsideBaseQty = Number((agg.freeInsideBaseQty + exactBaseQty(freeUnits, multiplier)).toFixed(4));
  }

  async assertEntitlement(params: {
    offersByProduct: Map<number, any[]>;
    offerTodayIso: string;
    saleNow: Date;
    businessTimezone: string;
    recordSuspicionEvent: (params: RecordVanSuspicionParams) => Promise<void>;
    tenantId: string;
    accountId: string;
    repId: number;
    tripId: number;
    customerId: number | null;
    customerName: string;
  }): Promise<void> {
    // P0-08 posting gate: bonus qty entitlement comes from PAID qty
    // only, never from the line total (paid + bonus), so there is
    // no bonus on bonus. Per product, entitlement is the max over
    // active BOGO offers of floor(truePaidQty / buyQty) * getQty,
    // minus free units already granted inside an averaged paid
    // line, where truePaidQty excludes those same inside units
    // (the averaged line's qty includes them). Example buy-2-get-1:
    // paid line 2 (full price, no averaging below the 3-cycle) +
    // bonus 1 posts; paid line 3 (averaged to 2/3 price, 1 free
    // inside) + any bonus line is double-dip and refuses; paid
    // line 8 (2 free inside, true paid 6, entitlement 3) + bonus 1
    // posts (9 units, 6 paid — the cycle formula's own result).
    // Only a 100%-discount BOGO entitles a fully-free bonus line;
    // a partial-discount BOGO (e.g. second unit half price) never
    // does. Owner decision 2026-12-23: no PIN bypass — free goods
    // only via a manager-defined promotion. Quantities are base units
    // (line qty x unit multiplier) on both sides.
    {
      for (const [pid, agg] of this.bonusGateByProduct) {
        if (agg.bonusBaseQty <= 0) continue;
        if (!agg.bonusEnabled) {
          await params.recordSuspicionEvent({
            tenantId: params.tenantId,
            accountId: params.accountId,
            repId: params.repId,
            tripId: params.tripId,
            customerId: params.customerId,
            customerName: params.customerName,
            eventCode: 'VAN_SUSPICION_UNAUTHORIZED_BONUS',
            wasBlocked: true,
            severity: 'high',
            titleAr: 'محاولة صرف بونص لصنف غير مفعّل له البونص',
            detailsAr: `حاول المندوب صرف ${agg.bonusBaseQty} من الصنف "${agg.productName}" كبونص مجاني بقيمة ${agg.bonusAttemptedValue} ج.م والصنف غير مفعّل له البونص من الإدارة.`,
            attemptedAmount: agg.bonusAttemptedValue,
          });
          throw new AppError(
            `البونص المجاني غير مفعّل للصنف "${agg.productName}"؛ يرجى إزالة البونص أو تفعيله من بيانات الصنف بالإدارة.`,
            'BONUS_NOT_ENABLED_FOR_ITEM',
            403,
          );
        }
        const activeBogoOffers = (params.offersByProduct.get(pid) || []).filter(
          (o: any) =>
            o.offer_type === 'bogo' && isOfferActive(o, params.offerTodayIso, params.saleNow, params.businessTimezone),
        );
        let entitlement = 0;
        for (const offer of activeBogoOffers) {
          const discPct = Math.min(
            100,
            Math.max(0, Number(offer.bogo_discount_percent ?? (Number(offer.value || 0) || 100))),
          );
          if (discPct < 100) continue;
          const buyQ = Math.max(1, Number(offer.bogo_buy_qty || 1));
          const getQ = Math.max(1, Number(offer.bogo_get_qty || 1));
          const truePaidQty = Math.max(0, agg.paidBaseQty - agg.freeInsideBaseQty);
          const totalEntitlement = Math.floor((truePaidQty + 1e-9) / buyQ) * getQ;
          entitlement = Math.max(entitlement, Math.max(0, totalEntitlement - agg.freeInsideBaseQty));
        }
        if (agg.bonusBaseQty <= entitlement + 1e-9) continue;
        await params.recordSuspicionEvent({
          tenantId: params.tenantId,
          accountId: params.accountId,
          repId: params.repId,
          tripId: params.tripId,
          customerId: params.customerId,
          customerName: params.customerName,
          eventCode: 'VAN_SUSPICION_UNAUTHORIZED_BONUS',
          wasBlocked: true,
          severity: 'high',
          titleAr: 'محاولة صرف بونص عيني مجاني بدون عرض ترويجي مفعّل',
          detailsAr: `حاول المندوب صرف ${agg.bonusBaseQty} من الصنف "${agg.productName}" كبونص مجاني بقيمة ${agg.bonusAttemptedValue} ج.م بينما المستحق من الكمية المدفوعة ${entitlement} فقط.`,
          attemptedAmount: agg.bonusAttemptedValue,
        });
        if (activeBogoOffers.length === 0) {
          throw new AppError(
            `لا يُسمح بالبونص المجاني للصنف "${agg.productName}" إلا ضمن عرض ترويجي (BOGO) مفعّل من الإدارة؛ يرجى إزالة البونص أو تفعيل العرض.`,
            'BONUS_REQUIRES_BOGO_PROMOTION',
            403,
          );
        }
        throw new AppError(
          `كمية البونص المجاني للصنف "${agg.productName}" (${agg.bonusBaseQty}) تتجاوز الحد المستحق (${entitlement}) وفق العرض الترويجي؛ يرجى تخفيض كمية البونص.`,
          'BONUS_EXCEEDS_BOGO_ENTITLEMENT',
          403,
        );
      }
    }
  }
}
