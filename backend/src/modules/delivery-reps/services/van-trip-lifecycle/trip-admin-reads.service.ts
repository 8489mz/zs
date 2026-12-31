import { Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { getTenantTimezone, normalizePgDateOnly } from '../../../../common/utils/tenant-timezone.util';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../../../accounting/accounting-door';
import { boundedPage } from '../../../../common/utils/bounded-page';
import { extractCoordinatesFromCustomerLocation, evaluateGeofenceCompliance } from '../../rep-target.engine';
import { FmcgVisitExecutionEngine } from '../../fmcg-visit-execution.engine';
import { type DayBucket } from '../../van-settlement-split.engine';
import { type AllTripsCashKpi, type OpenTripsCashKpi, type VanDayCashKpi, type VanTripSummary } from './van-trip-types';
import { loadVanStockCountCeilingInputs, physicalCountCeiling } from './van-stock-count-ceiling.slice';
import {
  loadOrdinaryCustodyRefundRows,
  resolveSettlementBranchId,
  type SettlementHelpersService,
} from './settlement-helpers.service';
import { computeTripElectronicChannelBreakdown, loadActorOpenShift } from './van-channel-breakdown.helper';

@Injectable()
export class TripAdminReadsService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly computeTripDayBuckets: SettlementHelpersService['computeTripDayBuckets'],
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * INV-VAN-DAILY-SPLIT-SETTLEMENT: per-day cash due for one trip —
   * the same buckets the settle step settles from, so the UI's
   * per-day inputs and the server's per-day guard can never disagree.
   */
  async getTripDueByDay(
    repId: number,
    tenantId: string,
    tripId: number,
  ): Promise<{
    ok: boolean;
    tripId: number;
    businessDay: string | null;
    timezone: string;
    days: DayBucket[];
    totalDue: number;
  }> {
    const trip = await this.anyDb
      .selectFrom('van_sales_trips')
      .select(['id', 'business_day', 'cash_collected'])
      .where('id', '=', tripId)
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .executeTakeFirst();
    if (!trip) {
      throw new AppError('الرحلة غير موجودة', 'TRIP_NOT_FOUND', 404);
    }
    const timezone = await getTenantTimezone(this.anyDb, tenantId);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const days = await this.computeTripDayBuckets(this.anyDb, tenantId, tripId, timezone, bookDigits);
    return {
      ok: true,
      tripId,
      businessDay: trip.business_day ? normalizePgDateOnly(trip.business_day) : null,
      timezone,
      days,
      totalDue: roundMoney(
        days.reduce((s, d) => s + d.due, 0),
        bookDigits,
      ),
    };
  }

  /**
   * INV-MONEY-4-INDICATORS (4b): the van-center KPI strip, as a fresh
   * server-side aggregate over OPEN trips only. It deliberately ignores
   * every list filter (rep/status/date) and the 50-row page cap: the
   * card must read the money, not the visible page. Settled trips are
   * excluded — their cash was already supplied to the treasury at
   * settlement. One SQL aggregate per request, so the number can never
   * go stale the way the 25s-cached client-side list sum did (live
   * emad 2026-12-03: card 1,260 vs settlement-expected 2,120).
   */
  async getOpenTripsCashKpi(tenantId: string): Promise<OpenTripsCashKpi> {
    const row = await this.anyDb
      .selectFrom('van_sales_trips')
      .select([
        sql<number>`count(*)`.as('open_trips_count'),
        sql<number>`coalesce(sum(cash_collected), 0)`.as('cash_collected'),
        sql<number>`coalesce(sum(sales_amount), 0)`.as('sales_amount'),
        sql<number>`coalesce(sum(loaded_amount), 0)`.as('loaded_amount'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'open')
      .executeTakeFirstOrThrow();
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    return {
      scope: 'open-trips-only',
      openTripsCount: Number(row.open_trips_count || 0),
      cashCollected: roundMoney(Number(row.cash_collected || 0), bookDigits),
      salesAmount: roundMoney(Number(row.sales_amount || 0), bookDigits),
      loadedAmount: roundMoney(Number(row.loaded_amount || 0), bookDigits),
    };
  }

  /**
   * INV-MONEY-4-INDICATORS (4d): the all-trips KPI — the same
   * server-side aggregate as the open-only KPI, but over every trip
   * in the tenant (open plus settled), so the van center always shows
   * a settled/all-trips total beside the open-only cards. It ignores
   * every list filter and the 50-row page cap the same way; the
   * open-only KPI above is unchanged by it.
   */
  async getAllTripsCashKpi(tenantId: string): Promise<AllTripsCashKpi> {
    const row = await this.anyDb
      .selectFrom('van_sales_trips')
      .select([
        sql<number>`count(*)`.as('trips_count'),
        sql<number>`count(*) filter (where status = 'settled')`.as('settled_trips_count'),
        sql<number>`coalesce(sum(cash_collected), 0)`.as('cash_collected'),
        sql<number>`coalesce(sum(sales_amount), 0)`.as('sales_amount'),
        sql<number>`coalesce(sum(loaded_amount), 0)`.as('loaded_amount'),
      ])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    return {
      scope: 'all-trips',
      tripsCount: Number(row.trips_count || 0),
      settledTripsCount: Number(row.settled_trips_count || 0),
      cashCollected: roundMoney(Number(row.cash_collected || 0), bookDigits),
      salesAmount: roundMoney(Number(row.sales_amount || 0), bookDigits),
      loadedAmount: roundMoney(Number(row.loaded_amount || 0), bookDigits),
    };
  }

  /**
   * Admin audit list of all van trips. The envelope carries the
   * open-trips KPI beside the (filtered, 50-capped) rows so the tab
   * renders both from one fresh snapshot — and so the KPI never has
   * to be re-derived from the rows. Bundled here, rather than as a
   * second facade method, so the baselined VanSalesService facade
   * keeps its recorded line count.
   */
  async getDayCashKpi(tenantId: string): Promise<VanDayCashKpi> {
    const timezone = await getTenantTimezone(this.anyDb, tenantId);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const today = sql`(now() at time zone ${timezone})::date`;
    const businessDay = new Date().toLocaleDateString('en-CA', { timeZone: timezone });
    // Van cash is today's dated cash events, never the cumulative
    // trip counters filtered by the trip's opening business_day: a
    // trip opened yesterday and still open collects cash today, and
    // that cash belongs in today's total (live 2026-12-25: opening
    // 100,000 + POS 355 read as the whole day, van cash dropped).
    const [pos, shift, vanSales, splitCredit, collections, refunds, openTrips, ordinaryRefunds] = await Promise.all([
      this.anyDb
        .selectFrom('sales')
        .select([
          sql<number>`coalesce(sum(total),0)`.as('pos_sales'),
          sql<number>`coalesce(sum(case when payment_type='cash' then least(coalesce(paid_amount,0),total) else 0 end),0)`.as(
            'pos_cash',
          ),
        ])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'posted')
        .where('van_trip_id', 'is', null)
        .where(sql<boolean>`(created_at at time zone ${timezone})::date = ${today}`)
        .executeTakeFirst()
        .catch(() => null),
      this.anyDb
        .selectFrom('cashier_shifts')
        .select(sql<number>`coalesce(sum(opening_cash),0)`.as('opening_cash'))
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`(created_at at time zone ${timezone})::date = ${today}`)
        .executeTakeFirst()
        .catch(() => null),
      this.anyDb
        .selectFrom('sales')
        .innerJoin('van_sales_trips as vt', (j: any) =>
          j.onRef('vt.id', '=', 'sales.van_trip_id').onRef('vt.tenant_id', '=', 'sales.tenant_id'),
        )
        .leftJoin('delivery_representatives as dr', (j: any) =>
          j.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
        )
        .select([
          'vt.rep_id as repId',
          sql<string>`coalesce(dr.name,'')`.as('repName'),
          sql<number>`coalesce(sum(sales.total),0)`.as('sales'),
          sql<number>`coalesce(sum(case when lower(coalesce(sales.payment_channel,''))='cash' or (lower(coalesce(sales.payment_type,''))='cash' and coalesce(sales.payment_channel,'')='') then sales.total else 0 end),0)`.as(
            'cashSales',
          ),
          sql<number>`coalesce(sum(case when lower(coalesce(sales.payment_type,''))='split' or lower(coalesce(sales.payment_channel,''))='mixed' then sales.total else 0 end),0)`.as(
            'splitTotal',
          ),
          sql<number>`coalesce(sum(case when lower(coalesce(sales.payment_type,''))='credit' or lower(coalesce(sales.payment_channel,''))='credit' then sales.total else 0 end),0)`.as(
            'credit',
          ),
          sql<number>`coalesce(sum(case when lower(coalesce(sales.payment_channel,'')) in ('card','wallet','instapay','vodafone_cash','bank_transfer') or lower(coalesce(sales.payment_type,'')) in ('card','wallet','instapay','vodafone_cash','bank_transfer') then case when coalesce(sales.paid_amount,0)>0 then sales.paid_amount else sales.total end else 0 end),0)`.as(
            'transfer',
          ),
        ])
        .where('sales.tenant_id', '=', tenantId)
        .where('sales.status', '=', 'posted')
        .where('sales.van_trip_id', 'is not', null)
        .where(sql<boolean>`(sales.created_at at time zone ${timezone})::date = ${today}`)
        .groupBy(['vt.rep_id', 'dr.name'])
        .execute()
        .catch(() => []),
      this.anyDb
        .selectFrom('customer_ledger as cl')
        .innerJoin('sales', (j: any) =>
          j.onRef('sales.id', '=', 'cl.reference_id').onRef('sales.tenant_id', '=', 'cl.tenant_id'),
        )
        .innerJoin('van_sales_trips as vt', (j: any) =>
          j.onRef('vt.id', '=', 'sales.van_trip_id').onRef('vt.tenant_id', '=', 'sales.tenant_id'),
        )
        .select(['vt.rep_id as repId', sql<number>`coalesce(sum(cl.amount),0)`.as('credit')])
        .where('cl.tenant_id', '=', tenantId)
        .where('cl.reference_type', '=', 'sale')
        .where('cl.entry_type', '=', 'sale_credit')
        .where('sales.status', '=', 'posted')
        .where(
          sql<boolean>`(lower(coalesce(sales.payment_type,''))='split' or lower(coalesce(sales.payment_channel,''))='mixed')`,
        )
        .where(sql<boolean>`(sales.created_at at time zone ${timezone})::date = ${today}`)
        .groupBy('vt.rep_id')
        .execute()
        .catch(() => []),
      this.anyDb
        .selectFrom('customer_payments as cp')
        .innerJoin('van_sales_trips as vt', (j: any) =>
          j.onRef('vt.id', '=', 'cp.van_trip_id').onRef('vt.tenant_id', '=', 'cp.tenant_id'),
        )
        .leftJoin('delivery_representatives as dr', (j: any) =>
          j.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
        )
        .select([
          'vt.rep_id as repId',
          sql<string>`coalesce(dr.name,'')`.as('repName'),
          sql<number>`coalesce(sum(case when lower(coalesce(cp.payment_channel,'cash'))='cash' then cp.amount else 0 end),0)`.as(
            'cash',
          ),
          sql<number>`coalesce(sum(case when lower(coalesce(cp.payment_channel,'cash'))<>'cash' then cp.amount else 0 end),0)`.as(
            'transfer',
          ),
        ])
        .where('cp.tenant_id', '=', tenantId)
        .where('cp.van_trip_id', 'is not', null)
        .where(sql<boolean>`(cp.created_at at time zone ${timezone})::date = ${today}`)
        .groupBy(['vt.rep_id', 'dr.name'])
        .execute()
        .catch(() => []),
      this.anyDb
        .selectFrom('van_field_returns as vr')
        .innerJoin('van_sales_trips as vt', (j: any) =>
          j.onRef('vt.id', '=', 'vr.trip_id').onRef('vt.tenant_id', '=', 'vr.tenant_id'),
        )
        .select(['vt.rep_id as repId', sql<number>`coalesce(sum(vr.total_amount),0)`.as('refunds')])
        .where('vr.tenant_id', '=', tenantId)
        .where('vr.refund_method', '=', 'cash')
        .where('vr.status', '=', 'approved')
        .where(sql<boolean>`(vr.created_at at time zone ${timezone})::date = ${today}`)
        .groupBy('vt.rep_id')
        .execute()
        .catch(() => []),
      this.anyDb
        .selectFrom('van_sales_trips as vt')
        .leftJoin('delivery_representatives as dr', (j: any) =>
          j.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
        )
        .select([
          'vt.rep_id as repId',
          sql<string>`coalesce(dr.name,'')`.as('repName'),
          sql<number>`coalesce(sum(vt.loaded_amount),0)`.as('loaded'),
          sql<number>`coalesce(sum(vt.sales_amount),0)`.as('sold'),
        ])
        .where('vt.tenant_id', '=', tenantId)
        .where('vt.status', '=', 'open')
        .groupBy(['vt.rep_id', 'dr.name'])
        .execute()
        .catch(() => []),
      loadOrdinaryCustodyRefundRows(this.anyDb, tenantId, { businessDay, timezone }, digits),
    ]);
    type RepRow = {
      repName: string;
      sales: number;
      cash: number;
      credit: number;
      transfer: number;
      remainingVehicle: number;
    };
    const byRep = new Map<number, RepRow>();
    const rowFor = (repId: unknown, repName?: string): RepRow => {
      const id = Number(repId || 0);
      let row = byRep.get(id);
      if (!row) {
        row = { repName: repName || '', sales: 0, cash: 0, credit: 0, transfer: 0, remainingVehicle: 0 };
        byRep.set(id, row);
      }
      if (!row.repName && repName) row.repName = repName;
      return row;
    };
    const splitCreditByRep = new Map<number, number>(
      splitCredit.map((x: any) => [Number(x.repId), Number(x.credit || 0)]),
    );
    for (const x of vanSales as Array<Record<string, unknown>>) {
      const row = rowFor(x.repId, x.repName as string | undefined);
      const splitCreditAmount = splitCreditByRep.get(Number(x.repId)) || 0;
      row.sales += Number(x.sales || 0);
      row.cash += Number(x.cashSales || 0) + Math.max(0, Number(x.splitTotal || 0) - splitCreditAmount);
      row.credit += Number(x.credit || 0) + splitCreditAmount;
      row.transfer += Number(x.transfer || 0);
    }
    for (const x of collections as Array<Record<string, unknown>>) {
      const row = rowFor(x.repId, x.repName as string | undefined);
      row.cash += Number(x.cash || 0);
      row.transfer += Number(x.transfer || 0);
    }
    for (const x of refunds as Array<Record<string, unknown>>) rowFor(x.repId).cash -= Number(x.refunds || 0);
    for (const x of ordinaryRefunds) rowFor(x.repId).cash -= Number(x.cashAmount || 0);
    for (const x of openTrips as Array<Record<string, unknown>>) {
      rowFor(x.repId, x.repName as string | undefined).remainingVehicle += Math.max(
        0,
        Number(x.loaded || 0) - Number(x.sold || 0),
      );
    }
    const reps = [...byRep.values()]
      .filter((r) => r.sales || r.cash || r.credit || r.transfer || r.remainingVehicle)
      .map((r) => ({
        repName: r.repName,
        sales: roundMoney(r.sales, digits),
        cash: roundMoney(r.cash, digits),
        credit: roundMoney(r.credit, digits),
        transfer: roundMoney(r.transfer, digits),
        remainingVehicle: roundMoney(r.remainingVehicle, digits),
      }));
    const posCashTotal = roundMoney(Number(pos?.pos_cash || 0), digits),
      openingCash = roundMoney(Number(shift?.opening_cash || 0), digits),
      vanCashCollected = roundMoney(
        reps.reduce((a: number, r: { cash: number }) => a + r.cash, 0),
        digits,
      );
    return {
      reps,
      scope: 'tenant-today',
      businessDay,
      posSalesTotal: roundMoney(Number(pos?.pos_sales || 0), digits),
      posCashTotal,
      openingCash,
      vanCashCollected,
      dayCashTotal: roundMoney(openingCash + posCashTotal + vanCashCollected, digits),
    };
  }
  async listTripsForAdmin(
    tenantId: string,
    filters?: { repId?: number; status?: string; dateFrom?: string; dateTo?: string },
  ): Promise<{
    trips: VanTripSummary[];
    kpi: OpenTripsCashKpi;
    allTripsKpi: AllTripsCashKpi;
    dayKpi: VanDayCashKpi;
    timezone: string;
  }> {
    let query = this.anyDb
      .selectFrom('van_sales_trips as vt')
      .leftJoin('stock_locations as src', (join: any) =>
        join.onRef('src.id', '=', 'vt.source_warehouse_id').onRef('src.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('stock_locations as van', (join: any) =>
        join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('fleet_vehicles as fv', (join: any) =>
        join.onRef('fv.id', '=', 'vt.vehicle_id').onRef('fv.tenant_id', '=', 'vt.tenant_id'),
      )
      .select([
        'vt.id',
        'vt.rep_id as repId',
        sql<string>`coalesce(dr.name, '')`.as('repName'),
        'vt.vehicle_id as vehicleId',
        sql<string>`coalesce(fv.plate_number, '')`.as('vehiclePlate'),
        sql<string>`coalesce(fv.model_name, '')`.as('vehicleModel'),
        'vt.shift_name as shiftName',
        sql<number>`cast(coalesce(vt.start_odometer, 0) as numeric)`.as('startOdometer'),
        sql<number>`cast(coalesce(vt.end_odometer, 0) as numeric)`.as('endOdometer'),
        'vt.van_location_id as vanLocationId',
        sql<string>`coalesce(van.name, '')`.as('vanLocationName'),
        'vt.source_warehouse_id as sourceWarehouseId',
        sql<string>`coalesce(src.name, '')`.as('sourceWarehouseName'),
        'vt.status',
        'vt.settlement_status as settlementStatus',
        'vt.opened_at as openedAt',
        'vt.closed_at as closedAt',
        'vt.submitted_at as submittedAt',
        sql<number>`cast(coalesce(vt.loaded_amount, 0) as numeric)`.as('loadedAmount'),
        sql<number>`cast(coalesce(vt.sales_amount, 0) as numeric)`.as('salesAmount'),
        sql<number>`cast(coalesce(vt.cash_collected, 0) as numeric)`.as('cashCollected'),
        sql<number>`cast(coalesce(vt.credit_sales, 0) as numeric)`.as('creditSales'),
        sql<number>`cast(coalesce(vt.returns_amount, 0) as numeric)`.as('returnsAmount'),
        sql<number>`cast(coalesce(vt.cash_refunds, 0) as numeric)`.as('cashRefunds'),
        sql<number>`cast(coalesce(vt.variance, 0) as numeric)`.as('variance'),
        sql<number>`cast(coalesce(vt.distance_km, 0) as numeric)`.as('distanceKm'),
        sql<number>`cast(coalesce(vt.stock_variance_amount, 0) as numeric)`.as('stockVarianceAmount'),
        'vt.night_stock_approved as nightStockApproved',
        'vt.notes',
      ])
      .where('vt.tenant_id', '=', tenantId);

    if (filters?.repId) {
      query = query.where('vt.rep_id', '=', Number(filters.repId));
    }
    if (filters?.status) {
      query = query.where('vt.status', '=', filters.status);
    }
    if (filters?.dateFrom) {
      query = query.where('vt.opened_at', '>=', new Date(filters.dateFrom));
    }
    if (filters?.dateTo) {
      query = query.where('vt.opened_at', '<=', new Date(filters.dateTo));
    }

    const [rows, kpi, allTripsKpi, dayKpi, timezone] = await Promise.all([
      query.orderBy('vt.id', 'desc').limit(50).execute(),
      this.getOpenTripsCashKpi(tenantId),
      this.getAllTripsCashKpi(tenantId),
      this.getDayCashKpi(tenantId),
      // Tenant zone so the admin tab renders trip times in company
      // time, never the supervisor device timezone.
      getTenantTimezone(this.anyDb, tenantId),
    ]);

    return {
      trips: rows.map((r: any) => ({
        id: Number(r.id),
        repId: Number(r.repId),
        repName: r.repName,
        vehicleId: r.vehicleId ? Number(r.vehicleId) : undefined,
        vehiclePlate: r.vehiclePlate || undefined,
        vehicleModel: r.vehicleModel || undefined,
        shiftName: r.shiftName || 'صباحي',
        startOdometer: Number(r.startOdometer || 0),
        endOdometer: r.endOdometer ? Number(r.endOdometer) : undefined,
        vanLocationId: Number(r.vanLocationId),
        vanLocationName: r.vanLocationName,
        sourceWarehouseId: Number(r.sourceWarehouseId),
        sourceWarehouseName: r.sourceWarehouseName,
        status: r.status,
        openedAt: String(r.openedAt),
        closedAt: r.closedAt ? String(r.closedAt) : undefined,
        loadedAmount: Number(r.loadedAmount || 0),
        salesAmount: Number(r.salesAmount || 0),
        cashCollected: Number(r.cashCollected || 0),
        creditSales: Number(r.creditSales || 0),
        returnsAmount: Number(r.returnsAmount || 0),
        cashRefunds: Number(r.cashRefunds || 0),
        variance: Number(r.variance || 0),
        notes: r.notes || '',
      })),
      kpi,
      allTripsKpi,
      dayKpi,
      timezone,
    };
  }

  /**
   * Admin detailed audit of a single van trip, including all sales (with GPS), collections (with GPS), and returns.
   */
  async getTripDetailsForAdmin(
    tenantId: string,
    tripId: number,
    pagination?: { page?: number; pageSize?: number; actorUserId?: number },
  ) {
    const { page, pageSize, offset } = boundedPage(pagination?.page, pagination?.pageSize);
    const trip = await this.anyDb
      .selectFrom('van_sales_trips as vt')
      .leftJoin('stock_locations as src', (join: any) =>
        join.onRef('src.id', '=', 'vt.source_warehouse_id').onRef('src.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('stock_locations as van', (join: any) =>
        join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('fleet_vehicles as fv', (join: any) =>
        join.onRef('fv.id', '=', 'vt.vehicle_id').onRef('fv.tenant_id', '=', 'vt.tenant_id'),
      )
      .select([
        'vt.id',
        'vt.rep_id as repId',
        sql<string>`coalesce(dr.name, '')`.as('repName'),
        sql<string>`coalesce(dr.phone, '')`.as('repPhone'),
        'vt.vehicle_id as vehicleId',
        sql<string>`coalesce(fv.plate_number, '')`.as('vehiclePlate'),
        sql<string>`coalesce(fv.model_name, '')`.as('vehicleModel'),
        'vt.shift_name as shiftName',
        sql<number>`cast(coalesce(vt.start_odometer, 0) as numeric)`.as('startOdometer'),
        sql<number>`cast(coalesce(vt.end_odometer, 0) as numeric)`.as('endOdometer'),
        'vt.van_location_id as vanLocationId',
        sql<string>`coalesce(van.name, '')`.as('vanLocationName'),
        'vt.source_warehouse_id as sourceWarehouseId',
        sql<string>`coalesce(src.name, '')`.as('sourceWarehouseName'),
        'vt.status',
        'vt.settlement_status as settlementStatus',
        'vt.opened_at as openedAt',
        'vt.closed_at as closedAt',
        sql<number>`cast(coalesce(vt.loaded_amount, 0) as numeric)`.as('loadedAmount'),
        sql<number>`cast(coalesce(vt.sales_amount, 0) as numeric)`.as('salesAmount'),
        sql<number>`cast(coalesce(vt.cash_collected, 0) as numeric)`.as('cashCollected'),
        sql<number>`cast(coalesce(vt.credit_sales, 0) as numeric)`.as('creditSales'),
        sql<number>`cast(coalesce(vt.returns_amount, 0) as numeric)`.as('returnsAmount'),
        sql<number>`cast(coalesce(vt.cash_refunds, 0) as numeric)`.as('cashRefunds'),
        sql<number>`cast(coalesce(vt.variance, 0) as numeric)`.as('variance'),
        'vt.submitted_per_day_cash as submittedPerDayCash',
        'vt.notes',
      ])
      .where('vt.id', '=', tripId)
      .where('vt.tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!trip) {
      throw new AppError('رحلة التوزيع الميداني غير موجودة', 'TRIP_NOT_FOUND', 404);
    }

    // Sales executed in this trip
    const sales = await this.anyDb
      .selectFrom('sales as s')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.doc_no as docNo',
        's.status as status',
        sql<string | null>`to_jsonb(s)->>'cancelled_at'`.as('cancelledAt'),
        sql<string | null>`to_jsonb(s)->>'cancel_reason'`.as('cancelReason'),
        sql<number>`cast(coalesce(s.total, 0) as numeric)`.as('total'),
        sql<string>`coalesce(s.payment_type, 'cash')`.as('paymentMethod'),
        sql<string>`coalesce(s.payment_channel, s.payment_type, 'cash')`.as('paymentChannel'),
        's.created_at as createdAt',
        's.customer_id as customerId',
        // Offline invoices: when the sale actually reached the server
        // (created_at is the corrected device instant of the sale).
        's.received_at as receivedAt',
        sql<string>`coalesce(c.name, 'عميل نقدي')`.as('customerName'),
        sql<string>`coalesce(c.phone, '')`.as('customerPhone'),
        'c.metadata as customerMetadata',
        sql<number | null>`to_jsonb(c)->>'gps_lat'`.as('customerGpsLat'),
        sql<number | null>`to_jsonb(c)->>'gps_lng'`.as('customerGpsLng'),
        sql<number>`cast(s.delivery_gps_lat as double precision)`.as('deliveryGpsLat'),
        sql<number>`cast(s.delivery_gps_lng as double precision)`.as('deliveryGpsLng'),
        sql<string | null>`to_jsonb(s)->>'gps_missing_reason'`.as('gpsMissingReason'),
      ])
      .where('s.tenant_id', '=', tenantId)
      .where(sql<boolean>`s.van_trip_id = ${tripId}`)
      .orderBy('s.id', 'desc')
      .limit(pageSize + 1)
      .offset(offset)
      .execute();

    // Store visits on this trip — supervisor expands an OPEN trip
    // mid-day (invoices/collections/visits with duration) without
    // closing it; no status gate here by design.
    const visits = await this.anyDb
      .selectFrom('van_store_visits')
      .select([
        'id',
        'customer_id as customerId',
        'customer_name as customerName',
        'check_in_at as checkInAt',
        'check_out_at as checkOutAt',
        'dwell_time_seconds as dwellTimeSeconds',
        sql<number | null>`cast(check_in_lat as double precision)`.as('checkInLat'),
        sql<number | null>`cast(check_in_lng as double precision)`.as('checkInLng'),
        'is_geofence_valid as isGeofenceValid',
        'geofence_distance_meters as geofenceDistanceMeters',
        'is_unmapped_customer as isUnmappedCustomer',
        'has_sale as hasSale',
        'sale_id as saleId',
        sql<number>`cast(coalesce(sale_amount, 0) as numeric)`.as('saleAmount'),
        'no_sale_reason as noSaleReason',
      ])
      .where('tenant_id', '=', tenantId)
      .where('trip_id', '=', tripId)
      .orderBy('check_in_at', 'asc')
      .limit(500)
      .execute();

    const saleItems = sales.length
      ? await this.anyDb
          .selectFrom('sale_items as si')
          .select([
            'si.sale_id as saleId',
            'si.product_name as name',
            sql<number>`cast(si.qty as numeric)`.as('qty'),
            sql<number>`cast(si.unit_price as numeric)`.as('unitPrice'),
            sql<number>`cast(si.line_total as numeric)`.as('lineTotal'),
          ])
          .where('si.tenant_id', '=', tenantId)
          .where(
            'si.sale_id',
            'in',
            sales.map((x: any) => Number(x.id)),
          )
          .orderBy('si.id', 'asc')
          .execute()
          .catch(() => [])
      : [];
    const itemsBySaleId = new Map<number, any[]>();
    for (const item of saleItems as any[]) {
      const key = Number(item.saleId);
      if (!itemsBySaleId.has(key)) itemsBySaleId.set(key, []);
      itemsBySaleId.get(key)!.push({
        name: item.name,
        qty: Number(item.qty || 0),
        unitPrice: Number(item.unitPrice || 0),
        lineTotal: Number(item.lineTotal || 0),
      });
    }

    // Direct sales with no check-in create NO van_store_visits row,
    // so a closed trip full of sales read "visits 0" here while the
    // visits-history screen (which synthesizes them) showed them.
    // Same synthesis: unlinked trip sales become visit rows with
    // the sale GPS and UNKNOWN duration.
    const linkedSaleIds = new Set(
      visits
        .map((v: any) => v.saleId)
        .filter(Boolean)
        .map(Number),
    );
    // Merge unlinked sales into their checked-in visit (same
    // customer, sale inside the visit window): real duration,
    // one row. Only truly direct sales synthesize a visit row.
    const mergedSaleIds = new Set<number>();
    for (const sale of sales as any[]) {
      if (linkedSaleIds.has(Number(sale.id)) || sale.customerId == null) continue;
      const saleMs = new Date(sale.createdAt).getTime();
      const match = (visits as any[]).find((v) => {
        if (v.saleId || Number(v.customerId) !== Number(sale.customerId)) return false;
        const inMs = new Date(v.checkInAt).getTime();
        const outMs = v.checkOutAt ? new Date(v.checkOutAt).getTime() : Number.POSITIVE_INFINITY;
        return saleMs >= inMs - 60_000 && saleMs <= outMs + 30 * 60_000;
      });
      if (match) {
        match.hasSale = true;
        match.saleId = Number(sale.id);
        match.saleAmount = Number(sale.total || 0);
        if (match.checkInLat == null && sale.deliveryGpsLat != null) {
          match.checkInLat = sale.deliveryGpsLat;
          match.checkInLng = sale.deliveryGpsLng;
        }
        if (!match.checkOutAt) {
          match.dwellTimeSeconds = Math.max(0, Math.round((saleMs - new Date(match.checkInAt).getTime()) / 1000));
          match.dwellKnown = true;
        }
        mergedSaleIds.add(Number(sale.id));
      }
    }
    const directSaleVisits = sales
      .filter((sale: any) => !linkedSaleIds.has(Number(sale.id)) && !mergedSaleIds.has(Number(sale.id)))
      .map((sale: any) => {
        const custCoords = extractCoordinatesFromCustomerLocation({ metadata: sale.customerMetadata ?? null });
        const custLat = sale.customerGpsLat != null ? Number(sale.customerGpsLat) : (custCoords?.lat ?? null);
        const custLng = sale.customerGpsLng != null ? Number(sale.customerGpsLng) : (custCoords?.lng ?? null);
        const repLat = sale.deliveryGpsLat != null ? Number(sale.deliveryGpsLat) : null;
        const repLng = sale.deliveryGpsLng != null ? Number(sale.deliveryGpsLng) : null;
        const geo = FmcgVisitExecutionEngine.evaluateGeofence(custLat, custLng, repLat, repLng, 300);
        return {
          id: -Number(sale.id),
          customerId: sale.customerId != null ? Number(sale.customerId) : null,
          customerName: sale.customerName,
          checkInAt: sale.createdAt,
          checkOutAt: sale.createdAt,
          dwellTimeSeconds: 0,
          dwellKnown: false,
          checkInLat: repLat,
          checkInLng: repLng,
          isGeofenceValid: geo.isValid,
          geofenceDistanceMeters: geo.distanceMeters,
          isUnmappedCustomer: geo.isUnmappedCustomer,
          gpsMissingReason: repLat == null || repLng == null ? (sale.gpsMissingReason ?? null) : null,
          hasSale: true,
          saleId: Number(sale.id),
          saleAmount: Number(sale.total || 0),
          noSaleReason: null,
        };
      });
    const allVisits = [...visits, ...directSaleVisits].sort(
      (a: any, b: any) => new Date(a.checkInAt).getTime() - new Date(b.checkInAt).getTime(),
    );

    // Collections recorded in this trip
    const collections = await this.anyDb
      .selectFrom('customer_ledger as cl')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'cl.customer_id').onRef('c.tenant_id', '=', 'cl.tenant_id'),
      )
      .select([
        'cl.id',
        sql<number>`cast(abs(coalesce(cl.amount, 0)) as numeric)`.as('amount'),
        'cl.created_at as createdAt',
        sql<string>`coalesce(c.name, 'عميل')`.as('customerName'),
        'c.metadata as customerMetadata',
        'cl.note',
        sql<number>`cast(cl.gps_lat as double precision)`.as('gpsLat'),
        sql<number>`cast(cl.gps_lng as double precision)`.as('gpsLng'),
      ])
      .where('cl.tenant_id', '=', tenantId)
      .where(sql<boolean>`cl.van_trip_id = ${tripId}`)
      .where('cl.entry_type', 'in', ['payment', 'customer_collection'])
      .orderBy('cl.id', 'desc')
      .limit(pageSize + 1)
      .offset(offset)
      .execute();

    // Real field collections are customer_payments vouchers scoped
    // by van_trip_id; the ledger query above misses rows whose
    // ledger entry carries no trip stamp, so the section read empty
    // on trips with real collections. Vouchers win when present.
    const voucherCollections = await this.anyDb
      .selectFrom('customer_payments as cp')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'cp.customer_id').onRef('c.tenant_id', '=', 'cp.tenant_id'),
      )
      .select([
        'cp.id',
        sql<number>`cast(abs(coalesce(cp.amount, 0)) as numeric)`.as('amount'),
        'cp.created_at as createdAt',
        sql<string>`coalesce(c.name, 'عميل')`.as('customerName'),
        'c.metadata as customerMetadata',
        'cp.note',
        sql<string>`coalesce(cp.payment_channel, 'cash')`.as('paymentChannel'),
        sql<string | null>`to_jsonb(cp)->>'transfer_reference'`.as('transferReference'),
        sql<string | null>`to_jsonb(cp)->>'transfer_review_status'`.as('transferReviewStatus'),
        sql<string | null>`to_jsonb(cp)->>'transfer_reviewed_at'`.as('transferReviewedAt'),
        sql<number | null>`to_jsonb(cp)->>'gps_lat'`.as('gpsLat'),
        sql<number | null>`to_jsonb(cp)->>'gps_lng'`.as('gpsLng'),
      ])
      .where('cp.tenant_id', '=', tenantId)
      .where(sql<boolean>`to_jsonb(cp)->>'van_trip_id' = ${String(tripId)}`)
      .orderBy('cp.id', 'desc')
      .limit(pageSize + 1)
      .offset(offset)
      .execute()
      .catch(() => []);
    const effectiveCollections = voucherCollections.length > 0 ? voucherCollections : collections;

    // Field returns recorded in this trip
    const returns = await this.anyDb
      .selectFrom('van_field_returns as vfr')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'vfr.customer_id').onRef('c.tenant_id', '=', 'vfr.tenant_id'),
      )
      .select([
        'vfr.id',
        'vfr.doc_no as docNo',
        sql<number>`cast(coalesce(vfr.total_amount, 0) as numeric)`.as('totalAmount'),
        'vfr.return_reason as returnReason',
        'vfr.refund_method as refundMethod',
        'vfr.status',
        'vfr.created_at as createdAt',
        sql<string>`coalesce(c.name, '')`.as('customerName'),
      ])
      .where('vfr.tenant_id', '=', tenantId)
      .where('vfr.trip_id', '=', tripId)
      .orderBy('vfr.id', 'desc')
      .limit(pageSize + 1)
      .offset(offset)
      .execute();

    // Inventory currently on van location
    const vanStock = await this.anyDb
      .selectFrom('product_location_stock as pls')
      .innerJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
      )
      .select([
        'p.id as productId',
        'p.name as productName',
        'p.barcode as barcode',
        sql<number>`cast(coalesce(p.retail_price, 0) as numeric)`.as('retailPrice'),
        sql<number>`cast(coalesce(p.cost_price, 0) as numeric)`.as('costPrice'),
        sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
      ])
      .where('pls.location_id', '=', Number(trip.vanLocationId))
      .where('pls.tenant_id', '=', tenantId)
      .where(sql<boolean>`pls.qty > 0`)
      .orderBy('p.name', 'asc')
      .execute();

    // A settled trip's van stock is returned/zero, so "current
    // stock" read empty and looked like missing data. Fall back to
    // what the trip actually sold, per item.
    let effectiveVanStock = vanStock;
    if (vanStock.length === 0) {
      const soldItems = await this.anyDb
        .selectFrom('sale_items as si')
        .innerJoin('sales as s', (join: any) =>
          join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
        )
        .innerJoin('products as p', (join: any) =>
          join.onRef('p.id', '=', 'si.product_id').onRef('p.tenant_id', '=', 'si.tenant_id'),
        )
        .select([
          'p.id as productId',
          'p.name as productName',
          'p.barcode as barcode',
          sql<number>`cast(coalesce(p.retail_price, 0) as numeric)`.as('retailPrice'),
          sql<number>`cast(coalesce(p.cost_price, 0) as numeric)`.as('costPrice'),
          sql<number>`cast(coalesce(sum(si.qty), 0) as numeric)`.as('qty'),
        ])
        .where('si.tenant_id', '=', tenantId)
        .where(sql<boolean>`s.van_trip_id = ${tripId}`)
        .groupBy(['p.id', 'p.name', 'p.barcode', 'p.retail_price', 'p.cost_price'])
        .orderBy('p.name', 'asc')
        .execute()
        .catch(() => []);
      effectiveVanStock = soldItems as typeof vanStock;
    }

    // Per-day cash due buckets + trip expenses so the admin settle modal uses
    // the exact same expected-cash basis as settleTrip.
    // INV-VAN-SETTLE-COUNT-CEILING: the physical ceiling per item
    // (opening van qty + qty loaded on this trip) the admin settle
    // modal blocks on — the same ceiling the settle service
    // enforces, so the two can never disagree.
    const countCeilings = await loadVanStockCountCeilingInputs(this.anyDb, {
      tenantId,
      vanLocationId: Number(trip.vanLocationId),
      openedAt: trip.openedAt ? String(trip.openedAt) : null,
    });
    const timezone = await getTenantTimezone(this.anyDb, tenantId);
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const [dayBuckets, expensesRow, electronicBreakdown, settleBranchId] = await Promise.all([
      this.computeTripDayBuckets(this.anyDb, tenantId, tripId, timezone, bookDigits),
      this.anyDb
        .selectFrom('van_trip_expenses')
        .select(sql<number>`cast(coalesce(sum(amount), 0) as numeric)`.as('totalExpenses'))
        .where('trip_id', '=', tripId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      computeTripElectronicChannelBreakdown(this.anyDb, tenantId, tripId, bookDigits, roundMoney),
      resolveSettlementBranchId(
        this.anyDb,
        tenantId,
        Number(trip.vanLocationId),
        Number(trip.sourceWarehouseId || 0),
      ).catch(() => null),
    ]);
    const actorOpenShift = await loadActorOpenShift(this.anyDb, tenantId, pagination?.actorUserId, settleBranchId);
    const totalExpenses = roundMoney(Number(expensesRow?.totalExpenses || 0), bookDigits);
    const expectedCash = roundMoney(Number(trip.cashCollected || 0) - totalExpenses, bookDigits);

    return {
      trip: {
        ...trip,
        id: Number(trip.id),
        repId: Number(trip.repId),
        startOdometer: Number(trip.startOdometer || 0),
        endOdometer: trip.endOdometer ? Number(trip.endOdometer) : undefined,
        loadedAmount: Number(trip.loadedAmount || 0),
        salesAmount: Number(trip.salesAmount || 0),
        cashCollected: Number(trip.cashCollected || 0),
        creditSales: Number(trip.creditSales || 0),
        returnsAmount: Number(trip.returnsAmount || 0),
        cashRefunds: Number(trip.cashRefunds || 0),
        variance: Number(trip.variance || 0),
        submittedPerDayCash: trip.submittedPerDayCash ?? null,
      },
      totalExpenses,
      expectedCash,
      timezone,
      electronicBreakdown,
      actorOpenShift,
      // P1-33: a negative expectation means the rep funded trip
      // expenses beyond the collected cash; surface the amount owed
      // TO him beside the signed expectation the settle modal uses.
      expenseReimbursementDue: roundMoney(Math.max(0, -expectedCash), bookDigits),
      dayBuckets,
      pagination: {
        page,
        pageSize,
        salesHasMore: sales.length > pageSize,
        collectionsHasMore: effectiveCollections.length > pageSize,
        returnsHasMore: returns.length > pageSize,
      },
      sales: sales.slice(0, pageSize).map((s: any) => {
        const custCoords = extractCoordinatesFromCustomerLocation({ metadata: s.customerMetadata });
        const geo = evaluateGeofenceCompliance({
          repLat: s.deliveryGpsLat != null ? Number(s.deliveryGpsLat) : null,
          repLng: s.deliveryGpsLng != null ? Number(s.deliveryGpsLng) : null,
          customerLat: custCoords?.lat ?? null,
          customerLng: custCoords?.lng ?? null,
          maxAllowedMeters: 300,
        });
        const { customerMetadata: _cm, ...rest } = s;
        return {
          ...rest,
          id: Number(s.id),
          total: Number(s.total || 0),
          deliveryGpsLat: s.deliveryGpsLat != null ? Number(s.deliveryGpsLat) : undefined,
          deliveryGpsLng: s.deliveryGpsLng != null ? Number(s.deliveryGpsLng) : undefined,
          distanceMeters: geo.distanceMeters,
          isWithinGeofence: geo.isCompliant,
          geofenceStatus: geo.status,
          items: itemsBySaleId.get(Number(s.id)) || [],
        };
      }),
      visits: allVisits.map((v: any) => {
        const checkInMs = v.checkInAt ? new Date(v.checkInAt).getTime() : NaN;
        const checkOutMs = v.checkOutAt ? new Date(v.checkOutAt).getTime() : NaN;
        const dwell =
          Number(v.dwellTimeSeconds || 0) > 0
            ? Number(v.dwellTimeSeconds)
            : Number.isFinite(checkInMs)
              ? Math.max(0, Math.round(((Number.isFinite(checkOutMs) ? checkOutMs : Date.now()) - checkInMs) / 1000))
              : 0;
        return {
          ...v,
          id: Number(v.id),
          customerId: v.customerId != null ? Number(v.customerId) : null,
          dwellTimeSeconds: v.dwellKnown === false ? 0 : dwell,
          dwellKnown: v.dwellKnown !== false,
          isStillOpen: !v.checkOutAt,
          checkInLat: v.checkInLat != null ? Number(v.checkInLat) : null,
          checkInLng: v.checkInLng != null ? Number(v.checkInLng) : null,
          geofenceDistanceMeters: v.geofenceDistanceMeters == null ? null : Number(v.geofenceDistanceMeters),
          hasSale: Boolean(v.hasSale) || v.saleId != null || Number(v.saleAmount || 0) > 0,
          saleAmount: Number(v.saleAmount || 0),
          gpsReason:
            v.checkInLat == null || v.checkInLng == null
              ? 'rep_gps_missing'
              : v.isUnmappedCustomer
                ? 'shop_unmapped'
                : null,
          gpsMissingReason: v.checkInLat == null || v.checkInLng == null ? (v.gpsMissingReason ?? null) : null,
        };
      }),
      collections: effectiveCollections.slice(0, pageSize).map((c: any) => {
        const custCoords = extractCoordinatesFromCustomerLocation({ metadata: c.customerMetadata });
        const geo = evaluateGeofenceCompliance({
          repLat: c.gpsLat != null ? Number(c.gpsLat) : null,
          repLng: c.gpsLng != null ? Number(c.gpsLng) : null,
          customerLat: custCoords?.lat ?? null,
          customerLng: custCoords?.lng ?? null,
          maxAllowedMeters: 300,
        });
        const { customerMetadata: _cm, ...rest } = c;
        return {
          ...rest,
          id: Number(c.id),
          amount: Number(c.amount || 0),
          gpsLat: c.gpsLat != null ? Number(c.gpsLat) : undefined,
          gpsLng: c.gpsLng != null ? Number(c.gpsLng) : undefined,
          distanceMeters: geo.distanceMeters,
          isWithinGeofence: geo.isCompliant,
          geofenceStatus: geo.status,
        };
      }),
      returns: returns.slice(0, pageSize).map((r: any) => ({
        ...r,
        id: Number(r.id),
        totalAmount: Number(r.totalAmount || 0),
        refundMethod: r.refundMethod || 'credit',
      })),
      vanStock: effectiveVanStock.map((v: any) => ({
        ...v,
        productId: Number(v.productId),
        retailPrice: Number(v.retailPrice || 0),
        costPrice: Number(v.costPrice || 0),
        qty: Number(v.qty || 0),
        ceilingQty: physicalCountCeiling(Number(v.qty || 0), countCeilings.get(Number(v.productId))).ceilingQty,
      })),
    };
  }
}
