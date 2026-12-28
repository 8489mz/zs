import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { isBranchInScope, matchesFilters, type VanReportContext } from './van-reports-context.helper';
import type { TripDocRow } from './van-reports-query2.helper';
import { roundMoney } from './van-reports-money.helper';

/**
 * Vehicle custody for the trips tab: every stock_movement on the van
 * location, classified, over an opening balance taken from movements
 * before the period (overnight stock has no load movement, so the
 * opening must come from history). The book balance is reconciled
 * against product_location_stock and the variance is shown, never
 * hidden. Damaged goods that bypassed the van into the quarantine /
 * damaged location are a separate line, attributed through the
 * return / trip reference on the movement.
 */

export interface CustodyRow {
  locationId: number;
  vehicleName: string;
  openingQty: number;
  loadedQty: number;
  soldQty: number;
  returnedQty: number;
  swapOutQty: number;
  unloadedQty: number;
  adjustmentQty: number;
  expectedQty: number;
  actualQty: number;
  varianceQty: number;
  damagedToQuarantineQty: number;
}

const LOADED_TYPES = new Set(['van_load_in', 'van_transfer_in']);
const SOLD_TYPES = new Set(['van_sale', 'sale', 'sale_cancel', 'sale_edit', 'sale_edit_reversal']);
// Provisional return stock is physically in the vehicle from submit
// (sellable before approval), so custody counts it as returned; the
// rejection reversal nets it back out. Approval moves no stock again.
const RETURNED_TYPES = new Set([
  'van_sale_return',
  'sale_return',
  'van_sale_return_provisional',
  'van_sale_return_provisional_reversal',
  'van_sale_return_provisional_correction',
]);
const SWAP_OUT_TYPES = new Set(['van_swap_out']);
const UNLOADED_TYPES = new Set(['van_unload_out', 'van_transfer_out']);

export interface CustodyBuckets {
  loadedQty: number;
  soldQty: number;
  returnedQty: number;
  swapOutQty: number;
  unloadedQty: number;
  adjustmentQty: number;
}

/**
 * Partition period movements into custody buckets. Sold / swap-out /
 * unloaded are positive magnitudes (net of cancellations and edits);
 * adjustment keeps its sign. Identity:
 * opening + loaded − sold + returned − swapOut − unloaded + adjustment
 * = opening + Σ(all movement qty).
 */
export function classifyCustodyMovements(movements: Array<{ movementType: string; qty: number }>): CustodyBuckets {
  const buckets: CustodyBuckets = {
    loadedQty: 0,
    soldQty: 0,
    returnedQty: 0,
    swapOutQty: 0,
    unloadedQty: 0,
    adjustmentQty: 0,
  };
  for (const movement of movements) {
    const qty = Number(movement.qty || 0);
    if (LOADED_TYPES.has(movement.movementType)) buckets.loadedQty += qty;
    else if (SOLD_TYPES.has(movement.movementType)) buckets.soldQty -= qty;
    else if (RETURNED_TYPES.has(movement.movementType)) buckets.returnedQty += qty;
    else if (SWAP_OUT_TYPES.has(movement.movementType)) buckets.swapOutQty -= qty;
    else if (UNLOADED_TYPES.has(movement.movementType)) buckets.unloadedQty -= qty;
    else buckets.adjustmentQty += qty;
  }
  return buckets;
}

const roundQty = (value: number) => roundMoney(value, 3);

/** Damaged-to-quarantine qty per van location, via movement references. */
async function fetchDamagedToQuarantine(db: Kysely<Database>, ctx: VanReportContext): Promise<Map<number, number>> {
  const rows = await db
    .selectFrom('stock_movements as m')
    .innerJoin('stock_locations as loc', (join) =>
      join.onRef('loc.id', '=', 'm.location_id').onRef('loc.tenant_id', '=', 'm.tenant_id'),
    )
    .select([
      'm.qty',
      'm.movement_type as movementType',
      'm.reference_type as referenceType',
      'm.reference_id as referenceId',
    ])
    .where('m.tenant_id', '=', ctx.tenantId)
    .where('loc.location_type', 'in', ['damaged', 'quarantine'])
    .where('m.movement_type', 'in', ['van_sale_return', 'van_swap_damaged_in'])
    .where('m.created_at', '>=', ctx.range.from)
    .where('m.created_at', '<=', ctx.range.to)
    .execute();
  const returnIds = rows
    .filter((row) => row.referenceType === 'van_field_return' && row.referenceId != null)
    .map((row) => Number(row.referenceId));
  const tripIds = rows
    .filter((row) => row.referenceType === 'van_sales_trip' && row.referenceId != null)
    .map((row) => Number(row.referenceId));
  const [returns, trips] = await Promise.all([
    returnIds.length
      ? db
          .selectFrom('van_field_returns')
          .select(['id', 'trip_id as tripId'])
          .where('tenant_id', '=', ctx.tenantId)
          .where('id', 'in', [...new Set(returnIds)])
          .execute()
      : Promise.resolve([]),
    tripIds.length
      ? db
          .selectFrom('van_sales_trips')
          .select(['id', 'van_location_id as vanLocationId'])
          .where('tenant_id', '=', ctx.tenantId)
          .where('id', 'in', [...new Set(tripIds)])
          .execute()
      : Promise.resolve([]),
  ]);
  const tripByReturn = new Map(returns.map((row) => [Number(row.id), Number(row.tripId)]));
  const locationByTrip = new Map(trips.map((row) => [Number(row.id), Number(row.vanLocationId)]));
  // Returns resolve to trips too; fetch those trips' locations.
  const extraTripIds = [...new Set([...tripByReturn.values()])].filter((id) => !locationByTrip.has(id));
  if (extraTripIds.length) {
    const extra = await db
      .selectFrom('van_sales_trips')
      .select(['id', 'van_location_id as vanLocationId'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', 'in', extraTripIds)
      .execute();
    for (const row of extra) locationByTrip.set(Number(row.id), Number(row.vanLocationId));
  }
  const byLocation = new Map<number, number>();
  for (const row of rows) {
    const tripId =
      row.referenceType === 'van_sales_trip'
        ? Number(row.referenceId)
        : row.referenceType === 'van_field_return'
          ? tripByReturn.get(Number(row.referenceId))
          : undefined;
    const locationId = tripId != null ? locationByTrip.get(tripId) : undefined;
    if (locationId == null) continue;
    byLocation.set(locationId, (byLocation.get(locationId) ?? 0) + Number(row.qty || 0));
  }
  return byLocation;
}

/**
 * Custody rows for the van locations behind the period trips (after
 * filters). A vehicle filter with no period trip still shows that
 * vehicle's custody.
 */
export async function fetchCustody(
  db: Kysely<Database>,
  ctx: VanReportContext,
  periodTrips: TripDocRow[],
): Promise<CustodyRow[]> {
  const locations = new Map<number, string>();
  for (const trip of periodTrips) {
    if (!matchesFilters(trip, ctx.filters)) continue;
    if (!locations.has(trip.vanLocationId) || trip.vehicleName) {
      locations.set(trip.vanLocationId, trip.vehicleName || locations.get(trip.vanLocationId) || '');
    }
  }
  if (ctx.filters.vehicleId != null && locations.size === 0) {
    const vehicle = await db
      .selectFrom('fleet_vehicles')
      .select(['plate_number as plateNumber', 'model_name as modelName', 'van_location_id as vanLocationId'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', ctx.filters.vehicleId)
      .executeTakeFirst();
    const vehicleLocation =
      vehicle?.vanLocationId == null || !ctx.filters.branchScopeIds
        ? null
        : await db
            .selectFrom('stock_locations')
            .select(['branch_id as branchId'])
            .where('tenant_id', '=', ctx.tenantId)
            .where('id', '=', Number(vehicle.vanLocationId))
            .executeTakeFirst();
    if (vehicle?.vanLocationId != null && isBranchInScope(ctx.filters, vehicleLocation?.branchId)) {
      locations.set(
        Number(vehicle.vanLocationId),
        [vehicle.modelName, vehicle.plateNumber].filter(Boolean).join(' ').trim(),
      );
    }
  }
  if (locations.size === 0) return [];
  const locationIds = [...locations.keys()];

  const [openingRows, movementRows, actualRows, damagedByLocation] = await Promise.all([
    db
      .selectFrom('stock_movements')
      .select(['location_id as locationId', sql<number>`COALESCE(SUM(qty), 0)`.as('qty')])
      .where('tenant_id', '=', ctx.tenantId)
      .where('location_id', 'in', locationIds)
      .where('created_at', '<', ctx.range.from)
      .groupBy('location_id')
      .execute(),
    db
      .selectFrom('stock_movements')
      .select(['location_id as locationId', 'movement_type as movementType', 'qty'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('location_id', 'in', locationIds)
      .where('created_at', '>=', ctx.range.from)
      .where('created_at', '<=', ctx.range.to)
      .execute(),
    db
      .selectFrom('product_location_stock')
      .select(['location_id as locationId', sql<number>`COALESCE(SUM(qty), 0)`.as('qty')])
      .where('tenant_id', '=', ctx.tenantId)
      .where('location_id', 'in', locationIds)
      .groupBy('location_id')
      .execute(),
    fetchDamagedToQuarantine(db, ctx),
  ]);

  const openingByLocation = new Map(openingRows.map((row) => [Number(row.locationId), Number(row.qty || 0)]));
  const actualByLocation = new Map(actualRows.map((row) => [Number(row.locationId), Number(row.qty || 0)]));
  const movementsByLocation = new Map<number, Array<{ movementType: string; qty: number }>>();
  for (const row of movementRows) {
    const list = movementsByLocation.get(Number(row.locationId)) ?? [];
    list.push({ movementType: row.movementType, qty: Number(row.qty || 0) });
    movementsByLocation.set(Number(row.locationId), list);
  }

  return locationIds.map((locationId) => {
    const openingQty = openingByLocation.get(locationId) ?? 0;
    const buckets = classifyCustodyMovements(movementsByLocation.get(locationId) ?? []);
    const expectedQty =
      openingQty +
      buckets.loadedQty -
      buckets.soldQty +
      buckets.returnedQty -
      buckets.swapOutQty -
      buckets.unloadedQty +
      buckets.adjustmentQty;
    const actualQty = actualByLocation.get(locationId) ?? 0;
    return {
      locationId,
      vehicleName: locations.get(locationId) || '',
      openingQty: roundQty(openingQty),
      loadedQty: roundQty(buckets.loadedQty),
      soldQty: roundQty(buckets.soldQty),
      returnedQty: roundQty(buckets.returnedQty),
      swapOutQty: roundQty(buckets.swapOutQty),
      unloadedQty: roundQty(buckets.unloadedQty),
      adjustmentQty: roundQty(buckets.adjustmentQty),
      expectedQty: roundQty(expectedQty),
      actualQty: roundQty(actualQty),
      varianceQty: roundQty(actualQty - expectedQty),
      damagedToQuarantineQty: roundQty(damagedByLocation.get(locationId) ?? 0),
    };
  });
}
