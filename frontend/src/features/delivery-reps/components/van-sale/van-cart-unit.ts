/**
 * INV-VAN-CART-UNIT-CONVERSION: van stock (CartItem.maxQty) is in
 * base pieces, cart qty is in the chosen sale unit. Every cap
 * comparison therefore converts the cap into the sale unit first:
 * maxInSaleUnit = floor(vanPieces / multiplier).
 *
 * Switching a line's unit preserves the base pieces already in the
 * cart: qty_new = qty_old * mult_old / mult_new, rounded DOWN to
 * 3 decimal places (never more pieces than before the switch),
 * then clamped to maxInSaleUnit for the new unit. A switch whose
 * converted qty rounds to 0, or whose new unit cannot be filled
 * even once from the van stock, is refused (null) and the line
 * keeps its old unit — never silently inflated to a full carton.
 */
export function maxQtyInSaleUnit(vanPieces: number, multiplier: number): number {
  const mult = Number(multiplier) > 0 ? Number(multiplier) : 1;
  const pieces = Number(vanPieces);
  if (!Number.isFinite(pieces) || pieces <= 0) return 0;
  return Math.floor(pieces / mult);
}

export function convertCartQtyOnUnitSwitch(args: {
  qty: number;
  oldMultiplier: number;
  newMultiplier: number;
  vanPieces: number;
}): number | null {
  const oldMult = Number(args.oldMultiplier) > 0 ? Number(args.oldMultiplier) : 1;
  const newMult = Number(args.newMultiplier) > 0 ? Number(args.newMultiplier) : 1;
  const cap = maxQtyInSaleUnit(args.vanPieces, newMult);
  if (cap <= 0) return null;
  const exact = (Number(args.qty) * oldMult) / newMult;
  const floored = Math.floor(exact * 1000) / 1000;
  const converted = Math.min(floored, cap);
  return converted > 0 ? converted : null;
}

/**
 * INV-VAN-PICKER-TYPED-QTY: resolve a typed quantity against the
 * converted cap. Empty/invalid/negative input reverts (null — the
 * line keeps its qty); an explicit 0 is a real commit (removes the
 * line through the delta handler); anything above the cap clamps
 * to the cap. Arabic-Indic digits and the Arabic decimal separator
 * are accepted, since the rep's keyboard may produce them.
 */
export function resolveTypedQty(raw: string, capInSaleUnit: number): number | null {
  const normalized = String(raw ?? '')
    .trim()
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[٫,]/g, '.');
  if (!normalized || !/^\d*(\.\d*)?$/.test(normalized) || normalized === '.') return null;
  const typed = Number(normalized);
  if (!Number.isFinite(typed) || typed < 0) return null;
  const cap = Number(capInSaleUnit);
  const clamped = Number.isFinite(cap) ? Math.min(typed, Math.max(0, cap)) : typed;
  return Math.round(clamped * 1000) / 1000;
}
