/**
 * Weighted-average receipt cost. Inputs and result are per base stock unit, never per carton
 * or selected sales unit.
 *
 * Negative-stock policy (INV-NEGATIVE-STOCK-COGS-VARIANCE): beforeQty may be negative when
 * allowNegativeStockSales is enabled. Receiving stock into a negative pool splits the incoming
 * quantity into two layers so neither unit cost nor GL 1140 is distorted:
 * - coveredShortfall = min(receivedQty, |beforeQty|): settles the previously oversold units.
 *   Its cost difference against the previously booked cost_price is returned as
 *   cogsVariance = coveredShortfall * (incomingUnitCost - beforeCost) and posted by the
 *   caller in the same transaction (Dr 5190 / Cr 1140 when positive; Dr 1140 / Cr 5190 when
 *   negative).
 * - positiveQty = receivedQty - coveredShortfall: remains on hand as real inventory.
 *
 * Resulting unit cost (preserving GL 1140 == afterQty * newCost in all three regimes):
 * - Recovered to positive (afterQty > 0): newCost = incomingUnitCost.
 * - Exact zeroing (|afterQty| < 0.00001): newCost = incomingUnitCost (so future sales do not
 *   inherit a stale zero cost, while 0 * incomingUnitCost == 0 == GL 1140).
 * - Partial recovery still negative (afterQty < 0): newCost = beforeCost (remaining negative
 *   units stay booked at beforeCost in GL 1140 until replenished).
 */
/**
 * One WAC quantity source (INV-WAC-QUANTITY-SOURCE): recover the true prior
 * quantity from applyStockDelta's corrected globalAfter, exactly as
 * valueStockReceipt already does. The ledger reconciles globalAfter from
 * the sum of location balances, while globalBefore is the cached
 * products.stock_qty, which can lag that sum (stale counter, transit legs,
 * unassigned provisioning). A WAC blend fed the cached counter therefore
 * weighted the old pool by the wrong quantity whenever the two diverged,
 * while valueStockReceipt blended by the corrected quantity — two
 * different WACs for the same receipt. globalAfter already includes this
 * receipt, so the prior quantity is globalAfter minus the received
 * quantity, rounded to the ledger's 3dp quantity precision. Callers must
 * not use this recovery when they passed skipGlobalUpdate to
 * applyStockDelta (then globalAfter is just the cached counter again);
 * none of the purchase/goods-receipt call sites below skip the update.
 */
export function recoverWacBeforeQty(globalAfter: number, receivedQty: number): number {
  if (!Number.isFinite(globalAfter) || !Number.isFinite(receivedQty) || receivedQty <= 0) {
    throw new Error('Invalid WAC quantity recovery inputs');
  }
  return Number((globalAfter - receivedQty).toFixed(3));
}

/**
 * Pool revaluation (INV-STOCK-POOL-REVALUATION): spread an additional
 * value over the stock already on hand, without any incoming quantity.
 * This is NOT a receipt blend: there is nothing to recover a prior
 * quantity from and no negative-pool tolerance to apply. A late
 * landed cost or a late shipment expense lands on the pool that
 * exists, so the pool must exist (beforeQty > 0) and the additional
 * value must be a genuine addition (additionalValue >= 0); anything
 * else fails closed instead of writing a revaluation the books
 * cannot explain. The result is the same identity both bump sites
 * used inline: (beforeQty * beforeCost + additionalValue) / beforeQty,
 * rounded once, to the same 6dp the receipt blend uses.
 */
export function revalueStockPool(beforeQty: number, beforeCost: number, additionalValue: number): number {
  if (
    ![beforeQty, beforeCost, additionalValue].every(Number.isFinite) ||
    beforeQty <= 0 ||
    beforeCost < 0 ||
    additionalValue < 0
  ) {
    throw new Error('Invalid stock pool revaluation inputs');
  }
  const result = Number(((beforeQty * beforeCost + additionalValue) / beforeQty).toFixed(6));
  if (result < 0) {
    throw new Error('Invalid stock pool revaluation inputs');
  }
  return result;
}

export interface WeightedReceiptValuation {
  beforeQty: number;
  beforeCost: number;
  receivedQty: number;
  receivedValue: number;
  incomingUnitCost: number;
  afterQty: number;
  coveredShortfall: number;
  positiveQty: number;
  newCost: number;
  cogsVariance: number;
}

export function computeWeightedReceiptValuation(
  beforeQty: number,
  beforeCost: number,
  receivedQty: number,
  receivedValue: number,
): WeightedReceiptValuation {
  if (
    ![beforeQty, beforeCost, receivedQty, receivedValue].every(Number.isFinite) ||
    beforeCost < 0 ||
    receivedQty <= 0 ||
    receivedValue < 0
  ) {
    throw new Error('Invalid inventory valuation inputs');
  }
  const rawIncomingUnitCost = receivedValue / receivedQty;
  const incomingUnitCost = Number(rawIncomingUnitCost.toFixed(6));
  const rawAfterQty = beforeQty + receivedQty;
  const afterQty = Math.abs(rawAfterQty) < 0.00001 ? 0 : Number(rawAfterQty.toFixed(6));

  if (beforeQty < -0.00001) {
    const shortfall = Math.abs(beforeQty);
    const coveredShortfall = Number(Math.min(receivedQty, shortfall).toFixed(6));
    const positiveQty = Number(Math.max(0, receivedQty - coveredShortfall).toFixed(6));
    const isZeroed = Math.abs(rawAfterQty) < 0.00001;
    const isStillNegative = !isZeroed && rawAfterQty < 0;
    const newCost = isStillNegative ? Number(beforeCost.toFixed(6)) : incomingUnitCost;
    const rawVariance =
      isZeroed || isStillNegative
        ? receivedValue - coveredShortfall * beforeCost
        : coveredShortfall * (rawIncomingUnitCost - beforeCost);
    const roundedVariance = Number(rawVariance.toFixed(6));
    const cogsVariance = Math.abs(roundedVariance) < 1e-9 ? 0 : roundedVariance;
    return {
      beforeQty,
      beforeCost,
      receivedQty,
      receivedValue,
      incomingUnitCost,
      afterQty,
      coveredShortfall,
      positiveQty,
      newCost,
      cogsVariance,
    };
  }

  const newCost = Number(((beforeQty * beforeCost + receivedValue) / rawAfterQty).toFixed(6));
  return {
    beforeQty,
    beforeCost,
    receivedQty,
    receivedValue,
    incomingUnitCost,
    afterQty,
    coveredShortfall: 0,
    positiveQty: receivedQty,
    newCost,
    cogsVariance: 0,
  };
}

export function weightedReceiptCost(
  beforeQty: number,
  beforeCost: number,
  receivedQty: number,
  receivedValue: number,
): number {
  return computeWeightedReceiptValuation(beforeQty, beforeCost, receivedQty, receivedValue).newCost;
}

/**
 * Weighted-average return cost: the mirror of weightedReceiptCost for a
 * stock REMOVAL at a known value (INV-PURCHASE-RETURN-WAC-RECOMPUTE).
 * A purchase return leaves the pool at the ORIGINAL purchase cost, not
 * the current WAC (INV-PURCHASE-RETURN-ORIGINAL-COST), so the remaining
 * pool must be re-blended: (beforeQty * beforeCost - returnedValue) /
 * (beforeQty - returnedQty), rounded once to the same 6dp the receipt
 * blend uses. Without this the GL inventory leg (original cost) and the
 * physical pool (qty * cost_price) diverge by the whole WAC drift and
 * reconciliation fails. This is the same blend identity as the receipt
 * side, not a second formula: it lives in this canonical engine file
 * and shares the rounding and degenerate policy.
 *
 * Same degenerate policy as the receipt blend, because a single-scalar
 * WAC cannot represent these states either:
 * - the return exactly empties the pool (|afterQty| below 0.00001):
 *   keep beforeCost. The stored cost is irrelevant to future blends
 *   (0 * cost == 0) and stays the last booked cost.
 * - the algebraic result would be negative (the returned value exceeds
 *   the pool value — the original cost was above the drifted WAC):
 *   keep beforeCost. Never store a negative unit cost, and never
 *   reprice the remaining pool UP to the returned cost: the return
 *   must not mint unit cost the pool never held.
 */
export function weightedReturnCost(
  beforeQty: number,
  beforeCost: number,
  returnedQty: number,
  returnedValue: number,
): number {
  if (
    ![beforeQty, beforeCost, returnedQty, returnedValue].every(Number.isFinite) ||
    beforeCost < 0 ||
    returnedQty <= 0 ||
    returnedValue < 0
  ) {
    throw new Error('Invalid inventory return valuation inputs');
  }
  const afterQty = beforeQty - returnedQty;
  if (Math.abs(afterQty) < 0.00001) {
    return Number(beforeCost.toFixed(6));
  }
  const algebraic = Number(((beforeQty * beforeCost - returnedValue) / afterQty).toFixed(6));
  if (algebraic >= 0) {
    return algebraic;
  }
  return Number(beforeCost.toFixed(6));
}

/**
 * Value weightedReturnCost leaves stranded in GL 1140 in its two degenerate
 * branches (pool emptied, or negative algebraic cost): book pool value minus
 * the returned value minus what the remaining units are still worth. Zero in
 * the normal blend. Positive = 1140 value with no stock behind it; the caller
 * posts it through postNegativeStockCogsVariance in the same transaction.
 */
export function weightedReturnResidual(
  beforeQty: number,
  beforeCost: number,
  returnedQty: number,
  returnedValue: number,
): number {
  const newCost = weightedReturnCost(beforeQty, beforeCost, returnedQty, returnedValue);
  const afterQty = beforeQty - returnedQty;
  const emptied = Math.abs(afterQty) < 0.00001;
  if (!emptied && Number(((beforeQty * beforeCost - returnedValue) / afterQty).toFixed(6)) >= 0) {
    return 0;
  }
  return Number((beforeQty * beforeCost - returnedValue - (emptied ? 0 : afterQty * newCost)).toFixed(6));
}
