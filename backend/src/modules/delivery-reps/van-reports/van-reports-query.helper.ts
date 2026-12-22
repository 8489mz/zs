import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { customerRoute, matchesFilters, type TripDims, type VanReportContext } from './van-reports-context.helper';

/**
 * Van reports V1 document fetchers, part 1: posted van_sale invoices
 * (with split credit legs from the customer ledger), POS-on-trip
 * count, and field credit collections. Tenant always; warehouse /
 * vehicle / branch resolve through the trip.
 */

const num = (value: unknown): number => Number(value || 0);
const idOrNull = (value: unknown): number | null => (value == null ? null : Number(value));

export interface SaleDocRow extends TripDims {
  id: number;
  invoiceNumber: string;
  createdAt: Date;
  customerId: number | null;
  customerName: string;
  repName: string;
  paymentType: string;
  total: number;
  taxAmount: number;
  splitCreditLeg: number | null;
  route: string | null;
}

/** Posted van_sale invoices in the period, with split credit legs. */
export async function fetchVanSales(db: Kysely<Database>, ctx: VanReportContext): Promise<SaleDocRow[]> {
  const rows = await db
    .selectFrom('sales as s')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 's.van_trip_id').onRef('t.tenant_id', '=', 's.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 's.tenant_id'),
    )
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
    )
    .select([
      's.id',
      's.doc_no as docNo',
      's.created_at as createdAt',
      's.customer_id as customerId',
      's.customer_name as customerName',
      'c.name as joinedCustomerName',
      'c.metadata as customerMetadata',
      's.delivery_rep_id as repId',
      'dr.name as repName',
      's.payment_type as paymentType',
      's.total',
      's.tax_amount as taxAmount',
      's.branch_id as saleBranchId',
      's.van_trip_id as tripId',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as vanBranchId',
      sql<number | null>`(
        SELECT SUM(cl.amount) FROM customer_ledger cl
        WHERE cl.tenant_id = s.tenant_id AND cl.entry_type = 'sale_credit'
          AND cl.reference_type = 'sale' AND cl.reference_id = s.id
      )`.as('splitCreditLeg'),
    ])
    .where('s.tenant_id', '=', ctx.tenantId)
    .where('s.sale_origin', '=', 'van_sale')
    .where('s.status', '=', 'posted')
    .where('s.created_at', '>=', ctx.range.from)
    .where('s.created_at', '<=', ctx.range.to)
    .orderBy('s.created_at', 'desc')
    .limit(10000)
    .execute();
  return rows.map((row) => ({
    id: Number(row.id),
    invoiceNumber: row.docNo || `#${row.id}`,
    createdAt: row.createdAt,
    customerId: idOrNull(row.customerId),
    customerName: row.joinedCustomerName || row.customerName || '',
    repId: num(row.repId),
    repName: row.repName || '',
    paymentType: row.paymentType,
    total: num(row.total),
    taxAmount: num(row.taxAmount),
    splitCreditLeg: row.splitCreditLeg == null ? null : num(row.splitCreditLeg),
    route: customerRoute(row.customerMetadata),
    tripId: idOrNull(row.tripId),
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.vanBranchId ?? row.saleBranchId),
  }));
}

/** POS (non van_sale) invoices attributed to a trip in the period. */
export async function fetchPosOnTripCount(db: Kysely<Database>, ctx: VanReportContext): Promise<number> {
  const rows = await db
    .selectFrom('sales as s')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 's.van_trip_id').onRef('t.tenant_id', '=', 's.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 's.tenant_id'),
    )
    .select([
      's.delivery_rep_id as repId',
      's.van_trip_id as tripId',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
    ])
    .where('s.tenant_id', '=', ctx.tenantId)
    .where('s.status', '=', 'posted')
    .where('s.van_trip_id', 'is not', null)
    .where((eb) => eb.or([eb('s.sale_origin', 'is', null), eb('s.sale_origin', '!=', 'van_sale')]))
    .where('s.created_at', '>=', ctx.range.from)
    .where('s.created_at', '<=', ctx.range.to)
    .execute();
  return rows.filter((row) =>
    matchesFilters(
      {
        repId: num(row.repId),
        tripId: idOrNull(row.tripId),
        warehouseId: idOrNull(row.warehouseId),
        vehicleId: idOrNull(row.vehicleId),
        branchId: idOrNull(row.branchId),
      },
      ctx.filters,
    ),
  ).length;
}

export interface CollectionDocRow extends TripDims {
  id: number;
  createdAt: Date;
  customerId: number;
  customerName: string;
  repName: string;
  paymentChannel: string;
  amount: number;
}

/** Field credit collections: customer_payments carrying a van trip. */
export async function fetchCollections(db: Kysely<Database>, ctx: VanReportContext): Promise<CollectionDocRow[]> {
  const rows = await db
    .selectFrom('customer_payments as p')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 'p.van_trip_id').onRef('t.tenant_id', '=', 'p.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 'p.tenant_id'),
    )
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 'p.customer_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 'p.rep_id').onRef('dr.tenant_id', '=', 'p.tenant_id'),
    )
    .select([
      'p.id',
      'p.created_at as createdAt',
      'p.customer_id as customerId',
      'c.name as customerName',
      'p.rep_id as repId',
      'dr.name as repName',
      'p.payment_channel as paymentChannel',
      'p.amount',
      'p.van_trip_id as tripId',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
    ])
    .where('p.tenant_id', '=', ctx.tenantId)
    .where('p.van_trip_id', 'is not', null)
    .where('p.created_at', '>=', ctx.range.from)
    .where('p.created_at', '<=', ctx.range.to)
    .orderBy('p.created_at', 'desc')
    .limit(10000)
    .execute();
  return rows.map((row) => ({
    id: Number(row.id),
    createdAt: row.createdAt,
    customerId: Number(row.customerId),
    customerName: row.customerName || '',
    repId: num(row.repId),
    repName: row.repName || '',
    paymentChannel: row.paymentChannel || 'cash',
    amount: num(row.amount),
    tripId: idOrNull(row.tripId),
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.branchId),
  }));
}
