import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { TripDims, VanReportContext } from './van-reports-context.helper';
import { fetchInvoiceReturns } from './van-reports-invoice-returns.helper';

/**
 * Van reports V1 fetchers, part 2: field returns, trips of the period,
 * settled-trip shortage/overage, damaged-swap price differences and
 * the van-rep roster. Same rules as part 1: tenant always, warehouse /
 * vehicle / branch through the trip, branch = van location's branch.
 */

const num = (value: unknown): number => Number(value || 0);
const idOrNull = (value: unknown): number | null => (value == null ? null : Number(value));

export interface ReturnDocRow extends TripDims {
  id: number;
  createdAt: Date;
  approvedAt: Date | string | null;
  customerId: number;
  customerName: string;
  repName: string;
  status: string;
  refundMethod: string;
  reason: string;
  totalAmount: number;
  taxShare: number;
  /** 'field' = van_field_returns; 'invoice' = return document of a van_sale invoice. */
  source: 'field' | 'invoice';
  /** Refund split, set for invoice returns only (from refund_allocations). */
  cashAmount?: number;
  creditAmount?: number;
}

async function fetchReturnsByStatus(
  db: Kysely<Database>,
  ctx: VanReportContext,
  status: 'approved' | 'pending_approval',
): Promise<ReturnDocRow[]> {
  let query = db
    .selectFrom('van_field_returns as r')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 'r.trip_id').onRef('t.tenant_id', '=', 'r.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 'r.tenant_id'),
    )
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 'r.customer_id').onRef('c.tenant_id', '=', 'r.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 'r.rep_id').onRef('dr.tenant_id', '=', 'r.tenant_id'),
    )
    .leftJoin('sales as s', (join) => join.onRef('s.id', '=', 'r.sale_id').onRef('s.tenant_id', '=', 'r.tenant_id'))
    .select([
      'r.id',
      'r.created_at as createdAt',
      'r.approved_at as approvedAt',
      'r.customer_id as customerId',
      'c.name as customerName',
      'r.rep_id as repId',
      'dr.name as repName',
      'r.status',
      'r.refund_method as refundMethod',
      'r.return_reason as reason',
      'r.total_amount as totalAmount',
      'r.trip_id as tripId',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
      sql<number>`CASE WHEN s.id IS NOT NULL AND s.total > 0
        THEN r.total_amount * s.tax_amount / s.total ELSE 0 END`.as('taxShare'),
    ])
    .where('r.tenant_id', '=', ctx.tenantId)
    .where('r.status', '=', status);
  if (status === 'approved') {
    // Return-tax/date basis unified with the general reports helper:
    // coalesce(approved_at, created_at) on both surfaces.
    query = query
      .where(sql<boolean>`coalesce(r.approved_at, r.created_at) >= ${ctx.range.from}`)
      .where(sql<boolean>`coalesce(r.approved_at, r.created_at) <= ${ctx.range.to}`);
  } else {
    // Pending returns share the tab cohort everywhere (overview +
    // tab + export): created inside the period, never all-time.
    query = query.where('r.created_at', '>=', ctx.range.from).where('r.created_at', '<=', ctx.range.to);
  }
  const rows = await query.orderBy('r.created_at', 'desc').limit(5000).execute();
  return rows.map((row) => ({
    id: Number(row.id),
    createdAt: row.createdAt,
    approvedAt: row.approvedAt ?? null,
    customerId: Number(row.customerId),
    customerName: row.customerName || '',
    repId: num(row.repId),
    repName: row.repName || '',
    status: row.status,
    refundMethod: row.refundMethod || 'credit',
    reason: row.reason || '',
    totalAmount: num(row.totalAmount),
    taxShare: num(row.taxShare),
    source: 'field' as const,
    tripId: idOrNull(row.tripId),
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.branchId),
  }));
}

/** Approved field returns plus return documents of van_sale invoices. */
export async function fetchApprovedReturns(db: Kysely<Database>, ctx: VanReportContext): Promise<ReturnDocRow[]> {
  const [field, invoice] = await Promise.all([fetchReturnsByStatus(db, ctx, 'approved'), fetchInvoiceReturns(db, ctx)]);
  return [...field, ...invoice];
}
export const fetchPendingReturns = (db: Kysely<Database>, ctx: VanReportContext) =>
  fetchReturnsByStatus(db, ctx, 'pending_approval');

/** Returns tab rows: approved + pending in the period (by creation for pending). */
export async function fetchReturnsTabRows(db: Kysely<Database>, ctx: VanReportContext): Promise<ReturnDocRow[]> {
  const [approved, pending] = await Promise.all([fetchApprovedReturns(db, ctx), fetchPendingReturns(db, ctx)]);
  return [...approved, ...pending].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export interface TripDocRow extends TripDims {
  id: number;
  repName: string;
  businessDay: string | null;
  status: string;
  settlementStatus: string;
  cashCollected: number;
  expenses: number;
  vehicleName: string;
  warehouseName: string;
  vanLocationId: number;
  openedAt: Date;
  closedAt: Date | string | null;
}

/** Trips whose business_day falls in the period. */
export async function fetchPeriodTrips(db: Kysely<Database>, ctx: VanReportContext): Promise<TripDocRow[]> {
  const rows = await db
    .selectFrom('van_sales_trips as t')
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('stock_locations as wh', (join) =>
      join.onRef('wh.id', '=', 't.source_warehouse_id').onRef('wh.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('fleet_vehicles as fv', (join) =>
      join.onRef('fv.id', '=', 't.vehicle_id').onRef('fv.tenant_id', '=', 't.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 't.rep_id').onRef('dr.tenant_id', '=', 't.tenant_id'),
    )
    .select([
      't.id',
      't.rep_id as repId',
      'dr.name as repName',
      't.business_day as businessDay',
      't.status',
      't.settlement_status as settlementStatus',
      't.cash_collected as cashCollected',
      't.vehicle_id as vehicleId',
      'fv.plate_number as plateNumber',
      'fv.model_name as modelName',
      't.source_warehouse_id as warehouseId',
      'wh.name as warehouseName',
      'vl.branch_id as branchId',
      't.van_location_id as vanLocationId',
      't.opened_at as openedAt',
      't.closed_at as closedAt',
      sql<number>`COALESCE((
        SELECT SUM(e.amount) FROM van_trip_expenses e
        WHERE e.tenant_id = t.tenant_id AND e.trip_id = t.id
      ), 0)`.as('expenses'),
    ])
    .where('t.tenant_id', '=', ctx.tenantId)
    .where('t.business_day', '>=', ctx.range.fromDate)
    .where('t.business_day', '<=', ctx.range.toDate)
    .orderBy('t.business_day', 'desc')
    .orderBy('t.id', 'desc')
    .execute();
  return rows.map((row) => ({
    id: Number(row.id),
    repId: num(row.repId),
    repName: row.repName || '',
    businessDay: row.businessDay ?? null,
    status: row.status,
    settlementStatus: row.settlementStatus || 'open',
    cashCollected: num(row.cashCollected),
    expenses: num(row.expenses),
    vehicleName: [row.modelName, row.plateNumber].filter(Boolean).join(' ').trim(),
    warehouseName: row.warehouseName || '',
    vanLocationId: Number(row.vanLocationId),
    openedAt: row.openedAt,
    closedAt: row.closedAt ?? null,
    tripId: Number(row.id),
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.branchId),
  }));
}

export interface SettlementDocRow extends TripDims {
  id: number;
  repName: string;
  tripId: number;
  entryType: string;
  amount: number;
  status: string;
}

/**
 * Shortage/overage for the period's settled trips, by trip
 * business_day (owner decision 2026-12-22: keep business_day, never
 * closed_at / settlement date — a trip opened day 1 and settled
 * day 2 reports its shortage on day 1 once settled). The settlement
 * row status is deliberately NOT filtered: a cash shortage stays
 * 'pending' while an overage is 'settled', and both belong to the
 * trip's business day.
 */
export async function fetchSettledShortageOverage(
  db: Kysely<Database>,
  ctx: VanReportContext,
): Promise<SettlementDocRow[]> {
  const rows = await db
    .selectFrom('van_rep_financial_settlements as s')
    .innerJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 's.trip_id').onRef('t.tenant_id', '=', 's.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 's.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 's.rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
    )
    .select([
      's.id',
      's.rep_id as repId',
      'dr.name as repName',
      's.trip_id as tripId',
      's.entry_type as entryType',
      's.amount',
      's.status',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
    ])
    .where('s.tenant_id', '=', ctx.tenantId)
    .where('t.status', '=', 'settled')
    // Cohort unified with overview/trips tab: the trip business_day,
    // never closed_at (a trip closed after midnight belongs to its
    // business day on every surface).
    .where('t.business_day', '>=', ctx.range.fromDate)
    .where('t.business_day', '<=', ctx.range.toDate)
    .where('s.entry_type', 'in', ['cash_shortage', 'cash_overage'])
    .execute();
  return rows.map((row) => ({
    id: Number(row.id),
    repId: num(row.repId),
    repName: row.repName || '',
    tripId: Number(row.tripId),
    entryType: row.entryType,
    amount: num(row.amount),
    status: row.status,
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.branchId),
  }));
}

export interface SwapDocRow extends TripDims {
  repId: number;
  priceDifference: number;
}

/** Approved damaged-swap price differences in the period (by approval). */
export async function fetchApprovedSwaps(db: Kysely<Database>, ctx: VanReportContext): Promise<SwapDocRow[]> {
  const rows = await db
    .selectFrom('van_damaged_swaps as w')
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 'w.trip_id').onRef('t.tenant_id', '=', 'w.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 'w.tenant_id'),
    )
    .select([
      'w.rep_id as repId',
      'w.price_difference as priceDifference',
      'w.trip_id as tripId',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as branchId',
    ])
    .where('w.tenant_id', '=', ctx.tenantId)
    .where('w.status', '=', 'approved')
    .where('w.price_difference', '!=', 0)
    .where('w.approved_at', '>=', ctx.range.from)
    .where('w.approved_at', '<=', ctx.range.to)
    .execute();
  return rows.map((row) => ({
    repId: num(row.repId),
    priceDifference: num(row.priceDifference),
    tripId: idOrNull(row.tripId),
    warehouseId: idOrNull(row.warehouseId),
    vehicleId: idOrNull(row.vehicleId),
    branchId: idOrNull(row.branchId),
  }));
}

export interface VanRepRow {
  id: number;
  name: string;
  isActive: boolean;
  branchId: number | null;
}

/** Van reps of the tenant (flag or rep_type), active and historical. */
export async function fetchVanReps(db: Kysely<Database>, tenantId: string): Promise<VanRepRow[]> {
  const rows = await db
    .selectFrom('delivery_representatives')
    .select(['id', 'name', 'is_active as isActive', 'branch_id as branchId'])
    .where('tenant_id', '=', tenantId)
    .where((eb) => eb.or([eb('is_van_rep', '=', true), eb('rep_type', 'in', ['van', 'both'])]))
    .orderBy('name', 'asc')
    .execute();
  return rows.map((row) => ({
    id: Number(row.id),
    name: row.name || '',
    isActive: Boolean(row.isActive),
    branchId: idOrNull(row.branchId),
  }));
}
