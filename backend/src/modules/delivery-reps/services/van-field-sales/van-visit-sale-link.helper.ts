import { sql } from '../../../../database/kysely';
import { toNumericTenantScope } from '../../../../common/utils/numeric-tenant-scope.util';
import { FmcgVisitExecutionEngine } from '../../fmcg-visit-execution.engine';
import { extractCoordinatesFromCustomerLocation, isValidCoordinatePair } from '../../rep-target.engine';

const MAX_VISIT_WINDOW_MS = 6 * 60 * 60 * 1000;

export interface ResolvedOpenVisit {
  id: number;
  tripId: number | null;
  checkInAt: string | Date;
  checkInLat: number | null;
  checkInLng: number | null;
}

/**
 * Pure helper: pick the valid arrival timestamp for a sale-created visit.
 * Accepts a client-recorded `visitStartedAt` only when it is valid,
 * precedes or equals the sale instant, and falls within 6 hours before it
 * (so stale/corrupt device stamps can never fabricate multi-day dwell).
 */
export function resolveVisitCheckInInstant(visitStartedAt: string | Date | null | undefined, saleInstant: Date): Date {
  if (!visitStartedAt) return saleInstant;
  const parsed = visitStartedAt instanceof Date ? visitStartedAt : new Date(visitStartedAt);
  if (Number.isNaN(parsed.getTime())) return saleInstant;
  const diffMs = saleInstant.getTime() - parsed.getTime();
  if (diffMs < 0 || diffMs > MAX_VISIT_WINDOW_MS) return saleInstant;
  return parsed;
}

/**
 * Finds the active open store visit (`check_out_at IS NULL`) for this
 * rep + customer on the current trip (or opened before trip open with
 * `trip_id IS NULL`), so the sale can inherit its GPS if checkout timed
 * out and link/close it cleanly.
 */
export async function resolveOpenVisitForSale(
  trxAny: any,
  args: {
    tenantId: string;
    tripId: number;
    repId: number;
    resolvedCustomerId: number | null;
  },
): Promise<ResolvedOpenVisit | null> {
  if (!args.resolvedCustomerId) return null;
  const visitsTable = await sql<{
    reg: string | null;
  }>`SELECT to_regclass('public.van_store_visits')::text AS reg`.execute(trxAny);
  if (!visitsTable.rows[0]?.reg) return null;

  const openVisit = await trxAny
    .selectFrom('van_store_visits')
    .select(['id', 'trip_id', 'check_in_at', 'check_in_lat', 'check_in_lng'])
    .where('tenant_id', '=', args.tenantId)
    .where('rep_id', '=', args.repId)
    .where('customer_id', '=', args.resolvedCustomerId)
    .where('check_out_at', 'is', null)
    .where((eb: any) => eb.or([eb('trip_id', '=', args.tripId), eb('trip_id', 'is', null)]))
    .orderBy('check_in_at', 'desc')
    .executeTakeFirst();

  if (!openVisit) return null;
  const lat = openVisit.check_in_lat != null ? Number(openVisit.check_in_lat) : null;
  const lng = openVisit.check_in_lng != null ? Number(openVisit.check_in_lng) : null;
  return {
    id: Number(openVisit.id),
    tripId: openVisit.trip_id != null ? Number(openVisit.trip_id) : null,
    checkInAt: openVisit.check_in_at,
    checkInLat: lat != null && Number.isFinite(lat) ? lat : null,
    checkInLng: lng != null && Number.isFinite(lng) ? lng : null,
  };
}

/**
 * Resolve effective GPS for a field sale: prefer fresh checkout coordinates,
 * otherwise inherit the open store visit's check-in coordinates so a shop
 * visit that already captured GPS never saves as "بدون GPS (انتهت مهلة الالتقاط)".
 */
export function resolveEffectiveSaleGps(args: {
  payloadLat?: number | null;
  payloadLng?: number | null;
  openVisit?: ResolvedOpenVisit | null;
  gpsMissingReason?: string | null;
}): {
  lat: number | null;
  lng: number | null;
  gpsMissingReason: string | null;
} {
  const pLat = args.payloadLat != null ? Number(args.payloadLat) : NaN;
  const pLng = args.payloadLng != null ? Number(args.payloadLng) : NaN;
  if (isValidCoordinatePair(pLat, pLng)) {
    return { lat: pLat, lng: pLng, gpsMissingReason: null };
  }
  const vLat = args.openVisit?.checkInLat != null ? Number(args.openVisit.checkInLat) : NaN;
  const vLng = args.openVisit?.checkInLng != null ? Number(args.openVisit.checkInLng) : NaN;
  if (isValidCoordinatePair(vLat, vLng)) {
    return { lat: vLat, lng: vLng, gpsMissingReason: null };
  }
  return {
    lat: null,
    lng: null,
    gpsMissingReason: args.gpsMissingReason || null,
  };
}

// Extracted from execute-field-sale-internal.ts (file-size cap): the
// visit-sale link (or auto-opened sale visit) + breadcrumb trail point,
// run inside the sale transaction.
export async function linkOpenVisitToSale(
  trxAny: any,
  args: {
    tenantId: string;
    accountId: string;
    tripId: number;
    repId: number;
    resolvedCustomerId: number | null;
    customerName?: string | null;
    createdSaleId: number;
    totalSale: number;
    deliveryGpsLat?: number | null;
    deliveryGpsLng?: number | null;
    saleInstant?: Date;
    visitStartedAt?: string | Date | null;
    openVisit?: ResolvedOpenVisit | null;
  },
): Promise<void> {
  const {
    tenantId,
    accountId,
    tripId,
    repId,
    resolvedCustomerId,
    customerName,
    createdSaleId,
    totalSale,
    deliveryGpsLat,
    deliveryGpsLng,
    visitStartedAt,
  } = args;
  const saleInstant = args.saleInstant ?? new Date();

  // INV-VAN-VISIT-SALE-LINK: link the open store visit to this sale
  // (has_sale/sale_id/amount + real dwell from check-in to sale), OR
  // open and record a store visit from the sale itself when no prior
  // check-in row exists — so every customer sale carries a real visit
  // with coordinates and dwell duration instead of "direct sale, 0m".
  const visitsTable = await sql<{
    reg: string | null;
  }>`SELECT to_regclass('public.van_store_visits')::text AS reg`.execute(trxAny);
  if (resolvedCustomerId && visitsTable.rows[0]?.reg) {
    const openVisit =
      args.openVisit !== undefined
        ? args.openVisit
        : await resolveOpenVisitForSale(trxAny, { tenantId, tripId, repId, resolvedCustomerId });

    if (openVisit) {
      const dwellSeconds = FmcgVisitExecutionEngine.calculateDwellTimeSeconds(openVisit.checkInAt, saleInstant);
      const patch: Record<string, any> = {
        has_sale: true,
        sale_id: createdSaleId,
        sale_amount: Number(totalSale || 0),
        dwell_time_seconds: dwellSeconds,
        updated_at: sql`NOW()`,
      };
      if (openVisit.tripId == null) patch.trip_id = tripId;
      if (
        (openVisit.checkInLat == null || openVisit.checkInLng == null) &&
        deliveryGpsLat != null &&
        deliveryGpsLng != null &&
        isValidCoordinatePair(Number(deliveryGpsLat), Number(deliveryGpsLng))
      ) {
        patch.check_in_lat = Number(deliveryGpsLat);
        patch.check_in_lng = Number(deliveryGpsLng);
      }
      await trxAny
        .updateTable('van_store_visits')
        .set(patch)
        .where('id', '=', Number(openVisit.id))
        .where('tenant_id', '=', tenantId)
        .execute();
    } else {
      // No open check-in row existed (direct sale, new customer, offline
      // or raced check-in): open a real visit backed by this sale's GPS
      // and arrival-to-sale dwell time.
      const custRow = await trxAny
        .selectFrom('customers')
        .select([
          'name',
          'metadata',
          sql<number | null>`to_jsonb(customers)->>'gps_lat'`.as('gps_lat'),
          sql<number | null>`to_jsonb(customers)->>'gps_lng'`.as('gps_lng'),
        ])
        .where('id', '=', resolvedCustomerId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()
        .catch(() => null);

      const metaCoords = custRow?.metadata
        ? extractCoordinatesFromCustomerLocation({ metadata: custRow.metadata })
        : null;
      const customerLat = custRow?.gps_lat != null ? Number(custRow.gps_lat) : (metaCoords?.lat ?? null);
      const customerLng = custRow?.gps_lng != null ? Number(custRow.gps_lng) : (metaCoords?.lng ?? null);
      const repLat = deliveryGpsLat != null && Number.isFinite(Number(deliveryGpsLat)) ? Number(deliveryGpsLat) : null;
      const repLng = deliveryGpsLng != null && Number.isFinite(Number(deliveryGpsLng)) ? Number(deliveryGpsLng) : null;

      const geo = FmcgVisitExecutionEngine.evaluateGeofence(customerLat, customerLng, repLat, repLng, 300);
      const checkInAt = resolveVisitCheckInInstant(visitStartedAt, saleInstant);
      const dwellSeconds = FmcgVisitExecutionEngine.calculateDwellTimeSeconds(checkInAt, saleInstant);

      const colsRes = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'van_store_visits'
      `
        .execute(trxAny)
        .catch(() => ({ rows: [] as Array<{ column_name: string }> }));
      const colSet = new Set(colsRes.rows.map((r) => r.column_name));

      const values: Record<string, any> = {
        tenant_id: tenantId,
        account_id: toNumericTenantScope(accountId),
        trip_id: tripId,
        rep_id: repId,
        customer_id: resolvedCustomerId,
        customer_name: custRow?.name || customerName || `عميل #${resolvedCustomerId}`,
        check_in_at: checkInAt.toISOString(),
        check_out_at: saleInstant.toISOString(),
        dwell_time_seconds: dwellSeconds,
        check_in_lat: repLat,
        check_in_lng: repLng,
        is_geofence_valid: geo.isValid,
        geofence_distance_meters: geo.distanceMeters,
        has_sale: true,
        sale_id: createdSaleId,
        sale_amount: Number(totalSale || 0),
        has_collection: false,
        collection_amount: 0,
        store_inventory: JSON.stringify([]),
        created_at: saleInstant.toISOString(),
        updated_at: saleInstant.toISOString(),
      };
      if (colSet.has('is_unmapped_customer')) {
        values.is_unmapped_customer = geo.isUnmappedCustomer;
      }
      await trxAny
        .insertInto('van_store_visits')
        .values({ ...values, tenant_id: tenantId })
        .execute();
    }
  }

  const crumbsTable = await sql<{
    reg: string | null;
  }>`SELECT to_regclass('public.van_rep_live_breadcrumbs')::text AS reg`.execute(trxAny);
  if (crumbsTable.rows[0]?.reg && deliveryGpsLat != null && deliveryGpsLng != null) {
    await trxAny
      .insertInto('van_rep_live_breadcrumbs')
      .values({
        tenant_id: tenantId,
        account_id: toNumericTenantScope(accountId),
        trip_id: tripId,
        rep_id: repId,
        latitude: Number(deliveryGpsLat),
        longitude: Number(deliveryGpsLng),
        speed_kmh: 0,
        battery_level: 100,
        recorded_at: saleInstant.toISOString(),
        created_at: saleInstant.toISOString(),
      })
      .execute();
  }
}
