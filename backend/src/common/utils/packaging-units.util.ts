/**
 * INV-VAN-PACKAGING-UNITS-ALL: a product can carry several packaging
 * levels (قطعة ×1, علبة ×6, كرتونة ×24). Every read that exposes
 * packaging must return ALL non-base levels in `packagingUnits[]` —
 * collapsing to a single unit made the middle level (علبة) disappear
 * from load/replenishment whenever a carton-named unit existed.
 * The legacy single `packagingUnit` stays for backward-compatible
 * consumers and is the sale-default pack when one is marked
 * (product_units.is_sale_unit_default with multiplier > 1), otherwise
 * the largest pack.
 */
export interface PackagingUnit {
  name: string;
  multiplier: number;
  isSaleUnitDefault?: boolean;
}

export interface PackagingUnitRow {
  name?: string | null;
  multiplier?: number | string | null;
  is_base_unit?: boolean | null;
  isBaseUnit?: boolean | null;
  isBase?: boolean | null;
  is_sale_unit_default?: boolean | null;
  isSaleUnitDefault?: boolean | null;
  isSaleDefault?: boolean | null;
}

/** All non-base packaging levels, smallest first; never drops a level. */
export function collectPackagingUnits(rows: PackagingUnitRow[] | undefined | null): PackagingUnit[] {
  const units: PackagingUnit[] = [];
  for (const row of rows || []) {
    const multiplier = Number(row.multiplier || 1);
    const isBase = Boolean(row.is_base_unit ?? row.isBaseUnit ?? row.isBase) || multiplier === 1;
    if (isBase || !(multiplier > 1)) continue;
    const name = (row.name || '').trim() || 'كرتونة';
    if (units.some((u) => u.name === name && u.multiplier === multiplier)) continue;
    units.push({
      name,
      multiplier,
      isSaleUnitDefault: Boolean(row.is_sale_unit_default ?? row.isSaleUnitDefault ?? row.isSaleDefault),
    });
  }
  units.sort((a, b) => a.multiplier - b.multiplier || a.name.localeCompare(b.name));
  return units;
}

/** Sale-default pack if marked, else the largest pack, else undefined. */
export function pickDefaultPackagingUnit(units: PackagingUnit[]): { name: string; multiplier: number } | undefined {
  if (!units.length) return undefined;
  const chosen = units.find((u) => u.isSaleUnitDefault) || units[units.length - 1];
  return { name: chosen.name, multiplier: chosen.multiplier };
}
