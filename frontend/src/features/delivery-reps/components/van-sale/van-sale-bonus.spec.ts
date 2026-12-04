/*
 * New file: frontend/src/features/delivery-reps/components/van-sale/van-sale-bonus.spec.ts
 *
 * WHAT THIS PINS (INV-VAN-BONUS-PRICE-RESTORE, Round 9 P1 #9, WC3 bonus
 * price-restore): toggling a cart line to bonus and back destroyed its
 * price. The toggle-off restored `originalPrice || unitPrice`, but
 * originalPrice is set only when an active offer discount exists, so an
 * ordinary item came back at 0 — a free item the rep never meant to give.
 * The frontend was promotion-blind too: it forced a supervisor PIN for
 * every bonus line even when the cart promotion evaluation showed an
 * active BOGO, while the server already waives the PIN in that case.
 *
 * WHAT IS DRIVEN (pure helpers, no rendering): the production helpers in
 * van-sale-bonus.ts — the restore-price chain, the toggle transition and
 * the BOGO detector the checkout modal's PIN gate reads.
 * - resolveBonusRestorePrice: the stored pre-bonus price wins; without
 *   it the recomputed tier price wins; without either, the legacy
 *   originalPrice is the last resort; nothing usable keeps the current
 *   unitPrice.
 * - toggleBonusLine: toggle-on stores the charged price and zeroes the
 *   line; toggle-off restores it and clears the stored field.
 * - refreshStoredBonusPrice: a qty/unit change while the line is bonus
 *   refreshes the stored price so the restore stays honest.
 * - hasActiveBogoPromotion: only an applied promotion that actually
 *   grants free bonus items counts — a discount promo does not waive
 *   the PIN, and a missing evaluation never waives (fail closed).
 *
 * RED (pre-fix the module does not exist, so this spec fails to import;
 * the modal and tab cases below fail the same way): the helpers are new,
 * and the checkout modal ignored any BOGO signal — a bonus line with no
 * PIN was always blocked.
 */
import { describe, expect, it } from 'vitest';
import {
  hasActiveBogoPromotion,
  refreshStoredBonusPrice,
  resolveBonusRestorePrice,
  toggleBonusLine,
} from './van-sale-bonus';

describe('resolveBonusRestorePrice', () => {
  it('case 1: an ordinary item with no offer restores its stored pre-bonus price, not 0', () => {
    expect(
      resolveBonusRestorePrice({ priceBeforeBonus: 860, originalPrice: undefined, unitPrice: 0 }),
    ).toBe(860);
  });

  it('case 2: the stored price wins over a different recomputed price', () => {
    expect(
      resolveBonusRestorePrice({
        priceBeforeBonus: 860,
        recomputedPrice: 800,
        originalPrice: undefined,
        unitPrice: 0,
      }),
    ).toBe(860);
  });

  it('case 3: a missing stored price falls back to the recomputed tier price', () => {
    expect(
      resolveBonusRestorePrice({ priceBeforeBonus: undefined, recomputedPrice: 430, unitPrice: 0 }),
    ).toBe(430);
  });

  it('case 4: a stored 0 (toggled on while already free) falls back to the recompute', () => {
    expect(
      resolveBonusRestorePrice({ priceBeforeBonus: 0, recomputedPrice: 215, unitPrice: 0 }),
    ).toBe(215);
  });

  it('case 5: with no stored price and no recompute, the legacy originalPrice is the last resort', () => {
    expect(
      resolveBonusRestorePrice({
        priceBeforeBonus: undefined,
        recomputedPrice: undefined,
        originalPrice: 900,
        unitPrice: 0,
      }),
    ).toBe(900);
  });

  it('case 6: nothing usable keeps the current unitPrice', () => {
    expect(
      resolveBonusRestorePrice({
        priceBeforeBonus: undefined,
        recomputedPrice: undefined,
        originalPrice: undefined,
        unitPrice: 0,
      }),
    ).toBe(0);
  });
});

describe('toggleBonusLine', () => {
  it('case 7: toggle-on stores the charged price and zeroes the line', () => {
    const next = toggleBonusLine({ unitPrice: 860, originalPrice: undefined, isBonus: false });
    expect(next.isBonus).toBe(true);
    expect(next.unitPrice).toBe(0);
    expect(next.priceBeforeBonus).toBe(860);
    expect(next.bonusReason).toBe('بونص ترويجي ميداني');
  });

  it('case 8: toggle-off restores the stored price and clears the stored field', () => {
    const next = toggleBonusLine(
      { unitPrice: 0, originalPrice: undefined, isBonus: true, priceBeforeBonus: 860 },
      860,
    );
    expect(next.isBonus).toBe(false);
    expect(next.unitPrice).toBe(860);
    expect(next.priceBeforeBonus).toBeUndefined();
    expect(next.bonusReason).toBeUndefined();
  });

  it('case 9: toggle-off with no stored price restores the recomputed price', () => {
    const next = toggleBonusLine(
      { unitPrice: 0, originalPrice: undefined, isBonus: true, priceBeforeBonus: undefined },
      430,
    );
    expect(next.isBonus).toBe(false);
    expect(next.unitPrice).toBe(430);
  });

  it('case 10: toggle-off with no stored price and no recompute keeps the legacy originalPrice fallback', () => {
    const next = toggleBonusLine(
      { unitPrice: 0, originalPrice: 900, isBonus: true, priceBeforeBonus: undefined },
      undefined,
    );
    expect(next.isBonus).toBe(false);
    expect(next.unitPrice).toBe(900);
  });

  it('case 11: toggle-on keeps the offer originalPrice untouched and stores the discounted charged price', () => {
    const next = toggleBonusLine({ unitPrice: 720, originalPrice: 900, isBonus: false });
    expect(next.isBonus).toBe(true);
    expect(next.unitPrice).toBe(0);
    expect(next.priceBeforeBonus).toBe(720);
    expect(next.originalPrice).toBe(900);
  });
});

describe('refreshStoredBonusPrice', () => {
  it('case 12: a bonus line refreshes its stored price to the recomputed one', () => {
    const next = refreshStoredBonusPrice(
      { unitPrice: 0, isBonus: true, priceBeforeBonus: 860 },
      800,
    );
    expect(next.priceBeforeBonus).toBe(800);
    expect(next.unitPrice).toBe(0);
  });

  it('case 13: a non-bonus line is returned untouched', () => {
    const line = { unitPrice: 860, isBonus: false, priceBeforeBonus: undefined };
    expect(refreshStoredBonusPrice(line, 800)).toBe(line);
  });

  it('case 14: a non-positive recompute leaves the stored price alone', () => {
    const next = refreshStoredBonusPrice(
      { unitPrice: 0, isBonus: true, priceBeforeBonus: 860 },
      0,
    );
    expect(next.priceBeforeBonus).toBe(860);
  });
});

describe('hasActiveBogoPromotion', () => {
  const freeBonus = (productId: number) => ({
    promoId: 1,
    promoName: 'اشتري 2 واحصل على 1 مجاناً',
    promoType: 'mix_and_match',
    applyType: 'free_bonus',
    bonusItems: [{ productId, bonusQty: 1 }],
  });

  it('case 15: an applied free-bonus promotion with bonus items counts as an active BOGO', () => {
    expect(hasActiveBogoPromotion([freeBonus(5)])).toBe(true);
  });

  it('case 16: an applied free-bonus promotion with no bonus items does not count', () => {
    expect(hasActiveBogoPromotion([{ ...freeBonus(5), bonusItems: [] }])).toBe(false);
  });

  it('case 17: an applied discount promotion does not waive the bonus PIN', () => {
    expect(
      hasActiveBogoPromotion([
        {
          promoId: 2,
          promoName: 'خصم 10%',
          promoType: 'invoice_threshold',
          applyType: 'discount_percent',
          bonusItems: [],
        },
      ]),
    ).toBe(false);
  });

  it('case 18: a missing or empty evaluation never waives (fail closed)', () => {
    expect(hasActiveBogoPromotion(null)).toBe(false);
    expect(hasActiveBogoPromotion(undefined)).toBe(false);
    expect(hasActiveBogoPromotion([])).toBe(false);
  });

  it('case 19: a tiered-quantity free-bonus promotion counts as well', () => {
    expect(
      hasActiveBogoPromotion([{ ...freeBonus(9), promoType: 'tiered_qty' }]),
    ).toBe(true);
  });
});
