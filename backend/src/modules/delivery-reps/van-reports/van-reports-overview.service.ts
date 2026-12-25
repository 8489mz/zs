import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import type { Database } from '../../../database/database.types';
import { scopeReportQuery } from '../../../common/utils/report-branch-scope.util';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { dateKey, roundMoney } from './van-reports-money.helper';
import { aggregateVanReports } from './van-reports-aggregate.engine';
import { VAN_LOAD_SOURCE_LOCATION_TYPES } from '../services/van-requisitions-driver-warehouses.helper';
import {
  customerRoute,
  isBranchInScope,
  isUnlinkedExcluded,
  matchesFilters,
  resolveVanReportContext,
  type VanReportContext,
  type VanReportQuery,
} from './van-reports-context.helper';
import { fetchCollections, fetchPosOnTripCount, fetchVanSales } from './van-reports-query.helper';
import {
  fetchApprovedReturns,
  fetchApprovedSwaps,
  fetchPendingReturns,
  fetchPeriodTrips,
  fetchSettledShortageOverage,
  fetchVanReps,
  type VanRepRow,
} from './van-reports-query2.helper';
import { fetchClassifiedVisits } from './van-reports-visits.helper';

/**
 * Van distribution reports V1 — filters + overview (exceptions strip,
 * cards, per-rep table, totals). Read-only. Route filtering applies
 * only to the sales/visits tabs, never to the overview.
 */
@Injectable()
export class VanReportsOverviewService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async getFilters(auth: AuthContext) {
    const { tenantId } = requireTenantScope(auth);
    const scoped = await scopeReportQuery(this.db, auth, {} as VanReportQuery);
    const ctx = await resolveVanReportContext(this.db, tenantId, scoped);
    const inScope = (branchId: unknown) => isBranchInScope(ctx.filters, branchId == null ? null : Number(branchId));
    const [reps, warehouses, vehicles, branches, customers] = await Promise.all([
      fetchVanReps(this.db, tenantId),
      this.db
        .selectFrom('stock_locations')
        .select(['id', 'name', 'branch_id as branchId'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES])
        .orderBy('name', 'asc')
        .execute(),
      this.db
        .selectFrom('fleet_vehicles')
        .select(['id', 'plate_number as plateNumber', 'model_name as modelName', 'branch_id as branchId'])
        .where('tenant_id', '=', tenantId)
        .orderBy('id', 'asc')
        .execute(),
      this.db
        .selectFrom('branches')
        .select(['id', 'name'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .orderBy('name', 'asc')
        .execute(),
      this.db
        .selectFrom('customers')
        .select(['metadata'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .execute(),
    ]);
    const routes = [...new Set(customers.map((row) => customerRoute(row.metadata)).filter(Boolean))] as string[];
    routes.sort((a, b) => a.localeCompare(b, 'ar'));
    const permissions = auth.permissions ?? [];
    return {
      reps: reps.filter((rep) => rep.isActive && inScope(rep.branchId)).map((rep) => ({ id: rep.id, name: rep.name })),
      warehouses: warehouses
        .filter((row) => inScope(row.branchId))
        .map((row) => ({ id: Number(row.id), name: row.name })),
      showWarehouseFilter: warehouses.filter((row) => inScope(row.branchId)).length > 1,
      vehicles: vehicles
        .filter((row) => inScope(row.branchId))
        .map((row) => ({
          id: Number(row.id),
          name: [row.modelName, row.plateNumber].filter(Boolean).join(' ').trim() || `#${row.id}`,
        })),
      branches: branches.filter((row) => inScope(row.id)).map((row) => ({ id: Number(row.id), name: row.name })),
      routes,
      timezone: ctx.timezone,
      weekStartDay: ctx.weekStartDay,
      canManageReturns: permissions.includes('*') || permissions.includes('deliveryRepsAdmin'),
    };
  }

  async getOverview(auth: AuthContext, query: VanReportQuery) {
    const { tenantId } = requireTenantScope(auth);
    const scopedQuery = await scopeReportQuery(this.db, auth, query);
    const ctx = await resolveVanReportContext(this.db, tenantId, scopedQuery);
    const [sales, collections, approvedReturns, pendingReturns, trips, settlements, swaps, posOnTripCount, reps] =
      await Promise.all([
        fetchVanSales(this.db, ctx),
        fetchCollections(this.db, ctx),
        fetchApprovedReturns(this.db, ctx),
        fetchPendingReturns(this.db, ctx),
        fetchPeriodTrips(this.db, ctx),
        fetchSettledShortageOverage(this.db, ctx),
        fetchApprovedSwaps(this.db, ctx),
        fetchPosOnTripCount(this.db, ctx),
        fetchVanReps(this.db, tenantId),
      ]);

    const scopedSales = sales.filter((row) => matchesFilters(row, ctx.filters));
    const scopedCollections = collections.filter((row) => matchesFilters(row, ctx.filters));
    const scopedReturns = approvedReturns.filter((row) => matchesFilters(row, ctx.filters));
    const scopedPending = pendingReturns.filter((row) => matchesFilters(row, ctx.filters));
    const unlinkedCount = [...sales, ...collections, ...approvedReturns].filter((row) =>
      isUnlinkedExcluded(row, ctx.filters),
    ).length;

    const visits = await fetchClassifiedVisits(this.db, ctx, scopedSales, scopedCollections);
    const exceptions = await this.buildExceptions(ctx, scopedPending, reps);

    const pendingByRep = new Map<number, number>();
    for (const row of scopedPending) pendingByRep.set(row.repId, (pendingByRep.get(row.repId) ?? 0) + 1);

    // Roster: active van reps always listed (zeros included), plus any
    // rep carrying period data; a rep filter narrows to that rep.
    const roster = new Map<number, string>();
    for (const rep of reps) {
      if (rep.isActive && isBranchInScope(ctx.filters, rep.branchId)) roster.set(rep.id, rep.name);
    }
    for (const row of [...scopedSales, ...scopedCollections, ...scopedReturns]) {
      if (row.repId && !roster.has(row.repId)) roster.set(row.repId, row.repName);
    }
    const rosterList = [...roster.entries()]
      .filter(([repId]) => ctx.filters.repId == null || repId === ctx.filters.repId)
      .map(([repId, repName]) => ({ repId, repName }));

    const aggregated = aggregateVanReports({
      reps: rosterList,
      sales: scopedSales,
      collections: scopedCollections,
      approvedReturns: scopedReturns,
      trips: trips.filter((row) => matchesFilters(row, ctx.filters)),
      settlements: settlements.filter((row) => matchesFilters(row, ctx.filters)),
      swaps: swaps.filter((row) => matchesFilters(row, ctx.filters)),
      visits,
      pendingReturnsByRep: pendingByRep,
      openTripRepIds: exceptions.openTripRepIds,
      posOnTripCount,
      digits: ctx.digits,
    });

    return {
      range: {
        preset: ctx.range.preset,
        fromDate: ctx.range.fromDate,
        toDate: ctx.range.toDate,
        timezone: ctx.timezone,
        weekStartDay: ctx.weekStartDay,
      },
      exceptions: exceptions.strip,
      cards: aggregated.cards,
      reps: aggregated.reps,
      totals: aggregated.totals,
      unlinkedCount,
    };
  }

  private async buildExceptions(
    ctx: VanReportContext,
    scopedPending: Array<{ totalAmount: number }>,
    reps: VanRepRow[],
  ) {
    const today = dateKey(new Date(), ctx.timezone);
    const [openTrips, shortageRows] = await Promise.all([
      this.db
        .selectFrom('van_sales_trips as t')
        .leftJoin('stock_locations as vl', (join) =>
          join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 't.tenant_id'),
        )
        .select([
          't.id',
          't.rep_id as repId',
          't.business_day as businessDay',
          't.settlement_status as settlementStatus',
          't.source_warehouse_id as warehouseId',
          't.vehicle_id as vehicleId',
          'vl.branch_id as branchId',
        ])
        .where('t.tenant_id', '=', ctx.tenantId)
        .where('t.status', '=', 'open')
        .execute(),
      this.db
        .selectFrom('van_rep_financial_settlements as s')
        .leftJoin('van_sales_trips as t', (join) =>
          join.onRef('t.id', '=', 's.trip_id').onRef('t.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('stock_locations as vl', (join) =>
          join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 's.tenant_id'),
        )
        .select([
          's.rep_id as repId',
          's.amount',
          's.status',
          's.trip_id as tripId',
          't.source_warehouse_id as warehouseId',
          't.vehicle_id as vehicleId',
          'vl.branch_id as branchId',
        ])
        .where('s.tenant_id', '=', ctx.tenantId)
        .where('s.entry_type', 'in', ['cash_shortage', 'stock_shortage'])
        .where('s.status', 'in', ['pending', 'pushed_to_payroll'])
        .execute(),
    ]);

    const scopedOpen = openTrips.filter((row) =>
      matchesFilters(
        {
          repId: Number(row.repId),
          tripId: Number(row.id),
          warehouseId: row.warehouseId == null ? null : Number(row.warehouseId),
          vehicleId: row.vehicleId == null ? null : Number(row.vehicleId),
          branchId: row.branchId == null ? null : Number(row.branchId),
        },
        ctx.filters,
      ),
    );
    const submitted = scopedOpen.filter((row) => row.settlementStatus === 'submitted_by_rep').length;
    const runningToday = scopedOpen.filter(
      (row) => row.settlementStatus !== 'submitted_by_rep' && row.businessDay === today,
    ).length;
    const overdue = scopedOpen.filter(
      (row) => row.settlementStatus !== 'submitted_by_rep' && row.businessDay != null && row.businessDay < today,
    ).length;

    const scopedShortage = shortageRows.filter((row) =>
      matchesFilters(
        {
          repId: Number(row.repId),
          tripId: row.tripId == null ? null : Number(row.tripId),
          warehouseId: row.warehouseId == null ? null : Number(row.warehouseId),
          vehicleId: row.vehicleId == null ? null : Number(row.vehicleId),
          branchId: row.branchId == null ? null : Number(row.branchId),
        },
        ctx.filters,
      ),
    );
    const pendingShortage = scopedShortage.filter((row) => row.status === 'pending');

    const inactiveRepsToday = ctx.range.preset === 'today' ? await this.inactiveRepsToday(ctx, reps, today) : null;

    return {
      openTripRepIds: new Set(scopedOpen.map((row) => Number(row.repId))),
      strip: {
        unsettledTrips: { total: scopedOpen.length, submitted, runningToday, overdue },
        pendingReturns: {
          cohort: 'pending_created_in_period',
          count: scopedPending.length,
          amount: roundMoney(
            scopedPending.reduce((acc, row) => acc + row.totalAmount, 0),
            2,
          ),
        },
        outstandingShortage: {
          repCount: new Set(pendingShortage.map((row) => Number(row.repId))).size,
          amount: roundMoney(
            pendingShortage.reduce((acc, row) => acc + Number(row.amount || 0), 0),
            2,
          ),
          pushedToPayrollCount: scopedShortage.filter((row) => row.status === 'pushed_to_payroll').length,
        },
        inactiveRepsToday,
      },
    };
  }

  /** Active van reps with no sale, collection, visit or trip today. */
  private async inactiveRepsToday(
    ctx: VanReportContext,
    reps: VanRepRow[],
    today: string,
  ): Promise<{ count: number; repNames: string[] }> {
    const active = reps.filter(
      (rep) =>
        rep.isActive &&
        isBranchInScope(ctx.filters, rep.branchId) &&
        (ctx.filters.repId == null || rep.id === ctx.filters.repId),
    );
    if (active.length === 0) return { count: 0, repNames: [] };
    const activeIds = active.map((rep) => rep.id);
    const rows = await sql<{ rep_id: number }>`
      SELECT DISTINCT rep_id FROM (
        SELECT s.delivery_rep_id AS rep_id FROM sales AS s
          WHERE s.tenant_id = ${ctx.tenantId} AND s.sale_origin = 'van_sale' AND s.status = 'posted'
            AND s.created_at >= ${ctx.range.from} AND s.created_at <= ${ctx.range.to}
        UNION ALL
        SELECT cp.rep_id FROM customer_payments AS cp
          WHERE cp.tenant_id = ${ctx.tenantId} AND cp.van_trip_id IS NOT NULL
            AND cp.created_at >= ${ctx.range.from} AND cp.created_at <= ${ctx.range.to}
        UNION ALL
        SELECT vfv.rep_id FROM van_field_visits AS vfv
          WHERE vfv.tenant_id = ${ctx.tenantId}
            AND vfv.visited_at >= ${ctx.range.from} AND vfv.visited_at <= ${ctx.range.to}
        UNION ALL
        SELECT vsv.rep_id FROM van_store_visits AS vsv
          WHERE vsv.tenant_id = ${ctx.tenantId}
            AND vsv.check_in_at >= ${ctx.range.from} AND vsv.check_in_at <= ${ctx.range.to}
        UNION ALL
        SELECT vst.rep_id FROM van_sales_trips AS vst
          WHERE vst.tenant_id = ${ctx.tenantId} AND vst.business_day = ${today}
      ) activity WHERE rep_id = ANY(${activeIds}::bigint[])
    `.execute(this.db);
    const activeToday = new Set(rows.rows.map((row) => Number(row.rep_id)));
    const inactive = active.filter((rep) => !activeToday.has(rep.id));
    return { count: inactive.length, repNames: inactive.map((rep) => rep.name) };
  }
}
