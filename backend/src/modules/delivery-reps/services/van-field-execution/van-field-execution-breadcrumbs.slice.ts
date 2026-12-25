import { Kysely, sql } from '../../../../database/kysely';
import { toNumericTenantScope } from '../../../../common/utils/numeric-tenant-scope.util';
import type { SqlBool } from 'kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { BreadcrumbPayload } from './van-field-execution.types';

export interface VanFieldExecutionBreadcrumbsSliceBoundDeps {
  assertTripOwnedByRep: (...args: any[]) => any;
}

export class VanFieldExecutionBreadcrumbsSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly bound: VanFieldExecutionBreadcrumbsSliceBoundDeps,
  ) {}

  private async assertTripOwnedByRep(tenantId: string, tripId: number, repId: number) {
    return this.bound.assertTripOwnedByRep(tenantId, tripId, repId);
  }

  /**
   * 6. Live Breadcrumb Recording: Saves rep GPS points for breadcrumb trail
   */
  async recordLiveBreadcrumb(tenantId: string, accountId: string | number, repId: number, payload: BreadcrumbPayload) {
    if (!payload.tripId || payload.latitude == null || payload.longitude == null) {
      throw new AppError('بيانات التتبع ناقصة', 'INVALID_BREADCRUMB_DATA', 400);
    }

    // INV-REP-DRIVER-WRITES-OWNERSHIP (M16/D7): GPS points land only
    // on the caller's own trip — another rep's trail cannot be
    // injected or polluted.
    await this.assertTripOwnedByRep(tenantId, payload.tripId, repId);

    const [breadcrumb] = await this.db
      .insertInto('van_rep_live_breadcrumbs')
      .values({
        tenant_id: tenantId,
        account_id: toNumericTenantScope(accountId),
        trip_id: payload.tripId,
        rep_id: repId,
        latitude: payload.latitude,
        longitude: payload.longitude,
        speed_kmh: payload.speedKmh || 0,
        battery_level: payload.batteryLevel || 100,
        recorded_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      })
      .returningAll()
      .execute();

    return { ok: true, breadcrumbId: breadcrumb.id };
  }

  /**
   * 7. Get Live Trip Breadcrumbs for Supervisor Map
   */
  async getLiveTripBreadcrumbs(tenantId: string, tripId: number) {
    const points = await this.db
      .selectFrom('van_rep_live_breadcrumbs')
      .selectAll()
      .where('trip_id', '=', tripId)
      .where('tenant_id', '=', tenantId)
      .orderBy('recorded_at', 'asc')
      .execute();

    // Fetch trip sales with recorded GPS to attach operational details to waypoints
    const salesWaypoints = await this.db
      .selectFrom('sales as s')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.doc_no',
        sql<number>`cast(s.delivery_gps_lat as double precision)`.as('latitude'),
        sql<number>`cast(s.delivery_gps_lng as double precision)`.as('longitude'),
        's.created_at as recorded_at',
        sql<string>`coalesce(c.name, s.customer_name, 'عميل نقدي عام')`.as('customer_name'),
        's.customer_phone',
        's.total as sale_amount',
        's.payment_type',
        's.note',
      ])
      .where('s.tenant_id', '=', tenantId)
      .where('s.van_trip_id', '=', tripId)
      .where(sql<SqlBool>`s.delivery_gps_lat is not null`)
      .where(sql<SqlBool>`s.delivery_gps_lng is not null`)
      .orderBy('s.created_at', 'asc')
      .execute();

    // INV-VAN-BREADCRUMB-SALE-VISIT: merge recorded trail points
    // with sale + visit instants, deduped — a trip full of sales
    // must never read "no tracking points" because the phone's
    // breadcrumb POST was offline or never fired.
    const visitWaypoints = await this.db
      .selectFrom('van_store_visits as v')
      .select([
        'v.id',
        sql<number>`cast(v.check_in_lat as double precision)`.as('latitude'),
        sql<number>`cast(v.check_in_lng as double precision)`.as('longitude'),
        'v.check_in_at as recorded_at',
        'v.customer_name',
      ])
      .where('v.tenant_id', '=', tenantId)
      .where('v.trip_id', '=', tripId)
      .where('v.check_in_lat', 'is not', null)
      .where('v.check_in_lng', 'is not', null)
      .orderBy('v.check_in_at', 'asc')
      .execute()
      .catch(() => []);

    type Point = Record<string, any>;
    const merged: Point[] = [
      ...points.map((pt: any) => ({
        id: pt.id,
        latitude: Number(pt.latitude),
        longitude: Number(pt.longitude),
        speedKmh: Number(pt.speed_kmh || 0),
        batteryLevel: Number(pt.battery_level || 100),
        recordedAt: pt.recorded_at,
        customerName: null,
        customerPhone: null,
        docNo: null,
        saleAmount: null,
        paymentType: null,
        notes: null,
        eventType: 'waypoint',
      })),
      ...visitWaypoints.map((v: any) => ({
        id: `visit-${v.id}`,
        latitude: Number(v.latitude),
        longitude: Number(v.longitude),
        speedKmh: 0,
        batteryLevel: 100,
        recordedAt: v.recorded_at,
        customerName: v.customer_name || null,
        customerPhone: null,
        docNo: null,
        saleAmount: null,
        paymentType: null,
        notes: null,
        eventType: 'visit',
      })),
      ...salesWaypoints.map((sp: any) => ({
        id: -Number(sp.id),
        latitude: Number(sp.latitude),
        longitude: Number(sp.longitude),
        speedKmh: 0,
        batteryLevel: 100,
        recordedAt: sp.recorded_at,
        customerName: sp.customer_name || 'عميل نقدي عام',
        customerPhone: sp.customer_phone || null,
        docNo: sp.doc_no || `SALE-${sp.id}`,
        saleAmount: Number(sp.sale_amount || 0),
        paymentType: sp.payment_type || 'cash',
        notes: sp.note || null,
        eventType: 'sale',
      })),
    ]
      .filter((pt) => Number.isFinite(pt.latitude) && Number.isFinite(pt.longitude))
      .sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());

    // Dedupe same-instant same-place points (check-in breadcrumb +
    // visit row + sale row are one stop, not three stations);
    // keep the richest record (sale > visit > waypoint).
    const rank = (pt: Point) => (pt.eventType === 'sale' ? 3 : pt.eventType === 'visit' ? 2 : 1);
    const deduped: Point[] = [];
    for (const pt of merged) {
      const prev = deduped[deduped.length - 1];
      const sameStop =
        prev &&
        Math.abs(new Date(pt.recordedAt).getTime() - new Date(prev.recordedAt).getTime()) <= 120_000 &&
        Math.abs(pt.latitude - prev.latitude) < 0.0005 &&
        Math.abs(pt.longitude - prev.longitude) < 0.0005;
      if (sameStop) {
        if (rank(pt) > rank(prev)) deduped[deduped.length - 1] = { ...prev, ...pt };
        continue;
      }
      deduped.push(pt);
    }

    return { ok: true, tripId, pointsCount: deduped.length, breadcrumbs: deduped };
  }
}
