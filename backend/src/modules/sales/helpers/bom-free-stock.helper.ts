import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { previewAssignedLocationStockQty } from '../../../common/utils/location-stock-ledger';
import { AppError } from '../../../common/errors/app-error';
import { roundBaseQty } from '../../../common/utils/unit-base-qty.util';

/**
 * Finished stock not yet claimed, per product, shared by every line and
 * nested component of one autoProduceShortfall call: each line carries
 * the full balance, so claims must be taken from the shared map or two
 * lines would both spend the same finished stock.
 */
export type BomFreeStock = Map<number, number>;

export function seedBomFreeStock(
  freeStock: BomFreeStock,
  items: Array<{ productId: number; availableQty: number; hasBOM?: boolean; bomId?: number }>,
): void {
  // Seeded before any production, so a meal that uses another sold product
  // as a component takes it from the same balance.
  for (const item of items) {
    if (item.hasBOM && item.bomId && !freeStock.has(item.productId)) {
      freeStock.set(item.productId, item.availableQty);
    }
  }
}

/** Claim this line's required qty from free stock; returns the shortfall to produce. */
export function claimBomFreeStock(
  freeStock: BomFreeStock,
  item: { productId: number; requiredQty: number; availableQty: number },
): number {
  const free = freeStock.get(item.productId) ?? item.availableQty;
  const shortfall = item.requiredQty - free;
  freeStock.set(item.productId, Number((Math.max(free, item.requiredQty) - item.requiredQty).toFixed(3)));
  return shortfall;
}

export async function resolveComponentFreeStock(
  trx: Kysely<Database> | Transaction<Database>,
  freeStock: BomFreeStock,
  componentId: number,
  scope: { tenantId: string; accountId: string },
  branchId: number | null,
  locationId: number | null,
): Promise<number> {
  return (
    freeStock.get(componentId) ??
    (await previewAssignedLocationStockQty(trx, {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      productId: componentId,
      branchId,
      locationId: locationId || 0,
    }))
  );
}

/** A recursive production records its own claim; otherwise settle it here. */
export function settleComponentClaim(
  freeStock: BomFreeStock,
  componentId: number,
  componentStock: number,
  requiredMaterialQty: number,
  claimRecorded: boolean,
): void {
  if (!claimRecorded && freeStock.has(componentId)) {
    freeStock.set(componentId, Number((componentStock - requiredMaterialQty).toFixed(3)));
  }
}

/** Active sub-recipe for a component that is short, or null when stock covers it. */
export async function findSubBomIdIfShort(
  trx: Kysely<Database> | Transaction<Database>,
  componentId: number,
  tenantId: string,
  componentStock: number,
  requiredMaterialQty: number,
): Promise<number | null> {
  if (componentStock >= requiredMaterialQty) return null;
  const subBom = await trx
    .selectFrom('manufacturing_boms')
    .select(['id', 'is_active'])
    .where('product_id', '=', componentId)
    .where('is_active', '=', true)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .executeTakeFirst();
  return subBom ? Number(subBom.id) : null;
}

/** The meal's active recipe header, or a fail-closed 409 when it is unusable. */
export async function loadRestaurantBom(
  trx: Kysely<Database> | Transaction<Database>,
  bomId: number,
  productId: number,
  tenantId: string,
) {
  const bom = await trx
    .selectFrom('manufacturing_boms')
    .select(['expected_cost', 'quantity', 'overhead_cost', 'is_active'])
    .where('id', '=', bomId)
    .where('product_id', '=', productId)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .executeTakeFirst();
  if (!bom || !bom.is_active || !Number.isFinite(Number(bom.quantity)) || Number(bom.quantity) <= 0) {
    throw new AppError('الوجبة مرتبطة بوصفة BOM غير صالحة أو غير نشطة', 'RESTAURANT_BOM_INVALID', 409);
  }
  return bom;
}

export async function loadRestaurantBomLines(
  trx: Kysely<Database> | Transaction<Database>,
  bomId: number,
  tenantId: string,
) {
  const bomLines = await trx
    .selectFrom('manufacturing_bom_lines as l')
    .innerJoin('products as p', (join: any) =>
      join.onRef('p.id', '=', 'l.component_product_id').on('p.tenant_id', '=', tenantId),
    )
    .select([
      'l.component_product_id',
      'l.quantity',
      'l.unit_multiplier',
      'l.expected_cost',
      'l.waste_percentage',
      'p.name as component_name',
    ])
    .where('l.bom_id', '=', bomId)
    .where('l.tenant_id', '=', tenantId)
    .execute();
  if (!bomLines.length) {
    throw new AppError('وصفة الوجبة لا تحتوي على خامات', 'RESTAURANT_BOM_EMPTY', 409);
  }
  return bomLines;
}

/** Base-unit material qty for one recipe line at this production scale. */
export function requiredBomMaterialQty(
  line: { quantity: unknown; unit_multiplier: unknown; waste_percentage: unknown },
  baseShortfall: number,
  bomQuantity: number,
): number {
  const wasteFactor = 1 / (1 - Number(line.waste_percentage || 0) / 100);
  const lineMultiplier = Number(line.unit_multiplier || 1);
  const quantityConsumedInSelectedUnit = Number(line.quantity) * wasteFactor * (baseShortfall / bomQuantity);
  const requiredMaterialQty = roundBaseQty(quantityConsumedInSelectedUnit, lineMultiplier);
  if (
    !Number.isFinite(requiredMaterialQty) ||
    requiredMaterialQty <= 0 ||
    !Number.isFinite(Number(line.waste_percentage)) ||
    Number(line.waste_percentage) < 0 ||
    Number(line.waste_percentage) >= 100
  ) {
    throw new AppError('معدل استهلاك أو نسبة هدر الوصفة غير صالحة', 'RESTAURANT_BOM_QUANTITY_INVALID', 409);
  }
  return requiredMaterialQty;
}
