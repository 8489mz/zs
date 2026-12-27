/*
 * How a price-list preview lands on a cart line. Pure, and the mirror of
 * the server's rule: on the retail tier the list price and a public offer
 * never stack, the lower one wins; other tiers ignore offers.
 */
import { roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import type { Product } from '@/types/domain';
import type { PosItem } from '@/features/pos/types/pos.types';
import { getApplicableOffer } from '@/features/pos/lib/pos-domain/pos-domain-offers';
import {
  getOfferDisplayName,
  getProductPrice,
  getTierUnitPrice,
  repriceCartLine,
} from '@/features/pos/lib/pos-domain/pos-domain-pricing';

export interface PriceListPreview {
  priceListId: number | null;
  appliedRule: string;
  /** Per base piece. */
  effectivePrice: number;
}

export function applyPriceListPreview(
  item: PosItem,
  product: Product | undefined,
  preview: PriceListPreview | null,
  digits: MoneyDigits,
): PosItem {
  if (!product) return item;
  const multiplier = Number(item.unitMultiplier || 1) > 0 ? Number(item.unitMultiplier || 1) : 1;
  if (!preview || preview.priceListId == null || preview.appliedRule === 'none') {
    if (item.priceListAppliedPrice == null) return item;
    return {
      ...repriceCartLine(item, product, item.qty, digits),
      priceListAppliedPrice: undefined,
    };
  }
  const listPrice = roundMoneyValue(Number(preview.effectivePrice) * multiplier, digits);
  const catalogPrice = getTierUnitPrice(product, item.priceType, multiplier, digits);
  const offerPrice = getProductPrice(product, item.priceType, item.qty, multiplier, digits);
  const offerWins = item.priceType === 'retail' && offerPrice < catalogPrice && offerPrice <= listPrice;
  const offer = offerWins
    ? getApplicableOffer(product, item.priceType, item.qty, new Date(), multiplier, digits)
    : null;
  const next: PosItem = {
    ...item,
    price: offerWins ? offerPrice : listPrice,
    priceListAppliedPrice: offerWins ? undefined : listPrice,
    originalPrice: catalogPrice,
    offerDiscount: offerWins ? roundMoneyValue(Math.max(0, catalogPrice - offerPrice), digits) : 0,
    offerName: offer ? getOfferDisplayName(offer) : undefined,
  };
  const unchanged =
    Math.abs(Number(item.price) - next.price) <= 0.0001 &&
    item.priceListAppliedPrice === next.priceListAppliedPrice &&
    item.offerName === next.offerName &&
    Number(item.offerDiscount || 0) === Number(next.offerDiscount || 0);
  return unchanged ? item : next;
}
