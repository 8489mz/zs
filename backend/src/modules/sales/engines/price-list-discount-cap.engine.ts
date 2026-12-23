/**
 * S2 closure — the effective discount a price list can grant, judged
 * whole. Every rule shape counts: the list default, category rules,
 * product rules, fixed prices against every tier base, markup-cost
 * fallthrough (a low markup is a deep discount against retail), and
 * rules with neither fixed price nor percent (they fall through to
 * the list default in the resolution engine). An effective price
 * below max(cost, min_selling_price) is below the selling floor.
 *
 * The cap is the tenant's POS discount threshold settings
 * (posMaxDiscountThreshold*): percentage mode caps the percent,
 * fixed mode caps the per-unit amount, and with no threshold
 * configured the documented default tier cap is 10% — the same
 * ceiling the POS discount gate applies. Above the cap, or below
 * the floor, a server manager PIN is required; nobody self-approves
 * by role or permission.
 */

export interface PriceListCapProduct {
  id: number;
  categoryId: number | null;
  costPrice: number;
  minSellingPrice: number;
  /** Every tier base the list can discount from. */
  tierBases: number[];
}

export interface PriceListCapItem {
  product_id?: number | null;
  category_id?: number | null;
  fixed_price?: number | null;
  discount_percent?: number | null;
}

export interface PriceListCapVerdict {
  maxDiscountPercent: number;
  maxDiscountAmount: number;
  belowFloor: boolean;
  unknownBase: boolean;
  needsManagerPin: boolean;
}

export function resolvePriceListDiscountCap(settings: Map<string, unknown>): {
  capPercent: number;
  fixedCapAmount: number | null;
} {
  const enabled =
    settings.get('posMaxDiscountThresholdEnabled') === true ||
    settings.get('posMaxDiscountThresholdEnabled') === 'true';
  const type = String(settings.get('posMaxDiscountThresholdType') || 'percentage');
  const value = Number(settings.get('posMaxDiscountThresholdValue') || 0);
  if (enabled && value > 0 && type !== 'percentage') {
    return { capPercent: 10, fixedCapAmount: value };
  }
  return { capPercent: enabled && value > 0 ? Math.min(90, value) : 10, fixedCapAmount: null };
}

export function evaluatePriceListDiscount(input: {
  type: string;
  defaultPercent: number;
  items: PriceListCapItem[];
  products: PriceListCapProduct[];
  capPercent: number;
  fixedCapAmount: number | null;
}): PriceListCapVerdict {
  const isMarkup = input.type === 'markup_cost';
  let maxDiscountPercent = 0;
  let maxDiscountAmount = 0;
  let belowFloor = false;
  let unknownBase = false;

  const judgePrice = (product: PriceListCapProduct, effectivePrice: number): void => {
    const floor = Math.max(product.costPrice, product.minSellingPrice);
    if (floor > 0 && effectivePrice < floor - 0.0001) belowFloor = true;
    for (const base of product.tierBases) {
      if (!(base > 0)) continue;
      const amount = Math.max(0, base - effectivePrice);
      maxDiscountAmount = Math.max(maxDiscountAmount, amount);
      maxDiscountPercent = Math.max(maxDiscountPercent, (amount / base) * 100);
    }
  };
  const judgePercentRule = (product: PriceListCapProduct, percent: number): void => {
    if (isMarkup) {
      judgePrice(product, product.costPrice * (1 + percent / 100));
      return;
    }
    maxDiscountPercent = Math.max(maxDiscountPercent, percent);
    for (const base of product.tierBases) {
      if (base > 0) {
        maxDiscountAmount = Math.max(maxDiscountAmount, (base * percent) / 100);
        // Floor-check the price this base yields, but never judge it
        // against the OTHER tier bases: a percent rule discounts
        // whichever base applies by exactly that percent, so the
        // wholesale-derived price is not a deeper discount off
        // retail (that cross-tier reading made every small percent
        // list need a PIN whenever wholesale sat below retail).
        // Fixed prices still judge against every base in judgePrice.
        const floor = Math.max(product.costPrice, product.minSellingPrice);
        if (floor > 0 && base * (1 - percent / 100) < floor - 0.0001) belowFloor = true;
      }
    }
  };
  const judgeRule = (products: PriceListCapProduct[], item: PriceListCapItem | null): void => {
    if (item && item.fixed_price != null) {
      if (!products.length) unknownBase = true;
      for (const product of products) judgePrice(product, Number(item.fixed_price));
      return;
    }
    const percent =
      item && item.discount_percent != null && Number(item.discount_percent) > 0
        ? Number(item.discount_percent)
        : Number(input.defaultPercent || 0);
    if (!(percent > 0)) {
      // A zero rule on a markup list prices at cost: below a
      // min-selling floor above cost, that still needs approval.
      if (isMarkup) for (const product of products) judgePrice(product, product.costPrice);
      return;
    }
    if (!products.length && !isMarkup) {
      maxDiscountPercent = Math.max(maxDiscountPercent, percent);
      if (input.fixedCapAmount != null) unknownBase = true;
      return;
    }
    if (!products.length && isMarkup) {
      unknownBase = true;
      return;
    }
    for (const product of products) judgePercentRule(product, percent);
  };

  // Default rule: applies to every product with no matching item.
  judgeRule(input.products, null);
  const byId = new Map(input.products.map((product) => [product.id, product]));
  for (const item of input.items) {
    if (item.product_id != null && Number(item.product_id) > 0) {
      const product = byId.get(Number(item.product_id));
      judgeRule(product ? [product] : [], item);
    } else if (item.category_id != null && Number(item.category_id) > 0) {
      judgeRule(
        input.products.filter((product) => product.categoryId === Number(item.category_id)),
        item,
      );
    } else {
      // A rule naming neither product nor category matches nothing in
      // resolution; its percent still declares intent, so judge it
      // against the whole catalog rather than ignoring it.
      judgeRule(input.products, item);
    }
  }

  const needsManagerPin =
    belowFloor ||
    unknownBase ||
    (input.fixedCapAmount != null
      ? maxDiscountAmount > input.fixedCapAmount + 0.0001
      : maxDiscountPercent > input.capPercent + 0.0001);
  return { maxDiscountPercent, maxDiscountAmount, belowFloor, unknownBase, needsManagerPin };
}

export interface AppliedPriceListLineVerdict {
  discountPercent: number;
  discountAmount: number;
  /** max(cost, min_selling_price) per base unit. */
  floor: number;
  belowFloor: boolean;
  exceedsCap: boolean;
  needsManagerPin: boolean;
}

/**
 * Van critical P1 (item 2): judge ONE applied list line at SALE time,
 * whoever created the list. The create/update gate above never saw
 * legacy lists (no recorded creator, predating the gate), so a legacy
 * 90% / below-cost list lowered every seller's floor and applied with
 * no PIN in POS, and the van path had no floor check at all. Both
 * sale paths now run this verdict on the line they are about to post:
 * above the discount cap OR below the selling floor, the list does
 * not lower the floor and does not apply without a manager/supervisor
 * PIN — own, legacy (null creator) and another user's list alike.
 * Prices are per BASE unit; basePrice is the tier base the resolution
 * engine actually discounted from (after its credit re-base).
 */
export function evaluateAppliedPriceListLine(input: {
  basePrice: number;
  effectivePrice: number;
  costPrice: number;
  minSellingPrice: number;
  capPercent: number;
  fixedCapAmount: number | null;
}): AppliedPriceListLineVerdict {
  const basePrice = Number(input.basePrice || 0);
  const effectivePrice = Number(input.effectivePrice || 0);
  const floor = Math.max(Number(input.costPrice || 0), Number(input.minSellingPrice || 0));
  const discountAmount = Math.max(0, basePrice - effectivePrice);
  const discountPercent = basePrice > 0 ? (discountAmount / basePrice) * 100 : 0;
  const belowFloor = floor > 0 && effectivePrice < floor - 0.0001;
  const exceedsCap =
    input.fixedCapAmount != null
      ? discountAmount > input.fixedCapAmount + 0.0001
      : discountPercent > Number(input.capPercent || 0) + 0.0001;
  return {
    discountPercent,
    discountAmount,
    floor,
    belowFloor,
    exceedsCap,
    needsManagerPin: belowFloor || exceedsCap,
  };
}

/**
 * S2 floor ownership: a list the current seller created or last
 * edited never lowers that seller's POS floor. A legacy list with no
 * recorded creator/editor is not own — but since van critical P1
 * item 2 that no longer exempts it: evaluateAppliedPriceListLine
 * binds every list at sale time regardless of creator, so a legacy
 * list above the cap or below the floor needs a manager PIN and
 * never lowers the floor either.
 */
export function priceListIsOwn(
  list: { createdBy?: number | string | null; updatedBy?: number | string | null } | null | undefined,
  sellerUserId: number | string | null | undefined,
): boolean {
  const seller = Number(sellerUserId || 0);
  if (!list || !(seller > 0)) return false;
  return Number(list.createdBy || 0) === seller || Number(list.updatedBy || 0) === seller;
}
