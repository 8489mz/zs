/*
 * Price-check "not found" banner gate (Round 9 P2 #15).
 *
 * The price-check modal showed its "not found" banner next to visible
 * matches. The banner and the live suggestions are independent
 * renders: a name matching two or more products fell through to a
 * barcode lookup that cannot match a name, and the failed lookup set
 * `notFoundQuery` while the matches stayed on screen — the modal told
 * the cashier nothing was found and showed the products at the same
 * time.
 *
 * This module is the single source for the banner decision: the
 * banner may appear only when the name search found nothing at all
 * AND the barcode lookup also found nothing. With two or more name
 * matches the suggestions stay visible and no banner is shown; a
 * single name match is auto-selected before the decision is ever
 * reached. Pure function, no imports; imported identically by the
 * modal and by the backend pinning spec.
 */

/**
 * Decides whether the price-check modal may show its "not found"
 * banner for a submitted query.
 *
 * @param textMatchCount how many products the name/SKU search matched
 *   (0, 1, or 2+; a single match is auto-selected before this point,
 *   so it never reaches the banner decision).
 * @param barcodeLookupMatched whether the server barcode lookup (or
 *   the offline storage fallback) matched a product.
 */
export function shouldShowPriceCheckNotFound(
  textMatchCount: number,
  barcodeLookupMatched: boolean,
): boolean {
  return textMatchCount === 0 && !barcodeLookupMatched;
}
