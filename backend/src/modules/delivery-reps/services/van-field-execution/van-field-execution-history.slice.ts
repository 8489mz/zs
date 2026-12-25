import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { FmcgVisitExecutionEngine } from '../../fmcg-visit-execution.engine';
import { extractCoordinatesFromCustomerLocation } from '../../rep-target.engine';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../../../accounting/accounting-door';
import { getTenantTimezone } from '../../../../common/utils/tenant-timezone.util';

export class VanFieldExecutionHistorySlice {
  constructor(private readonly db: Kysely<Database>) {}

  /**
   * 8. Get Store Visits History & Strike-Rate KPIs for Supervisor
   */
  async getVisitsHistory(
    tenantId: string,
    filters?: {
      tripId?: number;
      repId?: number;
      customerId?: number;
      date?: string;
      noSaleOnly?: boolean;
      limit?: number;
    },
  ) {
    // 1. Fetch visits recorded via itinerary check-in
    let q = this.db.selectFrom('van_store_visits').selectAll().where('tenant_id', '=', tenantId);

    // P7 (single-server-clock rule): a visit's business day is its
    // check-in instant in the TENANT zone — resolve the zone once
    // when a date filter is given; plain DATE() is the DB session
    // timezone, which is not the tenant day.
    const businessTimezone = filters?.date ? await getTenantTimezone(this.db, tenantId) : null;

    if (filters?.tripId) q = q.where('trip_id', '=', filters.tripId);
    if (filters?.repId) q = q.where('rep_id', '=', filters.repId);
    if (filters?.customerId) q = q.where('customer_id', '=', filters.customerId);
    if (filters?.noSaleOnly) q = q.where('has_sale', '=', false);
    if (filters?.date) {
      q = q.where(sql`DATE(check_in_at AT TIME ZONE ${businessTimezone})`, '=', filters.date);
    }

    // Show-all: default page is generous and the response carries
    // the true total + truncated flag, so a busy day never silently
    // reads as "only a few visits" (supervisor report 2026-12-25).
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(filters?.limit) || 500)));
    const rows = await q.orderBy('check_in_at', 'desc').limit(limit).execute();

    // 2. Fetch direct van field sales (cash / walk-in sales) not already linked in van_store_visits
    let directVisits: any[] = [];
    if (!filters?.noSaleOnly) {
      const linkedSaleIds = rows.map((r) => r.sale_id).filter(Boolean);
      let sq = this.db
        .selectFrom('sales as s')
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
        )
        .select([
          's.id',
          's.van_trip_id as trip_id',
          's.delivery_rep_id as rep_id',
          's.customer_id',
          sql<string>`coalesce(c.name, s.customer_name, 'عميل نقدي عام')`.as('customer_name'),
          's.created_at as check_in_at',
          's.created_at as check_out_at',
          sql<number>`cast(s.delivery_gps_lat as double precision)`.as('check_in_lat'),
          sql<number>`cast(s.delivery_gps_lng as double precision)`.as('check_in_lng'),
          's.total as sale_amount',
          's.payment_type',
          's.doc_no',
          's.gps_missing_reason',
          'c.metadata as customer_metadata',
          sql<number | null>`to_jsonb(c)->>'gps_lat'`.as('customer_gps_lat'),
          sql<number | null>`to_jsonb(c)->>'gps_lng'`.as('customer_gps_lng'),
        ])
        .where('s.tenant_id', '=', tenantId)
        .where('s.van_trip_id', 'is not', null);

      if (filters?.tripId) sq = sq.where('s.van_trip_id', '=', filters.tripId);
      if (filters?.repId) sq = sq.where('s.delivery_rep_id', '=', filters.repId);
      if (filters?.customerId) sq = sq.where('s.customer_id', '=', filters.customerId);
      if (filters?.date) {
        sq = sq.where(sql`DATE(s.created_at AT TIME ZONE ${businessTimezone})`, '=', filters.date);
      }
      if (linkedSaleIds.length > 0) {
        sq = sq.where('s.id', 'not in', linkedSaleIds);
      }

      const directSales = await sq.orderBy('s.created_at', 'desc').limit(limit).execute();

      // INV-VAN-GEOFENCE-NO-COORDS: a direct sale is NOT a verified
      // visit — the old code hardcoded is_geofence_valid:true at
      // distance 0 here, so every unlinked field sale (including
      // walk-in cash sales and sales to shops with no coordinates)
      // rendered as "مطابق (0م)". Evaluate each sale through the
      // same engine as check-in: no shop coordinates => not valid,
      // no distance, unmapped flag set; a mapped shop with the rep
      // on site still passes honestly.
      directVisits = directSales.map((s: any) => {
        const custCoords = extractCoordinatesFromCustomerLocation({ metadata: s.customer_metadata ?? null });
        const geo = FmcgVisitExecutionEngine.evaluateGeofence(
          s.customer_gps_lat != null ? Number(s.customer_gps_lat) : (custCoords?.lat ?? null),
          s.customer_gps_lng != null ? Number(s.customer_gps_lng) : (custCoords?.lng ?? null),
          s.check_in_lat != null ? Number(s.check_in_lat) : null,
          s.check_in_lng != null ? Number(s.check_in_lng) : null,
          300,
        );
        return {
          id: -Number(s.id),
          trip_id: s.trip_id ? Number(s.trip_id) : null,
          rep_id: s.rep_id ? Number(s.rep_id) : 0,
          customer_id: s.customer_id ? Number(s.customer_id) : null,
          customer_name: s.customer_name || 'عميل نقدي عام',
          check_in_at: s.check_in_at,
          check_out_at: s.check_out_at,
          // A direct sale has no check-in, so its duration is
          // UNKNOWN — never a fabricated 60s that reads as a real
          // "1 minute" visit (supervisor report 2026-12-25).
          dwell_time_seconds: 0,
          dwell_known: false,
          check_in_lat: s.check_in_lat != null ? Number(s.check_in_lat) : null,
          check_in_lng: s.check_in_lng != null ? Number(s.check_in_lng) : null,
          is_geofence_valid: geo.isValid,
          geofence_distance_meters: geo.distanceMeters,
          is_unmapped_customer: geo.isUnmappedCustomer,
          has_sale: true,
          sale_id: Number(s.id),
          sale_amount: Number(s.sale_amount || 0),
          // INV-VAN-VISITS-TRACKING-COLLECTIONS: a cash sale is cash in
          // hand, not a collection — it must not inflate "تحصيلات".
          has_collection: false,
          collection_amount: 0,
          no_sale_reason: null,
          gps_missing_reason: s.gps_missing_reason ?? null,
          no_sale_notes: s.doc_no ? `فاتورة بيع مباشر #${s.doc_no}` : 'فاتورة بيع ميداني',
          store_inventory: '[]',
        };
      });
    }

    // Real duration only: stored dwell, else check-out minus
    // check-in, else elapsed-so-far for a still-open visit. A
    // direct sale (dwell_known=false) stays unknown.
    for (const r of rows as Array<(typeof rows)[number] & { dwell_known?: boolean }>) {
      if (Number(r.dwell_time_seconds || 0) <= 0 && r.check_in_at) {
        r.dwell_time_seconds = FmcgVisitExecutionEngine.calculateDwellTimeSeconds(
          r.check_in_at,
          r.check_out_at || new Date(),
        );
      }
      if (!r.has_sale && (r.sale_id != null || Number(r.sale_amount || 0) > 0)) {
        r.has_sale = true;
      }
      r.dwell_known = true;
    }
    // INV-VAN-VISIT-SALE-LINK (read side, historical rows): a sale
    // made during a checked-in visit that was never linked merges
    // into that visit — real duration check-in->sale/check-out,
    // one row — instead of a no-sale visit + unknown-duration sale.
    const unmergedDirect: any[] = [];
    for (const dv of directVisits) {
      const saleMs = new Date(dv.check_in_at).getTime();
      const match = (rows as Array<(typeof rows)[number] & { gps_missing_reason?: string | null }>).find((r) => {
        if (r.sale_id) return false;
        const sameTripOrPreTrip =
          Number(r.trip_id) === Number(dv.trip_id) || (r.trip_id == null && Number(r.rep_id) === Number(dv.rep_id));
        if (!sameTripOrPreTrip) return false;
        if (dv.customer_id == null || Number(r.customer_id) !== Number(dv.customer_id)) return false;
        const inMs = new Date(r.check_in_at).getTime();
        const outMs = r.check_out_at ? new Date(r.check_out_at).getTime() : Number.POSITIVE_INFINITY;
        return saleMs >= inMs - 60_000 && saleMs <= outMs + 30 * 60_000;
      });
      if (match) {
        match.has_sale = true;
        match.sale_id = dv.sale_id;
        match.sale_amount = dv.sale_amount;
        if (match.check_in_lat == null && dv.check_in_lat != null) {
          match.check_in_lat = dv.check_in_lat;
          match.check_in_lng = dv.check_in_lng;
          match.gps_missing_reason = null;
        }
        if (!match.check_out_at) {
          match.dwell_time_seconds = Math.max(0, Math.round((saleMs - new Date(match.check_in_at).getTime()) / 1000));
        }
      } else {
        unmergedDirect.push(dv);
      }
    }
    directVisits = unmergedDirect;
    const allVisits = [...rows, ...directVisits].sort((a: any, b: any) => {
      const ta = new Date(a.check_in_at).getTime();
      const tb = new Date(b.check_in_at).getTime();
      return tb - ta;
    });

    // Pass the tenant's book digits into the pure engine: without this
    // the engine would default to 2 and cut a 3-decimal tenant's fils
    // off the visit sales/collections totals.
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));
    // INV-VAN-VISITS-TRACKING-COLLECTIONS: the engine can only sum
    // what the visit rows carry, and a field collection is recorded
    // from the collection tab with no visit row (the visit auto-ends
    // after a sale), so real collections never reached the total.
    // Source "تحصيلات" from the same customer_payments vouchers the
    // trip cash_collected counter accumulates — the same table
    // checkOutVisit verifies a collection amount against — scoped
    // exactly like the visits above. Only rows with a van_trip_id
    // count: a plain customer payment has none and is not a field
    // collection.
    let collectionsQuery = this.db
      .selectFrom('customer_payments')
      .select(sql<number>`coalesce(sum(amount), 0)`.as('total'))
      .where('tenant_id', '=', tenantId)
      .where('van_trip_id', 'is not', null);
    if (filters?.tripId) collectionsQuery = collectionsQuery.where('van_trip_id', '=', filters.tripId);
    if (filters?.repId) collectionsQuery = collectionsQuery.where('rep_id', '=', filters.repId);
    if (filters?.customerId) collectionsQuery = collectionsQuery.where('customer_id', '=', filters.customerId);
    if (filters?.date) {
      collectionsQuery = collectionsQuery.where(
        sql`DATE(created_at AT TIME ZONE ${businessTimezone})`,
        '=',
        filters.date,
      );
    }
    const collectionsRow = await collectionsQuery.executeTakeFirst();
    const metrics = {
      ...FmcgVisitExecutionEngine.calculateStrikeRateMetrics(allVisits, moneyDigits),
      totalCollectionsAmount: roundMoney(Number(collectionsRow?.total || 0), moneyDigits),
    };

    // True totals in the same scope (before the page limit), so
    // the supervisor sees "showing X of Y" instead of a silent cap.
    let visitsCountQuery = this.db
      .selectFrom('van_store_visits')
      .select(sql<number>`count(*)`.as('total'))
      .where('tenant_id', '=', tenantId);
    if (filters?.tripId) visitsCountQuery = visitsCountQuery.where('trip_id', '=', filters.tripId);
    if (filters?.repId) visitsCountQuery = visitsCountQuery.where('rep_id', '=', filters.repId);
    if (filters?.customerId) visitsCountQuery = visitsCountQuery.where('customer_id', '=', filters.customerId);
    if (filters?.noSaleOnly) visitsCountQuery = visitsCountQuery.where('has_sale', '=', false);
    if (filters?.date) {
      visitsCountQuery = visitsCountQuery.where(
        sql`DATE(check_in_at AT TIME ZONE ${businessTimezone})`,
        '=',
        filters.date,
      );
    }
    const visitsCountRow = await visitsCountQuery.executeTakeFirst();
    const storeVisitsTotal = Number(visitsCountRow?.total || 0);
    const totalCount = storeVisitsTotal + directVisits.length;
    const truncated = storeVisitsTotal > rows.length || directVisits.length >= limit;

    return {
      ok: true,
      metrics,
      totalCount,
      returnedCount: allVisits.length,
      truncated,
      visits: allVisits.map((r: any) => ({
        id: r.id,
        tripId: r.trip_id,
        repId: r.rep_id,
        customerId: r.customer_id,
        customerName: r.customer_name,
        checkInAt: r.check_in_at,
        checkOutAt: r.check_out_at,
        // Rep GPS actually captured at check-in / sale — the
        // supervisor badge must distinguish "rep GPS recorded, shop
        // location still learning" from "no GPS from the phone".
        checkInLat: r.check_in_lat != null ? Number(r.check_in_lat) : null,
        checkInLng: r.check_in_lng != null ? Number(r.check_in_lng) : null,
        gpsReason:
          r.check_in_lat == null || r.check_in_lng == null
            ? 'rep_gps_missing'
            : r.is_unmapped_customer
              ? 'shop_unmapped'
              : null,
        gpsMissingReason: r.check_in_lat == null || r.check_in_lng == null ? (r.gps_missing_reason ?? null) : null,
        dwellTimeSeconds: Number(r.dwell_time_seconds || 0),
        dwellKnown: r.dwell_known !== false,
        isStillOpen: r.dwell_known !== false && !r.check_out_at,
        isGeofenceValid: r.is_geofence_valid,
        // INV-VAN-GEOFENCE-NO-COORDS: keep null as null — `|| 0`
        // here used to resurrect the false "مطابق (0م)" for
        // unmapped shops on the last mile to the UI.
        geofenceDistanceMeters: r.geofence_distance_meters == null ? null : Number(r.geofence_distance_meters),
        isUnmappedCustomer: Boolean(r.is_unmapped_customer),
        hasSale: Boolean(r.has_sale) || r.sale_id != null || Number(r.sale_amount || 0) > 0,
        saleId: r.sale_id,
        saleAmount: Number(r.sale_amount || 0),
        hasCollection: r.has_collection,
        collectionAmount: Number(r.collection_amount || 0),
        noSaleReason: r.no_sale_reason,
        noSaleNotes: r.no_sale_notes,
        storeInventory: typeof r.store_inventory === 'string' ? JSON.parse(r.store_inventory) : r.store_inventory || [],
      })),
    };
  }
}
