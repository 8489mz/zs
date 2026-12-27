import { AppError } from '../errors/app-error';
import { fetchSaleUnitsByProduct, normalizeSaleUnitName, type StoredSaleUnit } from './sale-unit-multiplier.engine';

/**
 * INV-DOCUMENT-UNIT-MULTIPLIER-VERIFIED: the unit multiplier of a
 * purchase, purchase order or recipe line is server authority, read
 * from the product's stored units.
 *
 * - A line the document already carries (same product, unit name and
 *   multiplier) keeps it, whatever the product's units say today.
 * - A named stored unit gives its multiplier; a different one in the
 *   request is refused, never replaced silently.
 * - A label with no stored unit is the base piece, at multiplier 1 only.
 * - On recipes, a sized measure (g, ml, dozen) that does not convert to the
 *   component's base unit is refused.
 * - Service lines post no stock: multiplier 1.
 *
 * Sales keep their own stricter rules in sale-unit-multiplier.engine.ts.
 */
export interface DocumentUnitClaim {
  productId: number | string;
  unitName?: string | null;
  unitMultiplier?: number | string | null;
}

export interface DocumentUnitOptions {
  /** Lines already stored on the document being edited or converted. */
  kept?: ReadonlyArray<DocumentUnitClaim>;
  /** Recipes also name physical measures (g, ml, dozen) of the base unit. */
  measures?: boolean;
}

export interface VerifiedDocumentUnit {
  multiplier: number;
  /** Set only when the request named no unit and a stored one was matched. */
  unitName?: string;
}

type Measure = { kind: string; factor: number };

/** A base unit whose label is not a measure is counted: one item. */
const COUNTED: Measure = { kind: 'quantity', factor: 1 };

/** Mirrors frontend/src/features/manufacturing/utils/units.ts. */
const MEASURES: Array<[string, number, string[]]> = [
  ['weight', 1000, ['ton', 'طن']],
  ['weight', 1, ['kg', 'كجم', 'كيلو', 'كيلوجرام', 'kilo', 'kilogram']],
  ['weight', 0.001, ['g', 'gm', 'جرام', 'gram']],
  ['weight', 0.000001, ['mg', 'ملليجرام', 'مليجرام', 'milligram']],
  ['volume', 1, ['liter', 'ltr', 'l', 'لتر', 'لترات']],
  ['volume', 0.001, ['ml', 'مليلتر', 'ملي', 'milliliter']],
  ['length', 1, ['meter', 'm', 'متر']],
  ['length', 0.01, ['cm', 'سم', 'سنتيمتر', 'centimeter']],
  ['length', 0.001, ['mm', 'مم', 'ملليمتر', 'millimeter']],
  ['quantity', 1, ['piece', 'pcs', 'قطعة', 'قطعه', 'حبة', 'حبه', 'وحدة']],
  ['quantity', 12, ['dozen', 'دستة', 'دسته']],
];

function measureOf(name: unknown): Measure | undefined {
  const key = String(name || '')
    .trim()
    .toLowerCase();
  const found = MEASURES.find((entry) => entry[2].includes(key));
  return found && { kind: found[0], factor: found[1] };
}

const same = (a: number, b: number): boolean => a.toFixed(6) === b.toFixed(6);

function changed(productName: string, unitName: string): AppError {
  return new AppError(
    `معامل الوحدة "${unitName}" للصنف "${productName}" لا يطابق المسجل. أعد تحميل الصنف واختر الوحدة من جديد.`,
    'DOCUMENT_UNIT_CHANGED',
    409,
  );
}

function unknown(productName: string, unitName: string): AppError {
  return new AppError(
    `الوحدة "${unitName}" غير معرفة للصنف "${productName}". أعد تحميل الصنف واختر وحدة مسجلة.`,
    'UNKNOWN_DOCUMENT_UNIT',
    400,
  );
}

export function resolveDocumentUnit(
  productName: string,
  units: StoredSaleUnit[],
  claim: DocumentUnitClaim,
  options: DocumentUnitOptions = {},
): VerifiedDocumentUnit {
  const claimed = normalizeSaleUnitName(claim.unitName);
  const client = claim.unitMultiplier == null ? null : Number(claim.unitMultiplier);
  const agrees = (multiplier: number): boolean => client == null || same(client, multiplier);
  const label = String(claim.unitName || '').trim();

  const carried = (options.kept || []).filter(
    (line) =>
      Number(line.productId) === Number(claim.productId) &&
      normalizeSaleUnitName(line.unitName || 'قطعة') === (claimed || 'قطعة'),
  );
  const keptLine = carried.find((line) => agrees(Number(line.unitMultiplier || 1)));
  if (keptLine) return { multiplier: Number(keptLine.unitMultiplier || 1) };

  const stored = (units || [])
    .map((unit) => ({ ...unit, name: normalizeSaleUnitName(unit.name), multiplier: Number(unit.multiplier) }))
    .filter((unit) => unit.name && Number.isFinite(unit.multiplier) && unit.multiplier > 0);

  if (!claimed) {
    if (client == null || client === 1) return { multiplier: 1 };
    const matches = stored.filter((unit) => same(unit.multiplier, client));
    if (matches.length === 1) return { multiplier: matches[0].multiplier, unitName: matches[0].name };
    throw unknown(productName, String(client));
  }

  const line = options.measures ? measureOf(claim.unitName) : undefined;
  let named = stored.filter((unit) => unit.name === claimed);
  if (!named.length && line) {
    named = stored.filter((unit) => {
      const measure = measureOf(unit.name);
      return measure?.kind === line.kind && measure.factor === line.factor;
    });
  }
  if (named.length) {
    const multipliers = [...new Set(named.map((unit) => unit.multiplier))];
    const match = multipliers.find((multiplier) => agrees(multiplier));
    // A label naming two sizes needs the request to say which one.
    if (match !== undefined && (client != null || multipliers.length === 1)) return { multiplier: match };
    throw changed(productName, label);
  }

  if (line) {
    const base =
      stored.find((unit) => unit.multiplier === 1 && unit.isBaseUnit) || stored.find((u) => u.multiplier === 1);
    // A product with no units counts in the measure's own base (kg, liter, meter, piece).
    const baseMeasure = base
      ? (measureOf(base.name) ?? COUNTED)
      : stored.length
        ? COUNTED
        : { kind: line.kind, factor: 1 };
    if (baseMeasure.kind === line.kind) {
      const multiplier = Number((line.factor / baseMeasure.factor).toFixed(6));
      if (multiplier > 0) {
        if (agrees(multiplier)) return { multiplier };
        throw changed(productName, label);
      }
    }
    if (line.factor !== 1) throw unknown(productName, label);
  }

  if (client == null || client === 1) return { multiplier: 1 };
  throw unknown(productName, label);
}

/**
 * One verified unit per claim, in order, from one tenant-scoped read of
 * the products and their units. A product the tenant does not have gives
 * `undefined`: the caller's own product check refuses it.
 */
export async function resolveDocumentUnits(
  db: any,
  tenantId: string,
  claims: ReadonlyArray<DocumentUnitClaim>,
  options: DocumentUnitOptions = {},
): Promise<Array<VerifiedDocumentUnit | undefined>> {
  const ids = [...new Set(claims.map((claim) => Number(claim.productId)).filter((id) => id > 0))];
  if (!ids.length) return claims.map(() => undefined);
  const products = await db
    .selectFrom('products')
    .select(['id', 'name', 'item_type'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', ids)
    .execute();
  const byId = new Map<number, { name?: string | null; item_type?: string | null }>(
    products.map((row: any) => [Number(row.id), row]),
  );
  const units = await fetchSaleUnitsByProduct(db, tenantId, ids);
  return claims.map((claim) => {
    const product = byId.get(Number(claim.productId));
    if (!product) return undefined;
    if (product.item_type === 'service') return { multiplier: 1 };
    return resolveDocumentUnit(String(product.name || ''), units.get(Number(claim.productId)) || [], claim, options);
  });
}

/** Writes the verified multiplier onto each request line, before anything reads it. */
export async function applyDocumentUnits(
  db: any,
  tenantId: string,
  lines: Array<{ productId: number | string; unitName?: string; unitMultiplier?: number }>,
  options: DocumentUnitOptions = {},
): Promise<void> {
  const verified = await resolveDocumentUnits(db, tenantId, lines, options);
  lines.forEach((line, index) => {
    const unit = verified[index];
    if (!unit) return;
    line.unitMultiplier = unit.multiplier;
    if (unit.unitName) line.unitName = unit.unitName;
  });
}
