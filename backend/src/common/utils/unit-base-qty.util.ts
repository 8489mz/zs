/**
 * The one "quantity in a unit x unit multiplier = base quantity"
 * arithmetic. Every TypeScript call site goes through one of the three
 * functions below; unit-math-single-source.spec.ts pins that, and
 * frontend/src/shared/utils/unit-base-qty.ts mirrors them (the shared
 * case table is backend/test/fixtures/unit-base-qty-cases.json).
 *
 * The functions take numbers. How an absent or zero stored multiplier
 * is read stays the caller's decision, stated at the call site.
 */

/** Stock columns hold 3dp; the strict variant accepts no more than this drift. */
export const STRICT_BASE_QTY_TOLERANCE = 0.00000001;

/** The unrounded product, for intermediate math and running totals. */
export function exactBaseQty(qty: number, multiplier: number): number {
  return qty * multiplier;
}

/** Rounding variant: weighed goods, stock reversals and read-only totals. */
export function roundBaseQty(qty: number, multiplier: number, decimals: 3 | 4 = 3): number {
  return Number(exactBaseQty(qty, multiplier).toFixed(decimals));
}

/**
 * Strict variant: the product must be positive and representable at
 * 3dp. `reject` builds the caller's own error (code and message).
 */
export function strictBaseQty(qty: number, multiplier: number, reject: () => Error): number {
  const exact = exactBaseQty(qty, multiplier);
  const rounded = roundBaseQty(qty, multiplier);
  if (!Number.isFinite(exact) || exact <= 0 || Math.abs(exact - rounded) > STRICT_BASE_QTY_TOLERANCE) {
    throw reject();
  }
  return rounded;
}
