import { sql } from '../../database/kysely';
import { AppError } from '../errors/app-error';
import { exactBaseQty } from './unit-base-qty.util';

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

/**
 * P1-24 unit authority. A "verified unit" is a product_units row the
 * SERVER loaded for this tenant+product (or the implicit base piece);
 * a client-sent multiplier is only ever a claim to match against
 * those rows, never a conversion factor. convertToBase below is the
 * ONE place a quantity in a verified unit becomes base units.
 */
export interface VerifiedUnit {
  name: string;
  multiplier: number;
  /** True when the product's base unit is a weight (kg/g/ton...). */
  isWeight?: boolean;
}

export interface ProductUnitRow {
  id: number;
  product_id: number;
  name: string;
  multiplier: number;
  is_base_unit: boolean;
  is_sale_unit_default: boolean;
}

const WEIGHT_UNIT_NAMES = new Set([
  'kg',
  'kgs',
  'kilogram',
  'kilograms',
  'g',
  'gm',
  'gram',
  'grams',
  'ton',
  'tonne',
  'كجم',
  'كيلو',
  'كيلوجرام',
  'كيلوغرام',
  'جرام',
  'غرام',
  'جم',
  'طن',
  'ملجم',
  'مليجرام',
]);

/** Weight base units sell by measure; everything else is discrete. */
export function isWeightUnitName(name: unknown): boolean {
  const text = String(name || '')
    .trim()
    .toLowerCase();
  if (!text) return false;
  if (WEIGHT_UNIT_NAMES.has(text)) return true;
  // Compound labels the catalog actually stores ("كيلو جرام", "kg net").
  return /كجم|كيلو|جرام|غرام|\bkg\b|\bgram/.test(text);
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

/**
 * The one qty-in-unit -> base-qty conversion. Stock columns hold
 * 3dp, so for DISCRETE goods a result that is not exactly
 * representable at 3dp is rejected instead of silently rounded
 * (0.3333 carton x 12 = 3.9996 pieces must not become 4.000 in
 * stock while the invoice says 0.3333 cartons). Weight goods are
 * measured, so their result rounds to the 3dp stock precision.
 */
export function convertToBase(qty: number, verifiedUnit: VerifiedUnit): number {
  const amount = Number(qty);
  const multiplier = Number(verifiedUnit?.multiplier);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(multiplier) || multiplier <= 0) {
    throw new AppError(`كمية أو معامل وحدة غير صالح: ${qty} × ${verifiedUnit?.multiplier}`, 'INVALID_UNIT_QTY', 400);
  }
  const baseQty = exactBaseQty(amount, multiplier);
  if (!verifiedUnit.isWeight) {
    const scaled = baseQty * 1000;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
      throw new AppError(
        `الكمية ${amount} ${verifiedUnit.name || ''} تساوي ${baseQty} وحدة أساسية، وهي كمية لا تُحفظ بدقة 3 خانات عشرية لصنف غير موزون؛ عدّل الكمية أو الوحدة`,
        'NON_3DP_BASE_QTY',
        400,
      );
    }
  }
  return round3(baseQty);
}

/**
 * P1-24: a non-weight product's pack levels are whole counts of the
 * base piece (a carton of 12.5 pieces cannot be picked, counted or
 * returned), so unit create/update requires an integer multiplier.
 * Weight products keep fractional multipliers (a 2.5 kg sack over a
 * kg base). Throws INVALID_UNITS naming the offending unit.
 */
export function assertIntegerMultipliersForDiscrete(
  baseUnitName: string,
  units: Array<{ name: string; multiplier: number; isBaseUnit?: boolean }>,
): void {
  if (isWeightUnitName(baseUnitName)) return;
  for (const unit of units) {
    if (unit.isBaseUnit) continue;
    const multiplier = Number(unit.multiplier);
    if (!Number.isInteger(multiplier)) {
      throw new AppError(
        `مضاعف الوحدة "${unit.name}" (${unit.multiplier}) يجب أن يكون عدداً صحيحاً لأن الوحدة الأساسية "${baseUnitName}" ليست وحدة وزن`,
        'INVALID_UNITS',
        400,
      );
    }
  }
}

/**
 * Batched product_units read (tenant-scoped). The to_regclass probe
 * keeps minimal PGlite fixtures (which seed no product_units table)
 * on the implicit-base path; a client claim naming a pack unit
 * still fails closed against the empty row set, so the probe can
 * never turn an unverified multiplier into a conversion.
 */
export async function fetchProductUnitsByProduct(
  db: any,
  tenantId: string,
  productIds: number[],
): Promise<Map<number, ProductUnitRow[]>> {
  const byProduct = new Map<number, ProductUnitRow[]>();
  const ids = Array.from(new Set((productIds || []).map(Number).filter((id) => id > 0)));
  if (!ids.length) return byProduct;
  const probe = await sql<{ exists: boolean }>`
    SELECT (to_regclass('public.product_units') IS NOT NULL) AS exists
  `.execute(db);
  if (probe.rows[0]?.exists !== true) return byProduct;
  const rows = await db
    .selectFrom('product_units')
    .select(['id', 'product_id', 'name', 'multiplier', 'is_base_unit', 'is_sale_unit_default'])
    .where('tenant_id', '=', tenantId)
    .where('product_id', 'in', ids)
    .execute();
  for (const row of rows) {
    const pid = Number(row.product_id);
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid)!.push({
      id: Number(row.id),
      product_id: pid,
      name: String(row.name || ''),
      multiplier: Number(row.multiplier),
      is_base_unit: Boolean(row.is_base_unit),
      is_sale_unit_default: Boolean(row.is_sale_unit_default),
    });
  }
  return byProduct;
}

/** Base unit of a stored row set: the flagged base, else multiplier 1. */
export function baseUnitOf(rows: ProductUnitRow[]): { name: string; isWeight: boolean } {
  const base = rows.find((r) => r.is_base_unit) || rows.find((r) => Number(r.multiplier) === 1);
  const name = (base?.name || '').trim() || 'قطعة';
  return { name, isWeight: isWeightUnitName(name) };
}

export interface CartonBreakdown {
  cartons?: number;
  pieces?: number;
  packingText: string;
}

/**
 * Server-recomputed carton/piece breakdown of a base qty: the
 * supervisor-facing packingText is derived here from the verified
 * pack unit, never copied from the client payload.
 */
export function deriveCartonBreakdown(
  qty: number,
  packUnit: { name: string; multiplier: number } | undefined,
  baseUnitName: string,
  isWeight: boolean,
): CartonBreakdown {
  const amount = round3(Number(qty) || 0);
  if (isWeight || !packUnit || !(packUnit.multiplier > 1)) {
    return { packingText: `${amount} ${baseUnitName}` };
  }
  const cartons = Math.floor(amount / packUnit.multiplier);
  const pieces = round3(amount - exactBaseQty(cartons, packUnit.multiplier));
  let packingText: string;
  if (cartons > 0 && pieces > 0) packingText = `${cartons} ${packUnit.name} + ${pieces} ${baseUnitName}`;
  else if (cartons > 0) packingText = `${cartons} ${packUnit.name}`;
  else packingText = `${pieces} ${baseUnitName}`;
  return { cartons, pieces, packingText };
}
