import { exactBaseQty } from '../../../common/utils/unit-base-qty.util';
/**
 * Pure Evaluation Engine: Smart Shelf Replenishment (محرك تقييم إمداد الأرفف الذكي)
 *
 * Decides, per product, whether the shop shelf needs a move from a
 * warehouse — and from WHERE — with ZERO external dependencies,
 * imported identically by the production service and the test suite.
 *
 * The three rules pinned by the smart-shelf fix:
 * 1. DEMAND-BASED "SHORT" VERDICT — low_stock means the shelf holds
 *    at most one coverage window of observed shop sales. The old
 *    verdict (shelf below the static reorder point) flagged nearly
 *    every product in a wholesale tenant, because wholesale stock
 *    lives in the warehouses and the shop shelf is small by design.
 *    A shelf below a static reorder point with no shop sales in the
 *    window is no longer "short" and suggests nothing. An empty
 *    shelf with no shop sales is still listed as out_of_stock: an
 *    empty shelf is a visible signal the supervisor can delete,
 *    not a demand verdict.
 * 2. RE-ROUTE TO ALTERNATIVES — when the chosen source warehouse is
 *    empty, the suggestion draws from the alternative location
 *    holding the most stock instead of forcing suggestedQty 0. The
 *    row carries its real source (sourcedFromLocationId/Name) and
 *    the stock it draws from (effectiveSourceStock), so the modal
 *    can execute one transfer per effective source. Only when no
 *    location anywhere can supply the item is it
 *    unavailable_in_source with quantity 0.
 * 3. ENTERPRISE-OUT BADGE FROM THE ENTERPRISE TOTAL — whether the
 *    product is out of every warehouse is decided by
 *    totalEnterpriseStock (the sum of location rows when they exist,
 *    the global product column only when the product has no location
 *    rows at all), never by "source empty AND alternatives empty".
 *    The caller must therefore resolve the total with a has()
 *    lookup: a zero sum over existing rows is a true zero, not a
 *    reason to fall back to the global column.
 *
 * Deliberately unchanged: the target-requirement formula, the
 * carton rounding and the purchase-deadline computation.
 */

export interface AlternativeLocationStock {
  locationId: number;
  locationName: string;
  qty: number;
}

export interface ReplenishmentSuggestionItem {
  productId: number;
  productName: string;
  barcode: string;
  currentShopStock: number;
  warehouseStock: number;
  totalEnterpriseStock: number;
  alternativeLocations: AlternativeLocationStock[];
  sold48h: number;
  dailySalesRate: number;
  daysOfSupplyRemaining: number;
  recommendedPurchaseDeadline?: string;
  suggestedQty: number;
  reorderPoint: number;
  costPrice: number;
  salePrice: number;
  cartonMultiplier?: number;
  cartonName?: string;
  cartonsCount?: number;
  urgency: 'out_of_stock' | 'low_stock' | 'sales_replenish' | 'unavailable_in_source';
  /** The location the suggested quantity is actually drawn from when it is not the chosen source. */
  sourcedFromLocationId?: number;
  /** Name of the routed source location, when re-routed. */
  sourcedFromLocationName?: string;
  /** Stock at the location the suggestion draws from (chosen source, or fullest alternative). */
  effectiveSourceStock: number;
  /** True exactly when the enterprise total (see rule 3) is zero. */
  outOfEnterpriseStock: boolean;
}

export interface SmartShelfEvaluationInput {
  productId: number;
  productName: string;
  barcode: string;
  /** Stock at the destination (shop) location. */
  shopStock: number;
  /** Stock at the chosen source warehouse. */
  sourceStock: number;
  /** Enterprise total: sum of location rows when they exist, global column only when none exist. */
  totalEnterpriseStock: number;
  /** Other locations holding stock (qty > 0), excluding source and destination. */
  alternativeLocations: AlternativeLocationStock[];
  /** Units sold at the destination over the coverage window. */
  soldQty: number;
  reorderPoint: number;
  costPrice: number;
  salePrice: number;
  coverDays: number;
  packUnit?: { name: string; multiplier: number };
}

export function evaluateSmartShelfSuggestion(input: SmartShelfEvaluationInput): ReplenishmentSuggestionItem | null {
  const {
    productId,
    productName,
    barcode,
    shopStock,
    sourceStock,
    totalEnterpriseStock,
    alternativeLocations,
    soldQty,
    reorderPoint,
    costPrice,
    salePrice,
    coverDays,
    packUnit,
  } = input;

  // Rule 1 — the "short" verdict is demand-based, not a static
  // shop-vs-reorder-point comparison.
  const isOutOfStock = shopStock <= 0;
  const isLowStock = shopStock > 0 && soldQty > 0 && shopStock <= soldQty;
  const hasRecentSales = soldQty > 0;

  if (!isOutOfStock && !isLowStock && !hasRecentSales) {
    return null;
  }

  // Calculate Target Requirement for the coverage window (unchanged).
  let targetRequirement = 0;
  if (soldQty > 0) {
    targetRequirement += soldQty;
  }
  if (reorderPoint > 0) {
    targetRequirement = Math.max(targetRequirement, reorderPoint * 2);
  } else {
    targetRequirement = Math.max(targetRequirement, 6);
  }

  const deficit = targetRequirement - shopStock;
  if (deficit <= 0 && soldQty === 0) {
    return null;
  }

  let rawNeeded = Math.max(1, deficit > 0 ? deficit : soldQty);

  // Package / Carton rounding (unchanged).
  let cartonName: string | undefined;
  let cartonMultiplier: number | undefined;
  let cartonsCount: number | undefined;

  if (packUnit && packUnit.multiplier > 1) {
    cartonMultiplier = packUnit.multiplier;
    cartonName = packUnit.name;
    cartonsCount = Math.ceil(rawNeeded / cartonMultiplier);
    rawNeeded = exactBaseQty(cartonsCount, cartonMultiplier);
  }

  // Rule 2 — re-route to the fullest alternative when the chosen
  // source is empty; only when nothing anywhere can supply the
  // item does the suggestion stay at zero.
  let bestAlternative: AlternativeLocationStock | undefined;
  for (const alt of alternativeLocations) {
    if (!bestAlternative || alt.qty > bestAlternative.qty) {
      bestAlternative = alt;
    }
  }
  const routedAlternative = sourceStock <= 0 ? bestAlternative : undefined;
  const effectiveSourceStock = sourceStock > 0 ? sourceStock : (bestAlternative?.qty ?? 0);
  const suggestedQty = effectiveSourceStock <= 0 ? 0 : Math.min(rawNeeded, effectiveSourceStock);

  let urgency: ReplenishmentSuggestionItem['urgency'] = 'sales_replenish';
  if (effectiveSourceStock <= 0) {
    urgency = 'unavailable_in_source';
  } else if (isOutOfStock) {
    urgency = 'out_of_stock';
  } else if (isLowStock) {
    urgency = 'low_stock';
  }

  // Predictive Purchase Deadline based on Enterprise-wide velocity (unchanged).
  const dailySalesRate = Number((soldQty / coverDays).toFixed(1));
  let daysOfSupplyRemaining = 999;
  let recommendedPurchaseDeadline: string | undefined;

  if (dailySalesRate > 0) {
    daysOfSupplyRemaining = Math.max(0, Math.floor(totalEnterpriseStock / dailySalesRate));
    if (daysOfSupplyRemaining <= 7) {
      const deadlineDate = new Date();
      deadlineDate.setDate(deadlineDate.getDate() + Math.max(1, daysOfSupplyRemaining - 1));
      recommendedPurchaseDeadline = deadlineDate.toLocaleDateString('ar-EG', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      });
    }
  }

  // Rule 3 — enterprise-out follows the enterprise total, never
  // the emptiness of the alternatives list.
  const outOfEnterpriseStock = totalEnterpriseStock <= 0;

  return {
    productId,
    productName,
    barcode,
    currentShopStock: shopStock,
    warehouseStock: sourceStock,
    totalEnterpriseStock,
    alternativeLocations,
    sold48h: soldQty,
    dailySalesRate,
    daysOfSupplyRemaining,
    recommendedPurchaseDeadline,
    suggestedQty,
    reorderPoint,
    costPrice,
    salePrice,
    cartonMultiplier,
    cartonName,
    cartonsCount,
    urgency,
    sourcedFromLocationId: routedAlternative?.locationId,
    sourcedFromLocationName: routedAlternative?.locationName,
    effectiveSourceStock,
    outOfEnterpriseStock,
  };
}
