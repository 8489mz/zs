import { useEffect, useMemo, useRef, useState } from 'react';
import { vanSalesApi } from '../../api/van-sales.api';
import type { CartItem } from './van-sale-types';
import {
  deriveVisiblePromoEvaluation,
  resolveDismissedBonusProductIds,
} from './van-sale-bonus';

export interface VanSalePromoEvaluation {
  appliedPromotions: any[];
  bonusItemsToAdd: any[];
  totalPromotionalDiscount: number;
  upsellNudges: any[];
}

// Cart promotion evaluation for the van-sale tab, with banner
// visibility derived from the CURRENT cart (Round 10 P2-5): a product
// whose bonus line was toggled off or removed is dismissed for this
// cart, so its free-bonus offer stays hidden even when a
// re-evaluation still qualifies on the remaining charged lines, while
// discount promotions keep following re-evaluation. A failed or
// non-ok re-evaluation clears the stale evaluation instead of keeping
// the old banner alive. The visible evaluation is also lifted up, so
// the checkout modal reads exactly what the banner shows.
export function useVanSalePromoEvaluation(input: {
  cart: CartItem[];
  cartSubtotal: number;
  selectedCustomerId: number | '';
  selectedCustomer: unknown;
  onPromoEvaluationChange?: (evaluation: VanSalePromoEvaluation | null) => void;
}): VanSalePromoEvaluation | null {
  const { cart, cartSubtotal, selectedCustomerId, selectedCustomer, onPromoEvaluationChange } = input;
  const [promoEvaluation, setPromoEvaluation] = useState<VanSalePromoEvaluation | null>(null);

  // Dismissal tracking is adjusted during render (React's
  // derived-state pattern) so the banner follows the cart in the same
  // paint, not after an effect. Emptying the cart or switching
  // customer resets dismissals.
  const bonusProductIds = cart.filter((c) => c.isBonus).map((c) => c.productId);
  const [bonusTracking, setBonusTracking] = useState<{
    customerId: number | '';
    previousBonusProductIds: number[];
    dismissedBonusProductIds: number[];
  }>({ customerId: selectedCustomerId, previousBonusProductIds: bonusProductIds, dismissedBonusProductIds: [] });
  if (
    bonusTracking.customerId !== selectedCustomerId ||
    bonusTracking.previousBonusProductIds.join(',') !== bonusProductIds.join(',')
  ) {
    setBonusTracking({
      customerId: selectedCustomerId,
      previousBonusProductIds: bonusProductIds,
      dismissedBonusProductIds:
        bonusTracking.customerId !== selectedCustomerId
          ? []
          : resolveDismissedBonusProductIds({
              previousBonusProductIds: bonusTracking.previousBonusProductIds,
              cart,
              dismissedBonusProductIds: bonusTracking.dismissedBonusProductIds,
            }),
    });
  }
  const visiblePromoEvaluation = useMemo(
    () =>
      deriveVisiblePromoEvaluation(
        promoEvaluation,
        cart,
        bonusTracking.dismissedBonusProductIds,
      ),
    [promoEvaluation, cart, bonusTracking.dismissedBonusProductIds],
  );

  // The checkout modal reads the same visible evaluation the banner
  // shows: a dismissed/removed bonus must not keep waiving the bonus
  // PIN through a stale lifted evaluation. Lift on every visible
  // change (mount-time null is not a change worth reporting).
  const lastLiftedEvaluationRef = useRef<VanSalePromoEvaluation | null>(null);
  useEffect(() => {
    if (lastLiftedEvaluationRef.current === visiblePromoEvaluation) return;
    lastLiftedEvaluationRef.current = visiblePromoEvaluation;
    onPromoEvaluationChange?.(visiblePromoEvaluation);
  }, [visiblePromoEvaluation, onPromoEvaluationChange]);

  useEffect(() => {
    if (cart.length === 0) {
      setPromoEvaluation(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      // INV-VAN-SALES-MOCK-IMPORT-ORIGINAL: promo evaluation is
      // non-critical — a missing function (stale or partial API) must
      // degrade silently, never throw synchronously inside the timer,
      // where the chained .catch cannot reach it. Degrading still
      // clears any stale evaluation instead of leaving it on screen.
      const evaluate = vanSalesApi.evaluateCartPromotions;
      if (typeof evaluate !== 'function') {
        if (!cancelled) setPromoEvaluation(null);
        return;
      }
      evaluate({
        cartItems: cart.map((c) => ({
          productId: c.productId,
          productName: c.name,
          qty: c.qty,
          unitPrice: c.unitPrice,
          uom: c.unitName,
          multiplier: c.unitMultiplier,
          isBonus: c.isBonus,
        })),
        invoiceSubtotal: cartSubtotal,
        customerType: (selectedCustomer as any)?.customer_type,
      })
        .then((res) => {
          if (cancelled) return;
          // A non-ok reply is not evidence the old offer still
          // applies — clear it rather than keep a stale banner.
          setPromoEvaluation(res && res.ok ? res : null);
        })
        .catch(() => {
          // A failed re-evaluation must not keep the previous banner
          // alive. Clearing the stale state is the surfacing; a toast
          // here would spam on every cart change while offline, and
          // promotion evaluation stays non-critical for the sale
          // itself (the server re-checks at submit).
          if (!cancelled) setPromoEvaluation(null);
        });
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [cart, cartSubtotal, selectedCustomer]);

  return visiblePromoEvaluation;
}
