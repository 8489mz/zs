/* Base-is-smallest guard (R10 D2): stock and prices are kept in the
 * base unit and every other unit is a multiple of it, so the base
 * must be the smallest physical unit. A carton base with a bottle
 * extra (x24) inverts that: the bottle prices at carton price x24
 * and floor(stock / 24) refuses the sale. Only names with a known
 * physical size are ranked; an unknown name never blocks a save.
 * Names must already be normalized by the caller. Mirrored in
 * frontend/src/shared/utils/unit-name.ts — keep the tiers identical. */
const UNIT_SIZE_RANKS: Record<string, number> = {
  'قطعة': 0,
  'زجاجة': 0,
  'قارورة': 0,
  'عبوة': 0,
  'علبة': 1,
  'باكيت': 1,
  'باكت': 1,
  'كيس': 1,
  'شريط': 1,
  'دستة': 1,
  'زوج': 1,
  'رول': 1,
  'طبق': 1,
  'كرتونة': 2,
  'صندوق': 2,
  'شيكارة': 2,
  'طرد': 2,
  'برميل': 2,
  'بلتة': 2,
};

export function unitSizeRank(name?: string): number | null {
  const rank = UNIT_SIZE_RANKS[String(name || '').trim()];
  return rank === undefined ? null : rank;
}

export function findInvertedBaseUnit<T extends { name: string; isBaseUnit?: boolean }>(
  units: T[],
): { base: T; smaller: T } | null {
  const base = units.find((unit) => unit.isBaseUnit);
  if (!base) return null;
  const baseRank = unitSizeRank(base.name);
  if (baseRank === null) return null;
  const smaller = units.find((unit) => {
    if (unit === base) return false;
    const rank = unitSizeRank(unit.name);
    return rank !== null && rank < baseRank;
  });
  return smaller ? { base, smaller } : null;
}
