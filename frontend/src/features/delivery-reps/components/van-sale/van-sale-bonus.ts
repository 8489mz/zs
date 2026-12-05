// Pure bonus helpers for the van-sale cart (INV-VAN-BONUS-PRICE-RESTORE).
//
// The bug: toggling a cart line to bonus and back restored
// `originalPrice || unitPrice`, but originalPrice is set only when an
// active offer discount exists — so an ordinary item (no offer) came
// back at 0, a free item the rep never meant to give. The fix stores
// the charged price on toggle-on and restores exactly that on
// toggle-off, recomputing the tier price only when nothing was stored.
// The frontend was promotion-blind too: it forced a supervisor PIN for
// every bonus line even when the cart promotion evaluation showed an
// active BOGO, while the server already waives the PIN in that case —
// hasActiveBogoPromotion is the frontend half of that waiver. The
// backend inference (unitPrice === 0 means bonus) is untouched.

export interface BonusPricedLine {
  isBonus?: boolean;
  unitPrice: number;
  originalPrice?: number;
  priceBeforeBonus?: number;
  bonusReason?: string;
}

// Restore chain for a line toggled off bonus: the exact charged price
// stored at toggle-on wins; without it, the recomputed tier/list price
// (the price the customer would pay now); without either, the legacy
// originalPrice fallback; nothing usable keeps the current unitPrice.
export function resolveBonusRestorePrice(input: {
  priceBeforeBonus?: number;
  recomputedPrice?: number;
  originalPrice?: number;
  unitPrice: number;
}): number {
  const stored = Number(input.priceBeforeBonus);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const recomputed = Number(input.recomputedPrice);
  if (Number.isFinite(recomputed) && recomputed > 0) return recomputed;
  const original = Number(input.originalPrice);
  if (Number.isFinite(original) && original > 0) return original;
  return Number(input.unitPrice) || 0;
}

// The toggle transition itself: toggle-on stores the charged price and
// zeroes the line; toggle-off restores it through the chain above and
// clears the stored field so a later toggle stores a fresh price.
// recomputedUnitPrice is the caller's tier-price recompute for the
// line's current qty/unit, used only when nothing was stored.
export function toggleBonusLine<T extends BonusPricedLine>(
  line: T,
  recomputedUnitPrice?: number,
): T & BonusPricedLine {
  if (!line.isBonus) {
    return {
      ...line,
      isBonus: true,
      bonusReason: 'بونص ترويجي ميداني',
      priceBeforeBonus: line.unitPrice,
      unitPrice: 0,
    };
  }
  return {
    ...line,
    isBonus: false,
    bonusReason: undefined,
    priceBeforeBonus: undefined,
    unitPrice: resolveBonusRestorePrice({
      priceBeforeBonus: line.priceBeforeBonus,
      recomputedPrice: recomputedUnitPrice,
      originalPrice: line.originalPrice,
      unitPrice: line.unitPrice,
    }),
  };
}

// A qty/unit change while the line is bonus must keep the stored
// pre-bonus price honest — otherwise toggle-off restores the price of
// the old unit. Non-bonus lines pass through untouched.
export function refreshStoredBonusPrice<T extends BonusPricedLine>(
  line: T,
  recomputedUnitPrice: number,
): T {
  if (!line.isBonus) return line;
  const next = Number(recomputedUnitPrice);
  if (!Number.isFinite(next) || next <= 0) return line;
  if (next === line.priceBeforeBonus) return line;
  return { ...line, priceBeforeBonus: next };
}

// The cart promotion evaluation shows an active BOGO exactly when an
// applied promotion actually grants free bonus items — a discount-only
// promotion never waives the bonus PIN, and a missing evaluation never
// waives (fail closed: the PIN is still demanded).
export function hasActiveBogoPromotion(
  appliedPromotions:
    | ReadonlyArray<{
        promoId?: number;
        promoName?: string;
        promoType?: string;
        applyType?: string;
        bonusItems?: ReadonlyArray<unknown>;
      }>
    | null
    | undefined,
): boolean {
  if (!appliedPromotions) return false;
  return appliedPromotions.some(
    (p) => p.applyType === 'free_bonus' && Array.isArray(p.bonusItems) && p.bonusItems.length > 0,
  );
}

// Round 10 P2-5: the promotion banner lingered after the bonus was
// removed/toggled off. The evaluation state was cleared only when the
// cart emptied; otherwise a re-evaluation either legitimately
// re-returned the still-qualifying BOGO (the charged lines still meet
// the threshold) or failed and kept the stale state. Nothing tied
// banner visibility to a bonus line actually being in the cart.
//
// The fix derives visibility from the CURRENT cart: a product whose
// bonus line was toggled off or removed is "dismissed" for this cart,
// and its free-bonus offer (banner line + insert action) is hidden
// even when a re-evaluation returns it again. Before any bonus is
// inserted nothing is dismissed, so the offer still shows. Discount
// promotions are untouched — re-evaluation keeps driving them — and
// putting the bonus back, emptying the cart, or switching customer
// clears the dismissal.

export interface PromoEvaluationLike {
  appliedPromotions: any[];
  bonusItemsToAdd: any[];
  totalPromotionalDiscount: number;
  upsellNudges: any[];
  [key: string]: any;
}

export interface BonusCartLineLike {
  productId: number;
  isBonus?: boolean;
}

// Which products count as dismissed after a cart change: every product
// that WAS a bonus line and no longer is (toggled off or removed),
// plus earlier dismissals — minus anything that is a bonus line again.
// An empty cart resets all dismissals so the next sale sees offers.
export function resolveDismissedBonusProductIds(input: {
  previousBonusProductIds: readonly number[];
  cart: readonly BonusCartLineLike[];
  dismissedBonusProductIds: readonly number[];
}): number[] {
  if (input.cart.length === 0) return [];
  const currentBonus = new Set(
    input.cart.filter((c) => c.isBonus).map((c) => c.productId),
  );
  const next: number[] = [];
  for (const productId of [
    ...input.dismissedBonusProductIds,
    ...input.previousBonusProductIds,
  ]) {
    if (!currentBonus.has(productId) && !next.includes(productId)) {
      next.push(productId);
    }
  }
  return next;
}

// The evaluation as it may be shown for the current cart. Returns the
// evaluation unchanged when nothing is dismissed and no offered bonus
// is already in the cart; otherwise drops dismissed free-bonus offers
// and already-inserted bonus items, keeping discount promotions, the
// promotional discount total and upsell nudges. When nothing visible
// remains the result is null, so callers clear the banner state
// instead of keeping a stale evaluation around.
export function deriveVisiblePromoEvaluation<T extends PromoEvaluationLike>(
  evaluation: T | null | undefined,
  cart: readonly BonusCartLineLike[],
  dismissedBonusProductIds: readonly number[],
): T | null {
  if (!evaluation) return null;
  const bonusInCart = new Set(cart.filter((c) => c.isBonus).map((c) => c.productId));
  const dismissed = new Set(
    dismissedBonusProductIds.filter((productId) => !bonusInCart.has(productId)),
  );
  const bonusItemsToAdd = (evaluation.bonusItemsToAdd || []).filter(
    (b: any) => !dismissed.has(b?.productId) && !bonusInCart.has(b?.productId),
  );
  const appliedPromotions = (evaluation.appliedPromotions || []).flatMap((p: any) => {
    if (p?.applyType !== 'free_bonus' || dismissed.size === 0) return [p];
    const bonusItems = Array.isArray(p.bonusItems) ? p.bonusItems : [];
    const remainingBonusItems = bonusItems.filter((b: any) => !dismissed.has(b?.productId));
    // A free-bonus offer whose every bonus product was dismissed is
    // gone from the banner, unless it also carries a real discount.
    if (bonusItems.length > 0 && remainingBonusItems.length === 0 && !(Number(p.discountAmount) > 0)) {
      return [];
    }
    return remainingBonusItems.length === bonusItems.length
      ? [p]
      : [{ ...p, bonusItems: remainingBonusItems }];
  });
  const unchanged =
    bonusItemsToAdd.length === (evaluation.bonusItemsToAdd || []).length &&
    appliedPromotions.length === (evaluation.appliedPromotions || []).length &&
    appliedPromotions.every((p: any, idx: number) => p === evaluation.appliedPromotions[idx]);
  if (unchanged) return evaluation;
  const upsellNudges = evaluation.upsellNudges || [];
  if (
    appliedPromotions.length === 0 &&
    bonusItemsToAdd.length === 0 &&
    upsellNudges.length === 0 &&
    !(Number(evaluation.totalPromotionalDiscount) > 0)
  ) {
    return null;
  }
  return { ...evaluation, appliedPromotions, bonusItemsToAdd };
}
