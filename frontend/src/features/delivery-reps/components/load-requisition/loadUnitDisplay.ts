import { exactBaseQty } from '@/shared/utils/unit-base-qty';
/*
 * INV-VAN-LOAD-UNIT-ORDER-SHEET-DRIVEN: the load-requisition screen
 * orders an item's units from the item's own imported data, never
 * from a hardcoded name order. The sale-default unit
 * (product_units.is_sale_unit_default, set from the import sheet's
 * sale-unit column) leads as the primary add button; the other unit
 * follows. Labels always use the real unit name — the base unit is
 * only ever called by its own name (علبة / باليته / كرتونة / قطعة),
 * never a fixed «قطعة»/«ق» for an item whose base is something else.
 * Stock and requested totals read in the base unit first, with the
 * packaging breakdown after them.
 */
export interface LoadUnit {
  name: string;
  multiplier: number;
  isBaseUnit?: boolean;
  isSaleUnitDefault?: boolean;
  isPurchaseUnitDefault?: boolean;
}

export interface LoadUnitProductLike {
  unit?: string;
  units?: LoadUnit[];
  packagingUnit?: { name: string; multiplier: number };
  packagingUnits?: {
    name: string;
    multiplier: number;
    isSaleUnitDefault?: boolean;
  }[];
}

function normalizeUnit(unit: LoadUnit): LoadUnit {
  const multiplier = Number(unit.multiplier) || 1;
  return {
    name: (unit.name || '').trim() || 'وحدة',
    multiplier,
    isBaseUnit: Boolean(unit.isBaseUnit) || multiplier === 1,
    isSaleUnitDefault: Boolean(unit.isSaleUnitDefault),
    isPurchaseUnitDefault: Boolean(unit.isPurchaseUnitDefault),
  };
}

/**
 * Every unit of the item, sale-default first, then the rest from the
 * largest multiplier down. Falls back to the legacy payload shape
 * (base name + packagingUnits) for cached/offline catalogs that
 * predate the units[] field: there the base is the sale default
 * unless a packaging level is marked as one.
 */
export function orderedLoadUnits(product: LoadUnitProductLike): LoadUnit[] {
  let units: LoadUnit[];
  if (product.units && product.units.length > 0) {
    units = product.units.map(normalizeUnit);
  } else {
    const packs = (
      product.packagingUnits && product.packagingUnits.length > 0
        ? product.packagingUnits
        : product.packagingUnit
          ? [product.packagingUnit]
          : []
    ).map((pack) =>
      normalizeUnit({
        name: pack.name,
        multiplier: pack.multiplier,
        isSaleUnitDefault: Boolean((pack as { isSaleUnitDefault?: boolean }).isSaleUnitDefault),
      }),
    );
    const base: LoadUnit = {
      name: (product.unit || '').trim() || 'وحدة',
      multiplier: 1,
      isBaseUnit: true,
      isSaleUnitDefault: !packs.some((pack) => pack.isSaleUnitDefault),
    };
    units = [base, ...packs];
  }
  const deduped: LoadUnit[] = [];
  for (const unit of units) {
    if (!deduped.some((u) => u.name === unit.name && u.multiplier === unit.multiplier)) {
      deduped.push(unit);
    }
  }
  if (!deduped.some((unit) => unit.isSaleUnitDefault)) {
    const base = deduped.find((unit) => unit.isBaseUnit) || deduped[0];
    if (base) base.isSaleUnitDefault = true;
  }
  return deduped.sort((a, b) => {
    if (a.isSaleUnitDefault !== b.isSaleUnitDefault) return a.isSaleUnitDefault ? -1 : 1;
    return b.multiplier - a.multiplier || a.name.localeCompare(b.name);
  });
}

export function baseLoadUnit(units: LoadUnit[]): LoadUnit {
  return units.find((unit) => unit.isBaseUnit) || units[units.length - 1];
}

/** Largest non-base unit, when the item has one. */
export function extraLoadUnit(units: LoadUnit[]): LoadUnit | undefined {
  return units.filter((unit) => !unit.isBaseUnit && unit.multiplier > 1).sort((a, b) => b.multiplier - a.multiplier)[0];
}

/** Add-button label: real name, with the factor for a packaging unit. */
export function loadUnitAddLabel(unit: LoadUnit): string {
  return unit.multiplier > 1 ? `+ ${unit.name} ×${unit.multiplier}` : `+ ${unit.name}`;
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

/**
 * Base-unit total first, packaging breakdown after it:
 * 87 علبة (14 كرتونة + 3 علبة). A single-unit item, or a qty below
 * one packaging unit, reads as the plain base total: 58 باليته.
 */
export function formatLoadQtyWithBreakdown(qty: number, units: LoadUnit[]): string {
  const base = baseLoadUnit(units);
  const extra = extraLoadUnit(units);
  const amount = round3(Number(qty) || 0);
  if (!extra || amount < extra.multiplier) {
    return `${amount} ${base.name}`;
  }
  const packs = Math.floor(amount / extra.multiplier);
  const remainder = round3(amount - exactBaseQty(packs, extra.multiplier));
  const breakdown = remainder > 0 ? `${packs} ${extra.name} + ${remainder} ${base.name}` : `${packs} ${extra.name}`;
  return `${amount} ${base.name} (${breakdown})`;
}

export function formatLoadAvailableQty(qty: number, units: LoadUnit[]): string {
  return `متاح: ${formatLoadQtyWithBreakdown(qty, units)}`;
}

export function formatLoadRequestedQty(qty: number, units: LoadUnit[]): string {
  return `المطلوب: ${formatLoadQtyWithBreakdown(qty, units)}`;
}
