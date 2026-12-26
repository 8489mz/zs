/**
 * The van sale writer's tier base and offer arithmetic, shared by the
 * current price and by the earlier signed price, so the two can never
 * compute differently. The engines are handed in by the writer, which
 * already imports them: these helpers add no edge to other modules.
 */

export type VanMoneyDigits = 0 | 1 | 2 | 3;
export type VanOfferPicker = (
  offers: any[],
  todayIso: string,
  qty: number,
  basePrice: number,
  now: Date,
  digits: any,
  businessTimezone?: string,
) => any;

export interface VanTierPrices {
  retail_price?: unknown;
  wholesale_price?: unknown;
  half_wholesale_price?: unknown;
  credit_price?: unknown;
}

export type VanPricingTier = 'cash' | 'credit' | 'offer' | 'bonus' | 'wholesale' | 'half_wholesale';

const set = (value: unknown) => value != null && Number(value) > 0;

export function vanTierBasePrice(prod: VanTierPrices, customerType: string | null, isCreditSale: boolean): number {
  if (customerType === 'wholesale' && set(prod.wholesale_price)) return Number(prod.wholesale_price);
  if (customerType === 'half_wholesale') {
    if (set(prod.half_wholesale_price)) return Number(prod.half_wholesale_price);
    return set(prod.wholesale_price) ? Number(prod.wholesale_price) : Number(prod.retail_price || 0);
  }
  return isCreditSale && set(prod.credit_price) ? Number(prod.credit_price) : Number(prod.retail_price || 0);
}

export function vanBaseTierType(customerType: string | null, isCreditSale: boolean): VanPricingTier {
  if (customerType === 'wholesale' || customerType === 'half_wholesale') return customerType;
  return isCreditSale ? 'credit' : 'cash';
}

export interface VanOfferLinePrice {
  unitPrice: number;
  offerApplied: boolean;
  unitOfferSavings: number;
  /** Set only when a bogo offer completed at least one cycle. */
  freeUnits: number | null;
}

export function vanOfferLinePrice(params: {
  /** The winner of the shared POS selector, or null. */
  offer: any;
  inputQty: number;
  multiplier: number;
  effectiveBasePrice: number;
  toBookMoney: (value: unknown) => number;
}): VanOfferLinePrice {
  const { offer, inputQty, multiplier, effectiveBasePrice, toBookMoney } = params;
  const baseUnitPrice = toBookMoney(effectiveBasePrice * multiplier);
  const plain: VanOfferLinePrice = {
    unitPrice: baseUnitPrice,
    offerApplied: false,
    unitOfferSavings: 0,
    freeUnits: null,
  };
  const applied = (unitPrice: number, freeUnits: number | null = null): VanOfferLinePrice => ({
    unitPrice,
    offerApplied: true,
    unitOfferSavings: Math.max(0, toBookMoney(baseUnitPrice - unitPrice)),
    freeUnits,
  });
  if (!offer) return plain;

  const offerVal = Number(offer.value || 0);
  if (offer.offer_type === 'percent' && offerVal > 0) {
    const discountedBase = Math.max(0, toBookMoney(effectiveBasePrice * (1 - offerVal / 100)));
    return applied(toBookMoney(discountedBase * multiplier));
  }
  if (offer.offer_type === 'fixed' && offerVal > 0) {
    const discountedBase = Math.max(0, toBookMoney(effectiveBasePrice - offerVal));
    return applied(toBookMoney(discountedBase * multiplier));
  }
  if (offer.offer_type === 'price' && offerVal > 0) return applied(toBookMoney(offerVal * multiplier));
  if (offer.offer_type === 'bundle' && offerVal > 0) {
    const minQ = Math.max(1, Number(offer.min_qty || 1));
    const bundleTotal = Math.floor(inputQty / minQ) * offerVal + (inputQty % minQ) * effectiveBasePrice;
    return applied(toBookMoney((bundleTotal / inputQty) * multiplier));
  }
  if (offer.offer_type === 'bogo') {
    const buyQ = Math.max(1, Number(offer.bogo_buy_qty || 1));
    const getQ = Math.max(1, Number(offer.bogo_get_qty || 1));
    const discPct = Math.min(100, Math.max(0, Number(offer.bogo_discount_percent ?? (offerVal || 100))));
    const cycle = buyQ + getQ;
    if (inputQty >= cycle) {
      const freeUnits = Math.floor(inputQty / cycle) * getQ + Math.max(0, (inputQty % cycle) - buyQ);
      const discAmt = freeUnits * effectiveBasePrice * (discPct / 100);
      const netTot = Math.max(0, inputQty * effectiveBasePrice - discAmt);
      return applied(toBookMoney((netTot / inputQty) * multiplier), freeUnits);
    }
  }
  return plain;
}
