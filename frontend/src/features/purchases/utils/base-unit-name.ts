/**
 * The unit label for a quantity counted in the product's base unit. The
 * server reads a named unit's stored multiplier, so a screen with no
 * unit picker names the base unit, or no unit when the product has none
 * stored at multiplier 1.
 */
export function baseUnitName(
  units?: Array<{ name?: string; multiplier?: number; isBaseUnit?: boolean }> | null,
): string {
  if (!units?.length) return 'قطعة';
  const ones = units.filter((unit) => Number(unit.multiplier) === 1);
  return (ones.find((unit) => unit.isBaseUnit) || ones[0])?.name || '';
}
