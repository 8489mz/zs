export function normalizeUnitName(rawUnit?: string): string {
  const trimmed = String(rawUnit || '').trim();
  if (!trimmed) return 'قطعة';

  const lower = trimmed.toLowerCase().replace(/\s+/g, ' ');

  // Keep kg and g in English as short abbreviations.
  // SPICE-PKG3 (b): cover every weighed spelling the catalog
  // actually uses — 'كيلو جرام' (spaced) and 'كيلوغرام' /
  // 'kilo' / 'kilogram' (manufacturing unit aliases) and 'جم'
  // (van-services weight regex) were all returned raw before,
  // so a tile/search add of those products never counted as weighed.
  if (lower === 'kg' || lower === 'كجم' || lower === 'كيلو' || lower === 'كيلوجرام' || lower === 'كيلوغرام' || lower === 'كيلو جرام' || lower === 'kilo' || lower === 'kilogram' || lower === 'kilograms') return 'kg';
  if (lower === 'g' || lower === 'gm' || lower === 'gram' || lower === 'grams' || lower === 'جرام' || lower === 'جم') return 'g';

  // English words to Arabic & normalizations
  if (['piece', 'pieces', 'pcs', 'pc', 'item', 'items', 'unit', 'units', 'قطعه', 'حبة', 'حبه'].includes(lower)) return 'قطعة';
  // R10-P0-13(b): box and carton are different pack levels — box is
  // صندوق, carton is كرتونة; collapsing both to كرتونة made the
  // import dedupe silently drop one level of a 3-level product.
  // can/cans stay علبة, so صندوق is the distinct middle name.
  if (['box', 'boxes'].includes(lower)) return 'صندوق';
  if (['carton', 'cartons', 'كرتونه'].includes(lower)) return 'كرتونة';
  if (['packet', 'pack', 'packs'].includes(lower)) return 'باكت';
  if (['bottle', 'bottles'].includes(lower)) return 'زجاجة';
  if (['can', 'cans'].includes(lower)) return 'علبة';
  if (['liter', 'liters', 'ltr', 'l'].includes(lower)) return 'لتر';
  if (['meter', 'meters', 'm'].includes(lower)) return 'متر';
  if (['service', 'services', 'خدمه'].includes(lower)) return 'خدمة';

  return trimmed;
}

/* Base-is-smallest guard (R10 D2): stock and prices are kept in the
 * base unit and every other unit is a multiple of it, so the base
 * must be the smallest physical unit. A carton base with a bottle
 * extra (x24) inverts that: the bottle prices at carton price x24
 * and floor(stock / 24) refuses the sale. Only names with a known
 * physical size are ranked; an unknown name never blocks a save.
 * Mirrored in backend/src/common/utils/product-unit-size.util.ts —
 * keep the tiers identical. */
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

export function unitSizeRank(rawName?: string): number | null {
  const rank = UNIT_SIZE_RANKS[normalizeUnitName(rawName)];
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

/* R11 D2: existing inverted rows are not re-based by code and the
 * stock math is not relaxed for them — selling a unit smaller than
 * the base is refused with the data problem named, so the cashier
 * is never told the branch simply has no stock. Units at or above
 * the base rank, and unknown names, are never refused here. */
export function invertedBaseUnitMessage<T extends { name: string; isBaseUnit?: boolean }>(
  units: T[],
  target: { name: string },
): string | null {
  const inverted = findInvertedBaseUnit(units);
  if (!inverted) return null;
  const baseRank = unitSizeRank(inverted.base.name);
  const targetRank = unitSizeRank(target.name);
  if (baseRank === null || targetRank === null || targetRank >= baseRank) return null;
  return `الوحدة الأساسية "${inverted.base.name}" أكبر من وحدة "${target.name}" — اجعل أصغر وحدة هي الأساسية للمخزون`;
}
