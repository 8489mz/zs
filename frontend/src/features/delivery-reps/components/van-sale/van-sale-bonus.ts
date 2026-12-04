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
