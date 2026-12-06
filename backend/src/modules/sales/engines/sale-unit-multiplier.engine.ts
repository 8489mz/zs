import { AppError } from '../../../common/errors/app-error';

/**
 * INV-SALE-UNIT-MULTIPLIER-VERIFIED: the sale-unit conversion factor
 * is server authority. A client line names its unit (unitId and/or
 * unitName); the multiplier used for stock deduction, cost and the
 * stored sale_items row is always the product_units row's stored
 * multiplier for that product in this tenant — the client-sent
 * unitMultiplier is never trusted. An unknown or ambiguous unit
 * fails closed (UNKNOWN_SALE_UNIT) instead of guessing a factor.
 *
 * Name matching normalizes both sides with the same alias map the
 * POS catalog applies when it serves units (box/carton -> كرتونة,
 * كجم -> kg, ...), so a legitimate POS line naming the served label
 * still matches the stored row. Two stored units that normalize to
 * the same label with different multipliers are ambiguous by name
 * and must be named by unitId.
 *
 * Implicit base unit: a product with no product_units rows, or a
 * line naming the base piece (قطعة) when no stored row matches, may
 * sell at multiplier 1 only. A client multiplier other than 1 with
 * no stored row behind it is an unknown unit, not a conversion.
 * A line naming no unit at all keeps legacy callers working: a
 * multiplier of 1 is the base piece, any other multiplier must
 * match exactly one stored unit of the product.
 */
export interface StoredSaleUnit {
  id?: number | string | null;
  name: string;
  multiplier: number | string;
  isBaseUnit?: boolean | null;
}

export interface SaleUnitClaim {
  unitId?: number | string | null;
  unitName?: string | null;
  unitMultiplier?: number | string | null;
}

export interface VerifiedSaleUnit {
  multiplier: number;
  unitName: string;
}

const UNIT_ALIASES: Record<string, string> = {
  piece: 'قطعة',
  pieces: 'قطعة',
  pcs: 'قطعة',
  pc: 'قطعة',
  item: 'قطعة',
  items: 'قطعة',
  unit: 'قطعة',
  units: 'قطعة',
  قطعه: 'قطعة',
  حبة: 'قطعة',
  حبه: 'قطعة',
  kg: 'kg',
  كجم: 'kg',
  كيلو: 'kg',
  كيلوجرام: 'kg',
  g: 'g',
  gm: 'g',
  gram: 'g',
  جرام: 'g',
  box: 'كرتونة',
  boxes: 'كرتونة',
  carton: 'كرتونة',
  cartons: 'كرتونة',
  كرتونه: 'كرتونة',
  packet: 'باكت',
  pack: 'باكت',
  packs: 'باكت',
  bottle: 'زجاجة',
  bottles: 'زجاجة',
  can: 'علبة',
  cans: 'علبة',
  liter: 'لتر',
  liters: 'لتر',
  ltr: 'لتر',
  l: 'لتر',
  meter: 'متر',
  meters: 'متر',
  m: 'متر',
  service: 'خدمة',
  services: 'خدمة',
  خدمه: 'خدمة',
};

export function normalizeSaleUnitName(name: unknown): string {
  const text = String(name || '').trim();
  if (!text) return '';
  return UNIT_ALIASES[text.toLowerCase()] || text;
}

function unknownUnit(productId: number, claim: SaleUnitClaim): AppError {
  return new AppError(
    `وحدة البيع غير معرفة للصنف رقم #${productId}: ${String(claim.unitName || claim.unitId || '')}`,
    'UNKNOWN_SALE_UNIT',
    400,
  );
}

export function resolveVerifiedSaleUnit(
  productId: number,
  units: StoredSaleUnit[],
  claim: SaleUnitClaim,
): VerifiedSaleUnit {
  const stored = (units || [])
    .map((u) => ({ id: Number(u.id || 0), name: normalizeSaleUnitName(u.name), multiplier: Number(u.multiplier) }))
    .filter((u) => u.name && Number.isFinite(u.multiplier) && u.multiplier > 0);
  const clientMultiplier = claim.unitMultiplier == null ? null : Number(claim.unitMultiplier);
  const claimedName = normalizeSaleUnitName(claim.unitName);
  const claimedId = claim.unitId == null || claim.unitId === '' ? 0 : Number(claim.unitId);

  if (claimedId > 0) {
    const byId = stored.find((u) => u.id === claimedId);
    if (!byId || (claimedName && claimedName !== byId.name)) throw unknownUnit(productId, claim);
    return { multiplier: byId.multiplier, unitName: byId.name };
  }

  if (claimedName) {
    const matches = stored.filter((u) => u.name === claimedName);
    if (matches.length > 0) {
      const multipliers = new Set(matches.map((u) => u.multiplier));
      if (multipliers.size !== 1) throw unknownUnit(productId, claim);
      return { multiplier: matches[0].multiplier, unitName: matches[0].name };
    }
    // No stored row behind the label: only the implicit base piece
    // at multiplier 1 may pass (a product defining no units at all
    // sells its base unit under whatever label the client shows).
    const implicitBase = stored.length === 0 || claimedName === 'قطعة';
    if (implicitBase && (clientMultiplier == null || clientMultiplier === 1)) {
      return { multiplier: 1, unitName: claimedName };
    }
    throw unknownUnit(productId, claim);
  }

  // No unit named: legacy multiplier-only lines.
  if (clientMultiplier == null || clientMultiplier === 1) {
    const base = stored.find((u) => u.multiplier === 1);
    return { multiplier: 1, unitName: base?.name || 'قطعة' };
  }
  const byMultiplier = stored.filter((u) => u.multiplier === clientMultiplier);
  if (byMultiplier.length === 1) return { multiplier: byMultiplier[0].multiplier, unitName: byMultiplier[0].name };
  throw unknownUnit(productId, claim);
}

/** Batched product_units read (one query per sale, tenant-scoped). */
export async function fetchSaleUnitsByProduct(
  db: any,
  tenantId: string,
  productIds: number[],
): Promise<Map<number, StoredSaleUnit[]>> {
  const byProduct = new Map<number, StoredSaleUnit[]>();
  const ids = Array.from(new Set(productIds.map(Number).filter((id) => id > 0)));
  if (!ids.length) return byProduct;
  const rows = await db
    .selectFrom('product_units')
    .select(['id', 'product_id', 'name', 'multiplier', 'is_base_unit'])
    .where('tenant_id', '=', tenantId)
    .where('product_id', 'in', ids)
    .execute();
  for (const row of rows) {
    const pid = Number(row.product_id);
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid)!.push({
      id: row.id,
      name: row.name,
      multiplier: row.multiplier,
      isBaseUnit: row.is_base_unit,
    });
  }
  return byProduct;
}
