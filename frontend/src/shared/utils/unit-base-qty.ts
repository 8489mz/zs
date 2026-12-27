/**
 * The one "quantity in a unit x unit multiplier = base quantity"
 * arithmetic on the screen side. Mirrors
 * backend/src/common/utils/unit-base-qty.util.ts; the two run the same
 * case table (backend/test/fixtures/unit-base-qty-cases.json), and the
 * server's result is the authority.
 *
 * The functions take numbers. How an absent or zero multiplier is read
 * stays the caller's decision, stated at the call site.
 */

/** Stock columns hold 3dp; the strict variant accepts no more than this drift. */
export const STRICT_BASE_QTY_TOLERANCE = 0.00000001;

/** The unrounded product, for intermediate math and running totals. */
export function exactBaseQty(qty: number, multiplier: number): number {
  return qty * multiplier;
}

/** Rounding variant: weighed goods and read-only totals. */
export function roundBaseQty(qty: number, multiplier: number, decimals: 3 | 4 = 3): number {
  return Number(exactBaseQty(qty, multiplier).toFixed(decimals));
}

/**
 * Strict variant: the product must be positive and representable at
 * 3dp. `reject` builds the caller's own error.
 */
export function strictBaseQty(qty: number, multiplier: number, reject: () => Error): number {
  const exact = exactBaseQty(qty, multiplier);
  const rounded = roundBaseQty(qty, multiplier);
  if (!Number.isFinite(exact) || exact <= 0 || Math.abs(exact - rounded) > STRICT_BASE_QTY_TOLERANCE) {
    throw reject();
  }
  return rounded;
}
