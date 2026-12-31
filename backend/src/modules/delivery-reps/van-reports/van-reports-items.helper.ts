import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { matchesFilters, type VanReportContext } from './van-reports-context.helper';
import { classifyCustodyMovements } from './van-reports-custody.helper';
import { roundMoney } from './van-reports-money.helper';
import type { TripDocRow } from './van-reports-query2.helper';

/**
 * «المبيع بالصنف» tab: per item on the van locations behind the
 * period trips — opening (overnight stock), loaded, sold, returned
 * and remaining, so the vehicle count reconciles in one screen
 * (loaded 20, sold 20, remaining 0). Single source of truth: the
 * same stock_movements + classifyCustodyMovements the custody
 * table uses, grouped by product instead of summed per vehicle.
 * Quantities are base units; the real base-unit name rides along.
 */

export interface SoldByItemRow {
  productId: number;
  productName: string;
  unitName: string;
  repName: string;
  vehicleName: string;
  openingQty: number;
  loadedQty: number;
  soldQty: number;
  returnedQty: number;
  remainingQty: number;
}

export interface ItemMovement {
  productId: number;
  movementType: string;
  qty: number;
}

/** Pure aggregation, shared by the fetcher and its spec. */
export function aggregateSoldByItem(
  opening: Array<{ productId: number; qty: number }>,
  movements: ItemMovement[],
): Map<number, { openingQty: number; loadedQty: number; soldQty: number; returnedQty: number; remainingQty: number }> {
  const byProduct = new Map<number, ItemMovement[]>();
  for (const movement of movements) {
    const list = byProduct.get(movement.productId) ?? [];
    list.push(movement);
    byProduct.set(movement.productId, list);
  }
  const openingByProduct = new Map(opening.map((row) => [row.productId, row.qty]));
  const result = new Map();
  for (const productId of new Set([...openingByProduct.keys(), ...byProduct.keys()])) {
    const openingQty = openingByProduct.get(productId) ?? 0;
    const buckets = classifyCustodyMovements(byProduct.get(productId) ?? []);
    const remainingQty =
      openingQty +
      buckets.loadedQty -
      buckets.soldQty +
      buckets.returnedQty -
      buckets.swapOutQty -
      buckets.unloadedQty +
      buckets.adjustmentQty;
    result.set(productId, {
      openingQty: roundMoney(openingQty, 3),
      loadedQty: roundMoney(buckets.loadedQty, 3),
      soldQty: roundMoney(buckets.soldQty, 3),
      returnedQty: roundMoney(buckets.returnedQty, 3),
      remainingQty: roundMoney(remainingQty, 3),
    });
  }
  return result;
}

export async function fetchSoldByItem(
  db: Kysely<Database>,
  ctx: VanReportContext,
  periodTrips: TripDocRow[],
): Promise<SoldByItemRow[]> {
  const locations = new Map<number, { vehicleName: string; repNames: Set<string> }>();
  for (const trip of periodTrips) {
    if (!matchesFilters(trip, ctx.filters)) continue;
    const entry = locations.get(trip.vanLocationId) ?? { vehicleName: '', repNames: new Set<string>() };
    if (trip.vehicleName) entry.vehicleName = trip.vehicleName;
    if (trip.repName) entry.repNames.add(trip.repName);
    locations.set(trip.vanLocationId, entry);
  }
  if (locations.size === 0) return [];
  const locationIds = [...locations.keys()];

  const [openingRows, movementRows] = await Promise.all([
    db
      .selectFrom('stock_movements')
      .select(['location_id as locationId', 'product_id as productId', sql<number>`COALESCE(SUM(qty), 0)`.as('qty')])
      .where('tenant_id', '=', ctx.tenantId)
      .where('location_id', 'in', locationIds)
      .where('product_id', 'is not', null)
      .where('created_at', '<', ctx.range.from)
      .groupBy(['location_id', 'product_id'])
      .execute(),
    db
      .selectFrom('stock_movements')
      .select(['location_id as locationId', 'product_id as productId', 'movement_type as movementType', 'qty'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('location_id', 'in', locationIds)
      .where('product_id', 'is not', null)
      .where('created_at', '>=', ctx.range.from)
      .where('created_at', '<=', ctx.range.to)
      .execute(),
  ]);

  const rows: SoldByItemRow[] = [];
  const productIds = new Set<number>();
  const perLocation = new Map<number, ReturnType<typeof aggregateSoldByItem>>();
  for (const locationId of locationIds) {
    const aggregated = aggregateSoldByItem(
      openingRows
        .filter((row) => Number(row.locationId) === locationId)
        .map((row) => ({ productId: Number(row.productId), qty: Number(row.qty || 0) })),
      movementRows
        .filter((row) => Number(row.locationId) === locationId)
        .map((row) => ({
          productId: Number(row.productId),
          movementType: row.movementType,
          qty: Number(row.qty || 0),
        })),
    );
    perLocation.set(locationId, aggregated);
    for (const productId of aggregated.keys()) productIds.add(productId);
  }
  if (productIds.size === 0) return [];

  const [products, units] = await Promise.all([
    db
      .selectFrom('products')
      .select(['id', 'name'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', 'in', [...productIds])
      .execute(),
    db
      .selectFrom('product_units')
      .select(['product_id as productId', 'name', 'multiplier', 'is_base_unit as isBaseUnit'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('product_id', 'in', [...productIds])
      .execute(),
  ]);
  const nameByProduct = new Map(products.map((row) => [Number(row.id), row.name || '']));
  const unitByProduct = new Map<number, string>();
  for (const unit of units) {
    if (unit.isBaseUnit || Number(unit.multiplier || 1) === 1) {
      const name = String(unit.name || '').trim();
      if (name) unitByProduct.set(Number(unit.productId), name);
    }
  }

  for (const [locationId, aggregated] of perLocation) {
    const meta = locations.get(locationId)!;
    for (const [productId, qty] of aggregated) {
      if (qty.openingQty === 0 && qty.loadedQty === 0 && qty.soldQty === 0 && qty.returnedQty === 0) continue;
      rows.push({
        productId,
        productName: nameByProduct.get(productId) || `#${productId}`,
        unitName: unitByProduct.get(productId) || 'قطعة',
        repName: [...meta.repNames].join('، '),
        vehicleName: meta.vehicleName,
        ...qty,
      });
    }
  }
  return rows.sort((a, b) => b.soldQty - a.soldQty || a.productName.localeCompare(b.productName, 'ar'));
}
