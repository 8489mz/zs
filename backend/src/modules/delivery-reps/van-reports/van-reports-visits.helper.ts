import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { dateKey } from './van-reports-money.helper';
import { classifyVisits, type ClassifiedVisit, type VisitEvidence } from './van-reports.engine';
import { customerRoute, matchesFilters, type TripDims, type VanReportContext } from './van-reports-context.helper';
import type { CollectionDocRow, SaleDocRow } from './van-reports-query.helper';

/**
 * Visit evidence for van reports V1. Four sources merge into one
 * visit per (rep, customer, tenant day): posted van sales, field
 * collections, van_field_visits and van_store_visits. No coverage /
 * planned-visit denominator exists in V1 by contract.
 */

const num = (value: unknown): number => Number(value || 0);
const idOrNull = (value: unknown): number | null => (value == null ? null : Number(value));

export interface VisitRow extends ClassifiedVisit {
  repName: string;
  customerName: string;
  route: string | null;
}

interface RawVisitEvidence extends VisitEvidence, TripDims {
  customerName: string;
  repName: string;
  route: string | null;
}

async function fetchFieldVisitEvidence(db: Kysely<Database>, ctx: VanReportContext): Promise<RawVisitEvidence[]> {
  const rows = await db
    .selectFrom('van_field_visits as v')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 'v.trip_id').onRef('t.tenant_id', '=', 'v.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 'v.tenant_id'),
    )
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 'v.customer_id').onRef('c.tenant_id', '=', 'v.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 'v.rep_id').onRef('dr.tenant_id', '=', 'v.tenant_id'),
    )
    .select([
      'v.rep_id as repId',
      'v.customer_id as customerId',
      'v.visit_type as visitType',
      'v.sale_id as saleId',
      'v.negative_reason as negativeReason',
      'v.visited_at as visitedAt',
      'v.trip_id as tripId',
      'c.name as customerName',
      'c.metadata as customerMetadata',
      'dr.name as repName',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
    ])
    .where('v.tenant_id', '=', ctx.tenantId)
    .where('v.visited_at', '>=', ctx.range.from)
    .where('v.visited_at', '<=', ctx.range.to)
    .execute();
  return rows.map((row) => ({
    repId: num(row.repId),
    customerId: Number(row.customerId),
    day: dateKey(row.visitedAt, ctx.timezone),
    kind: row.visitType === 'negative' ? ('negative' as const) : ('sale' as const),
    reason: row.negativeReason ?? null,
    saleId: idOrNull(row.saleId),
    customerName: row.customerName || '',
    repName: row.repName || '',
    route: customerRoute(row.customerMetadata),
    tripId: idOrNull(row.tripId),
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.branchId),
  }));
}

async function fetchStoreVisitEvidence(db: Kysely<Database>, ctx: VanReportContext): Promise<RawVisitEvidence[]> {
  const rows = await db
    .selectFrom('van_store_visits as v')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 'v.trip_id').onRef('t.tenant_id', '=', 'v.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 'v.tenant_id'),
    )
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 'v.customer_id').onRef('c.tenant_id', '=', 'v.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 'v.rep_id').onRef('dr.tenant_id', '=', 'v.tenant_id'),
    )
    .select([
      'v.rep_id as repId',
      'v.customer_id as customerId',
      'v.customer_name as visitCustomerName',
      'v.check_in_at as checkInAt',
      'v.has_sale as hasSale',
      'v.sale_id as saleId',
      'v.has_collection as hasCollection',
      'v.no_sale_reason as noSaleReason',
      'v.trip_id as tripId',
      'c.name as customerName',
      'c.metadata as customerMetadata',
      'dr.name as repName',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
    ])
    .where('v.tenant_id', '=', ctx.tenantId)
    .where('v.check_in_at', '>=', ctx.range.from)
    .where('v.check_in_at', '<=', ctx.range.to)
    .execute();
  const evidence: RawVisitEvidence[] = [];
  for (const row of rows) {
    const base = {
      repId: num(row.repId),
      customerId: Number(row.customerId),
      day: dateKey(row.checkInAt, ctx.timezone),
      customerName: row.customerName || row.visitCustomerName || '',
      repName: row.repName || '',
      route: customerRoute(row.customerMetadata),
      tripId: idOrNull(row.tripId),
      warehouseId: idOrNull(row.warehouseId),
      vehicleId: idOrNull(row.vehicleId),
      branchId: idOrNull(row.branchId),
    };
    if (row.hasSale) evidence.push({ ...base, kind: 'sale', saleId: idOrNull(row.saleId) });
    if (row.hasCollection) evidence.push({ ...base, kind: 'collection' });
    if (!row.hasSale && !row.hasCollection) {
      evidence.push({ ...base, kind: 'negative', reason: row.noSaleReason ?? null });
    }
  }
  return evidence;
}

/**
 * Classified visits of the period. Sales/collections passed in are the
 * already filter-scoped document rows; visit-table evidence is
 * filter-scoped here through its trip. Names/routes ride along for
 * the visits tab (route = the customer's CURRENT route).
 */
export async function fetchClassifiedVisits(
  db: Kysely<Database>,
  ctx: VanReportContext,
  sales: SaleDocRow[],
  collections: CollectionDocRow[],
): Promise<VisitRow[]> {
  const [fieldEvidence, storeEvidence] = await Promise.all([
    fetchFieldVisitEvidence(db, ctx),
    fetchStoreVisitEvidence(db, ctx),
  ]);
  const names = new Map<string, { customerName: string; repName: string; route: string | null }>();
  const remember = (
    repId: number,
    customerId: number,
    day: string,
    info: { customerName: string; repName: string; route: string | null },
  ) => {
    const key = `${repId}:${customerId}:${day}`;
    const existing = names.get(key);
    if (!existing || (!existing.route && info.route)) names.set(key, info);
  };
  const evidence: VisitEvidence[] = [];
  for (const sale of sales) {
    if (sale.customerId == null) continue;
    const day = dateKey(sale.createdAt, ctx.timezone);
    evidence.push({ repId: sale.repId, customerId: sale.customerId, day, kind: 'sale', saleId: sale.id });
    remember(sale.repId, sale.customerId, day, {
      customerName: sale.customerName,
      repName: sale.repName,
      route: sale.route,
    });
  }
  for (const collection of collections) {
    const day = dateKey(collection.createdAt, ctx.timezone);
    evidence.push({
      repId: collection.repId,
      customerId: collection.customerId,
      day,
      kind: 'collection',
      paymentId: collection.id,
    });
    remember(collection.repId, collection.customerId, day, {
      customerName: collection.customerName,
      repName: collection.repName,
      route: null,
    });
  }
  for (const item of [...fieldEvidence, ...storeEvidence]) {
    if (!matchesFilters(item, ctx.filters)) continue;
    evidence.push(item);
    remember(item.repId, item.customerId, item.day, {
      customerName: item.customerName,
      repName: item.repName,
      route: item.route,
    });
  }
  return classifyVisits(evidence).map((visit) => {
    const info = names.get(`${visit.repId}:${visit.customerId}:${visit.day}`);
    return {
      ...visit,
      repName: info?.repName || '',
      customerName: info?.customerName || '',
      route: info?.route ?? null,
    };
  });
}
