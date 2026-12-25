import { getTenantTimezone, todayTenantDate } from '../../../common/utils/tenant-timezone.util';
import { toNumericTenantScope } from '../../../common/utils/numeric-tenant-scope.util';
import { sql } from '../../../database/kysely';
import {
  calculateHaversineDistanceMeters,
  extractCoordinatesFromCustomerLocation,
  isValidCoordinatePair,
} from '../rep-target/rep-geo.slice';

/**
 * Van customer GPS location learning (owner decision 2026-12-23).
 *
 * Emad's wholesale customers have no addresses or known locations,
 * and reps allegedly invent fake customers. Instead of demanding a
 * location nobody has, the system learns it from the rep's own GPS:
 *
 * 1. Every van visit/sale point for a customer with NO confirmed
 *    location is recorded as a candidate observation (server-side
 *    timestamp; an offline queued sale contributes the GPS payload
 *    it already carries, stamped on receipt like the sale itself).
 * 2. The location is confirmed/locked only after at least 3
 *    observations on at least 2 different tenant-local days
 *    (tenant timezone, never UTC dates) that sit within
 *    100m of their median point (owner Neon package 2026-12-24:
 *    tightened from 200m so one coffee-shop seat cannot confirm
 *    several invented shops around it) — same-day repeats alone never
 *    confirm (one parked afternoon is not a shop), and scattered
 *    points never confirm. The confirmed point is the median of
 *    the consistent cluster, written to customers.gps_lat/gps_lng
 *    with source 'gps_learned' and mirrored into metadata so the
 *    existing geofence readers see it unchanged.
 * 3. After confirmation a far visit/sale (>200m) warns and logs
 *    through the existing geofence fraud-radar path — it NEVER
 *    blocks the sale and never asks for a supervisor PIN.
 * 4. A location the manager set by hand (metadata coordinates with
 *    no learned source) is treated as already known: learning
 *    never overwrites it.
 * 5. A manager can reset a learned location; the columns and the
 *    observations are cleared and learning starts again.
 * 6. Anti-coffee-shop cluster alert (owner Neon package
 *    2026-12-24): when a location confirms and 3+ different
 *    customers of the same tenant now hold confirmed locations
 *    within 50m of the new point, a radar alert names them.
 *    Signal only — never a block, never a PIN.
 *
 * Every read/write is tenant-scoped. Callers wrap this in
 * try/catch: location learning must never fail a visit or a sale.
 */

export const VAN_LOCATION_CONFIRM_RADIUS_METERS = 100;
export const VAN_LOCATION_CONFIRM_MIN_OBSERVATIONS = 3;
export const VAN_LOCATION_CONFIRM_MIN_DAYS = 2;
export const VAN_LOCATION_FAR_METERS = 200;
export const VAN_LOCATION_CLUSTER_RADIUS_METERS = 50;
export const VAN_LOCATION_CLUSTER_MIN_CUSTOMERS = 3;

export interface LocationObservationPoint {
  lat: number;
  lng: number;
  observedAt: string | Date;
}

export interface LocationConfirmation {
  lat: number;
  lng: number;
  observationCount: number;
  dayCount: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function dayKey(value: string | Date, timezone: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  // Tenant-local calendar day (single server clock + tenant
  // timezone rule) — never the UTC date: an evening point east of
  // UTC is already the next tenant day while still "today" in UTC,
  // and counting UTC days would confirm a location off one local
  // day's points split across two UTC dates.
  return todayTenantDate(timezone, date);
}

/**
 * Pure confirmation rule: at least 3 observations on at least 2
 * different tenant-local days (in `timezone`, resolved by the
 * caller via getTenantTimezone) within 100m of the median point
 * of all observations. Returns the cluster median, or null.
 */
export function evaluateLocationConfirmation(
  observations: LocationObservationPoint[],
  timezone: string,
): LocationConfirmation | null {
  const valid = observations.filter((o) => isValidCoordinatePair(Number(o.lat), Number(o.lng)));
  if (valid.length < VAN_LOCATION_CONFIRM_MIN_OBSERVATIONS) return null;

  const medianLat = median(valid.map((o) => Number(o.lat)));
  const medianLng = median(valid.map((o) => Number(o.lng)));
  const cluster = valid.filter(
    (o) =>
      calculateHaversineDistanceMeters(medianLat, medianLng, Number(o.lat), Number(o.lng)) <=
      VAN_LOCATION_CONFIRM_RADIUS_METERS,
  );
  if (cluster.length < VAN_LOCATION_CONFIRM_MIN_OBSERVATIONS) return null;

  const days = new Set(cluster.map((o) => dayKey(o.observedAt, timezone)));
  if (days.size < VAN_LOCATION_CONFIRM_MIN_DAYS) return null;

  return {
    lat: median(cluster.map((o) => Number(o.lat))),
    lng: median(cluster.map((o) => Number(o.lng))),
    observationCount: cluster.length,
    dayCount: days.size,
  };
}

export interface RecordObservationParams {
  tenantId: string;
  accountId?: number | string | null;
  customerId: number;
  repId?: number | null;
  tripId?: number | null;
  visitId?: number | null;
  saleId?: number | null;
  source: 'field_visit' | 'store_visit' | 'sale';
  lat?: number | null;
  lng?: number | null;
  accuracyMeters?: number | null;
}

export interface RecordObservationResult {
  status: 'no_gps' | 'customer_not_found' | 'candidate' | 'confirmed_now' | 'already_confirmed';
  /** Distance from the confirmed/known location, when one exists. */
  distanceMeters: number | null;
  /** True when a known location exists and this point is >200m away. */
  isFarFromConfirmed: boolean;
  confirmedLat: number | null;
  confirmedLng: number | null;
  observationCount: number;
}

function parseMetadata(metadata: unknown): Record<string, any> {
  if (!metadata) return {};
  if (typeof metadata === 'string') {
    try {
      const parsed = JSON.parse(metadata);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof metadata === 'object' ? (metadata as Record<string, any>) : {};
}

/**
 * Records one GPS point for a customer and confirms the location
 * when the consistent-repeat rule is met. When a location is
 * already known (learned columns, or manager-set metadata), no
 * candidate is stored; the distance is reported so the caller can
 * warn/log a far point through the existing geofence path.
 */
export async function recordCustomerLocationObservation(
  db: any,
  params: RecordObservationParams,
): Promise<RecordObservationResult> {
  const empty: RecordObservationResult = {
    status: 'no_gps',
    distanceMeters: null,
    isFarFromConfirmed: false,
    confirmedLat: null,
    confirmedLng: null,
    observationCount: 0,
  };
  const lat = params.lat != null ? Number(params.lat) : NaN;
  const lng = params.lng != null ? Number(params.lng) : NaN;
  if (!isValidCoordinatePair(lat, lng)) return empty;

  const customer = await db
    .selectFrom('customers')
    .select([
      'id',
      'name',
      'metadata',
      sql<number | null>`to_jsonb(customers)->>'gps_lat'`.as('gps_lat'),
      sql<number | null>`to_jsonb(customers)->>'gps_lng'`.as('gps_lng'),
      sql<string | null>`to_jsonb(customers)->>'gps_location_source'`.as('gps_location_source'),
    ])
    .where('id', '=', params.customerId)
    .where('tenant_id', '=', params.tenantId)
    .executeTakeFirst();
  if (!customer) return { ...empty, status: 'customer_not_found' };

  const meta = parseMetadata(customer.metadata);
  const columnLat = customer.gps_lat != null ? Number(customer.gps_lat) : NaN;
  const columnLng = customer.gps_lng != null ? Number(customer.gps_lng) : NaN;
  const knownFromColumns = isValidCoordinatePair(columnLat, columnLng) ? { lat: columnLat, lng: columnLng } : null;
  // Manager-set metadata coordinates are a known location too;
  // learning must never overwrite them. Learned points are mirrored
  // into metadata as well, but the columns win when present.
  const knownFromMetadata =
    !knownFromColumns && meta.gps_location_source !== 'gps_learned'
      ? extractCoordinatesFromCustomerLocation({ metadata: meta })
      : null;
  const known = knownFromColumns ?? knownFromMetadata;

  if (known) {
    const distanceMeters = calculateHaversineDistanceMeters(known.lat, known.lng, lat, lng);
    return {
      status: 'already_confirmed',
      distanceMeters,
      isFarFromConfirmed: distanceMeters > VAN_LOCATION_FAR_METERS,
      confirmedLat: known.lat,
      confirmedLng: known.lng,
      observationCount: 0,
    };
  }

  await db
    .insertInto('van_customer_location_observations')
    .values({
      tenant_id: params.tenantId,
      account_id: params.accountId != null ? toNumericTenantScope(params.accountId) : null,
      customer_id: params.customerId,
      rep_id: params.repId ?? null,
      trip_id: params.tripId ?? null,
      visit_id: params.visitId ?? null,
      sale_id: params.saleId ?? null,
      source: params.source,
      lat,
      lng,
      accuracy_meters: params.accuracyMeters != null ? Number(params.accuracyMeters) : null,
      observed_at: sql`now()`,
    })
    .execute();

  const observations = await db
    .selectFrom('van_customer_location_observations')
    .select(['lat', 'lng', 'observed_at'])
    .where('tenant_id', '=', params.tenantId)
    .where('customer_id', '=', params.customerId)
    .orderBy('observed_at', 'desc')
    .limit(50)
    .execute();

  const timezone = await getTenantTimezone(db, params.tenantId);
  const confirmation = evaluateLocationConfirmation(
    observations.map((o: any) => ({ lat: Number(o.lat), lng: Number(o.lng), observedAt: o.observed_at })),
    timezone,
  );
  if (!confirmation) {
    return { ...empty, status: 'candidate', observationCount: observations.length };
  }

  const nextMeta = {
    ...meta,
    gps_lat: confirmation.lat,
    gps_lng: confirmation.lng,
    gps_location_source: 'gps_learned',
  };
  await db
    .updateTable('customers')
    .set({
      gps_lat: confirmation.lat,
      gps_lng: confirmation.lng,
      gps_location_source: 'gps_learned',
      gps_location_confirmed_at: sql`now()`,
      metadata: JSON.stringify(nextMeta),
      updated_at: sql`now()`,
    })
    .where('id', '=', params.customerId)
    .where('tenant_id', '=', params.tenantId)
    .execute();

  return {
    status: 'confirmed_now',
    distanceMeters: calculateHaversineDistanceMeters(confirmation.lat, confirmation.lng, lat, lng),
    isFarFromConfirmed: false,
    confirmedLat: confirmation.lat,
    confirmedLng: confirmation.lng,
    observationCount: confirmation.observationCount,
  };
}

export interface CustomerLocationState {
  customerId: number;
  customerName: string;
  confirmedLat: number | null;
  confirmedLng: number | null;
  source: string | null;
  confirmedAt: string | null;
  observationCount: number;
  observations: Array<{
    id: number;
    lat: number;
    lng: number;
    source: string;
    repId: number | null;
    repName: string | null;
    tripId: number | null;
    saleId: number | null;
    visitId: number | null;
    observedAt: string;
  }>;
}

/** Manager view: confirmed location (if any) + candidate points. */
export async function getCustomerLocationState(
  db: any,
  tenantId: string,
  customerId: number,
): Promise<CustomerLocationState | null> {
  const customer = await db
    .selectFrom('customers')
    .select([
      'id',
      'name',
      sql<number | null>`to_jsonb(customers)->>'gps_lat'`.as('gps_lat'),
      sql<number | null>`to_jsonb(customers)->>'gps_lng'`.as('gps_lng'),
      sql<string | null>`to_jsonb(customers)->>'gps_location_source'`.as('gps_location_source'),
      sql<string | null>`to_jsonb(customers)->>'gps_location_confirmed_at'`.as('gps_location_confirmed_at'),
    ])
    .where('id', '=', customerId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!customer) return null;

  const observations = await db
    .selectFrom('van_customer_location_observations as obs')
    .leftJoin('delivery_representatives as dr', (join: any) =>
      join.onRef('dr.id', '=', 'obs.rep_id').onRef('dr.tenant_id', '=', 'obs.tenant_id'),
    )
    .leftJoin('van_field_visits as vfv', (join: any) =>
      join.onRef('vfv.id', '=', 'obs.visit_id').onRef('vfv.tenant_id', '=', 'obs.tenant_id'),
    )
    .select([
      'obs.id',
      'obs.lat',
      'obs.lng',
      'obs.source',
      'obs.rep_id',
      'dr.name as rep_name',
      sql<number | null>`coalesce(obs.trip_id, vfv.trip_id)`.as('trip_id'),
      'obs.sale_id',
      'obs.visit_id',
      'obs.observed_at',
    ])
    .where('obs.tenant_id', '=', tenantId)
    .where('obs.customer_id', '=', customerId)
    .orderBy('obs.observed_at', 'desc')
    .limit(200)
    .execute();

  return {
    customerId,
    customerName: String(customer.name || ''),
    confirmedLat: customer.gps_lat != null ? Number(customer.gps_lat) : null,
    confirmedLng: customer.gps_lng != null ? Number(customer.gps_lng) : null,
    source: customer.gps_location_source ?? null,
    confirmedAt: customer.gps_location_confirmed_at ?? null,
    observationCount: observations.length,
    observations: observations.map((o: any) => ({
      id: Number(o.id),
      lat: Number(o.lat),
      lng: Number(o.lng),
      source: String(o.source),
      repId: o.rep_id != null ? Number(o.rep_id) : null,
      repName: o.rep_name ? String(o.rep_name) : null,
      tripId: o.trip_id != null ? Number(o.trip_id) : null,
      saleId: o.sale_id != null ? Number(o.sale_id) : null,
      visitId: o.visit_id != null ? Number(o.visit_id) : null,
      observedAt: o.observed_at instanceof Date ? o.observed_at.toISOString() : String(o.observed_at),
    })),
  };
}

/**
 * Manager reset of a LEARNED location: clears the confirmed
 * columns, the metadata mirror and every candidate observation so
 * learning starts again. A manager-set metadata location (no
 * learned source) is left untouched.
 */
export async function resetCustomerLearnedLocation(
  db: any,
  tenantId: string,
  customerId: number,
): Promise<{ ok: boolean; reset: boolean }> {
  const customer = await db
    .selectFrom('customers')
    .select([
      'id',
      'metadata',
      sql<string | null>`to_jsonb(customers)->>'gps_location_source'`.as('gps_location_source'),
    ])
    .where('id', '=', customerId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!customer) return { ok: false, reset: false };

  const meta = parseMetadata(customer.metadata);
  const wasLearned = customer.gps_location_source === 'gps_learned' || meta.gps_location_source === 'gps_learned';
  if (wasLearned) {
    delete meta.gps_lat;
    delete meta.gps_lng;
    delete meta.gps_location_source;
    await db
      .updateTable('customers')
      .set({
        gps_lat: null,
        gps_lng: null,
        gps_location_source: null,
        gps_location_confirmed_at: null,
        metadata: JSON.stringify(meta),
        updated_at: sql`now()`,
      })
      .where('id', '=', customerId)
      .where('tenant_id', '=', tenantId)
      .execute();
  }
  await db
    .deleteFrom('van_customer_location_observations')
    .where('tenant_id', '=', tenantId)
    .where('customer_id', '=', customerId)
    .execute();
  return { ok: true, reset: wasLearned };
}

export type FakeCustomerSignal = 'duplicate_phone' | 'first_credit_sale_no_gps' | 'sales_without_consistent_location';

export interface FakeCustomerSignalResult {
  signal: FakeCustomerSignal;
  detailsAr: string;
  metadata: Record<string, any>;
}

function normalizePhoneDigits(phone: unknown): string {
  return String(phone ?? '').replace(/\D/g, '');
}

/**
 * Fake-customer signals for the manager/fraud radar. Signals only —
 * never a block, never a PIN. Tenant-scoped throughout.
 *
 * - duplicate_phone: another customer in the same tenant carries
 *   the same phone digits.
 * - first_credit_sale_no_gps: the customer's first-ever van sale is
 *   on credit and carries no GPS point (caller passes the facts of
 *   the sale that just posted; saleCount includes it).
 * - sales_without_consistent_location: at the 3rd van sale, still no
 *   confirmed location and no consistent candidate cluster.
 */
export async function evaluateFakeCustomerSignals(
  db: any,
  params: {
    tenantId: string;
    customerId: number;
    /** Facts about the sale that just posted, when called from a sale. */
    justSoldOnCredit?: boolean;
    justSoldWithGps?: boolean;
  },
): Promise<FakeCustomerSignalResult[]> {
  const signals: FakeCustomerSignalResult[] = [];
  const customer = await db
    .selectFrom('customers')
    .select([
      'id',
      'name',
      'phone',
      sql<number | null>`to_jsonb(customers)->>'gps_lat'`.as('gps_lat'),
      sql<number | null>`to_jsonb(customers)->>'gps_lng'`.as('gps_lng'),
    ])
    .where('id', '=', params.customerId)
    .where('tenant_id', '=', params.tenantId)
    .executeTakeFirst();
  if (!customer) return signals;

  const saleCountRow = await db
    .selectFrom('sales')
    .select(sql<number>`count(*)`.as('count'))
    .where('tenant_id', '=', params.tenantId)
    .where('customer_id', '=', params.customerId)
    .where('sale_origin', '=', 'van_sale')
    .executeTakeFirst();
  const saleCount = Number(saleCountRow?.count ?? 0);

  // Duplicate phone is raised once, at the customer's first van
  // sale — repeating it on every invoice would flood the radar.
  const phoneDigits = normalizePhoneDigits(customer.phone);
  if (phoneDigits.length >= 7 && saleCount <= 1) {
    const duplicates = await db
      .selectFrom('customers')
      .select(['id', 'name', 'phone'])
      .where('tenant_id', '=', params.tenantId)
      .where('id', '!=', params.customerId)
      .where(sql<boolean>`regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = ${phoneDigits}`)
      .limit(10)
      .execute();
    if (duplicates.length > 0) {
      signals.push({
        signal: 'duplicate_phone',
        detailsAr: `رقم تليفون العميل "${customer.name}" مكرر مع ${duplicates.length} عميل آخر في نفس الحساب (${duplicates
          .map((d: any) => `"${d.name}"`)
          .join('، ')}).`,
        metadata: { duplicateCustomerIds: duplicates.map((d: any) => Number(d.id)) },
      });
    }
  }

  if (params.justSoldOnCredit && !params.justSoldWithGps && saleCount <= 1) {
    signals.push({
      signal: 'first_credit_sale_no_gps',
      detailsAr: `أول فاتورة بيع للعميل "${customer.name}" كانت آجل وبدون نقطة GPS — لا يوجد دليل موقع على وجود المحل.`,
      metadata: { saleCount },
    });
  }

  const hasConfirmed =
    customer.gps_lat != null &&
    customer.gps_lng != null &&
    isValidCoordinatePair(Number(customer.gps_lat), Number(customer.gps_lng));
  // Raised at the third sale, once — not on every later invoice.
  if (saleCount === 3 && !hasConfirmed) {
    const observations = await db
      .selectFrom('van_customer_location_observations')
      .select(['lat', 'lng', 'observed_at'])
      .where('tenant_id', '=', params.tenantId)
      .where('customer_id', '=', params.customerId)
      .orderBy('observed_at', 'desc')
      .limit(50)
      .execute();
    const timezone = await getTenantTimezone(db, params.tenantId);
    const consistent = evaluateLocationConfirmation(
      observations.map((o: any) => ({ lat: Number(o.lat), lng: Number(o.lng), observedAt: o.observed_at })),
      timezone,
    );
    if (!consistent) {
      signals.push({
        signal: 'sales_without_consistent_location',
        detailsAr: `العميل "${customer.name}" له ${saleCount} فواتير بيع ميداني ولسه مالوش موقع محل ثابت متأكد من GPS (${observations.length} نقطة مرشحة غير متسقة).`,
        metadata: { saleCount, observationCount: observations.length },
      });
    }
  }

  return signals;
}

export interface ConfirmedCustomerLocation {
  customerId: number;
  customerName: string;
  lat: number;
  lng: number;
}

/**
 * Pure cluster rule (anti-coffee-shop, owner Neon package
 * 2026-12-24): the confirmed locations sitting within
 * VAN_LOCATION_CLUSTER_RADIUS_METERS (50m) of the newly confirmed
 * point, the new customer included. Returns the clustered
 * customers only when at least VAN_LOCATION_CLUSTER_MIN_CUSTOMERS
 * (3) DIFFERENT customers share that spot, else an empty list.
 */
export function findConfirmedLocationCluster(
  center: { customerId: number; lat: number; lng: number },
  confirmed: ConfirmedCustomerLocation[],
): ConfirmedCustomerLocation[] {
  const byId = new Map<number, ConfirmedCustomerLocation>();
  for (const row of confirmed) {
    if (!isValidCoordinatePair(Number(row.lat), Number(row.lng))) continue;
    if (
      calculateHaversineDistanceMeters(center.lat, center.lng, Number(row.lat), Number(row.lng)) <=
      VAN_LOCATION_CLUSTER_RADIUS_METERS
    ) {
      byId.set(Number(row.customerId), row);
    }
  }
  const clustered = [...byId.values()];
  return clustered.length >= VAN_LOCATION_CLUSTER_MIN_CUSTOMERS ? clustered : [];
}

/**
 * Tenant-scoped read of confirmed (learned-column) customer
 * locations around a point, judged by the pure cluster rule. The
 * bounding box (~±0.001° ≈ 111m) only pre-filters; the haversine
 * 50m check in findConfirmedLocationCluster decides.
 */
export async function evaluateConfirmedLocationCluster(
  db: any,
  params: { tenantId: string; customerId: number; lat: number; lng: number },
): Promise<ConfirmedCustomerLocation[]> {
  const rows = await db
    .selectFrom('customers')
    .select([
      'id',
      'name',
      sql<number | null>`to_jsonb(customers)->>'gps_lat'`.as('gps_lat'),
      sql<number | null>`to_jsonb(customers)->>'gps_lng'`.as('gps_lng'),
    ])
    .where('tenant_id', '=', params.tenantId)
    .where(
      sql<boolean>`(to_jsonb(customers)->>'gps_lat')::double precision BETWEEN ${params.lat - 0.001} AND ${params.lat + 0.001}`,
    )
    .where(
      sql<boolean>`(to_jsonb(customers)->>'gps_lng')::double precision BETWEEN ${params.lng - 0.001} AND ${params.lng + 0.001}`,
    )
    .limit(100)
    .execute();
  return findConfirmedLocationCluster(
    { customerId: params.customerId, lat: params.lat, lng: params.lng },
    rows
      .filter((r: any) => r.gps_lat != null && r.gps_lng != null)
      .map((r: any) => ({
        customerId: Number(r.id),
        customerName: String(r.name ?? ''),
        lat: Number(r.gps_lat),
        lng: Number(r.gps_lng),
      })),
  );
}

/**
 * Anti-coffee-shop radar alert, raised once per confirmation
 * event: when a customer's location has just confirmed and 3+
 * different customers of the tenant hold confirmed locations
 * within the same 50m, record VAN_SUSPICION_LOCATION_CLUSTER
 * naming every clustered customer. Warn only — this never blocks
 * a visit or a sale and never asks for a PIN. Best-effort: a
 * failure here never fails the caller.
 */
export async function recordLocationClusterAlertIfConfirmed(
  db: any,
  fraudRadar: { recordSuspicionEvent(params: any): Promise<void> } | null | undefined,
  params: {
    tenantId: string;
    accountId?: number | string | null;
    customerId: number;
    customerName?: string;
    repId?: number | null;
    tripId?: number | null;
    result: RecordObservationResult;
  },
): Promise<ConfirmedCustomerLocation[]> {
  try {
    if (!fraudRadar) return [];
    if (params.result.status !== 'confirmed_now') return [];
    if (params.result.confirmedLat == null || params.result.confirmedLng == null) return [];
    const clustered = await evaluateConfirmedLocationCluster(db, {
      tenantId: params.tenantId,
      customerId: params.customerId,
      lat: params.result.confirmedLat,
      lng: params.result.confirmedLng,
    });
    if (clustered.length === 0) return [];
    await fraudRadar.recordSuspicionEvent({
      tenantId: params.tenantId,
      accountId: params.accountId,
      repId: params.repId ?? undefined,
      tripId: params.tripId,
      customerId: params.customerId,
      customerName: params.customerName,
      eventCode: 'VAN_SUSPICION_LOCATION_CLUSTER',
      severity: 'medium',
      wasBlocked: false,
      titleAr: 'تجمع مواقع عملاء متأكدة في نفس النقطة لمراجعة الإدارة',
      detailsAr: `تأكد موقع العميل "${params.customerName || clustered.find((c) => c.customerId === params.customerId)?.customerName || params.customerId}" بالـ GPS، وبقى فيه ${clustered.length} عملاء مختلفين مواقعهم المتأكدة جوه ${VAN_LOCATION_CLUSTER_RADIUS_METERS} متر من نفس النقطة (${clustered
        .map((c) => `"${c.customerName}"`)
        .join(
          '، ',
        )}). ده ممكن يكون محلات حقيقية متجاورة أو عملاء وهميين من نفس مكان القعدة — التنبيه للمراجعة بس، ومفيش حاجة اتمنعت.`,
      metadata: {
        clusterRadiusMeters: VAN_LOCATION_CLUSTER_RADIUS_METERS,
        clusteredCustomerIds: clustered.map((c) => c.customerId),
        clusteredCustomerNames: clustered.map((c) => c.customerName),
        confirmedLat: params.result.confirmedLat,
        confirmedLng: params.result.confirmedLng,
      },
    });
    return clustered;
  } catch {
    // Cluster alerting is best-effort after confirmation.
    return [];
  }
}

/**
 * Post-sale location learning (owner decision 2026-12-23): after a
 * field sale has posted, record the sale point as a candidate
 * observation for a customer with no confirmed location
 * (confirming after consistent repeats), warn+log a far point
 * against a confirmed location, and surface fake-customer
 * signals. Signal only: this never blocks the sale, never asks
 * for a PIN, and a failure here never fails a posted invoice. An
 * offline queued sale contributes the GPS payload it already
 * carries, stamped server-side on receipt.
 */
export async function recordSaleLocationLearning(
  db: any,
  fraudRadar: { recordSuspicionEvent(params: any): Promise<void> },
  params: {
    tenantId: string;
    accountId: number | string;
    customerId: number;
    customerName: string;
    repId: number;
    tripId?: number | null;
    saleId: number;
    docNo: string;
    creditOwed: number;
    lat?: number | null;
    lng?: number | null;
  },
): Promise<void> {
  try {
    const locationResult = await recordCustomerLocationObservation(db, {
      tenantId: params.tenantId,
      accountId: params.accountId,
      customerId: params.customerId,
      repId: params.repId,
      tripId: params.tripId,
      saleId: params.saleId,
      source: 'sale',
      lat: params.lat != null ? Number(params.lat) : null,
      lng: params.lng != null ? Number(params.lng) : null,
    });
    await recordLocationClusterAlertIfConfirmed(db, fraudRadar, {
      tenantId: params.tenantId,
      accountId: params.accountId,
      customerId: params.customerId,
      customerName: params.customerName,
      repId: params.repId,
      tripId: params.tripId,
      result: locationResult,
    });
    // A far CREDIT sale already raised this alert inside the sale
    // transaction (existing geofence warn-and-log); raising it
    // again here would double-count one sale in the radar.
    if (locationResult.isFarFromConfirmed && params.creditOwed <= 0) {
      await fraudRadar.recordSuspicionEvent({
        tenantId: params.tenantId,
        accountId: params.accountId,
        repId: params.repId,
        tripId: params.tripId,
        customerId: params.customerId,
        customerName: params.customerName,
        eventCode: 'VAN_SUSPICION_GEOFENCE_VIOLATION',
        wasBlocked: false,
        severity: 'medium',
        titleAr: 'بيع بعيد عن موقع محل العميل المتأكد بالـ GPS (تحذير مسجل، البيع تم)',
        detailsAr: `أصدر المندوب الفاتورة ${params.docNo} للعميل "${params.customerName}" وهو يبعد مسافة (${locationResult.distanceMeters} متر) عن موقع المحل المتأكد (المسموح 200م). البيع تم والمسافة مسجلة لمراجعة الإدارة.`,
        attemptedAmount: params.creditOwed > 0 ? params.creditOwed : undefined,
        metadata: {
          distanceMeters: locationResult.distanceMeters,
          maxAllowedMeters: 200,
          confirmedLat: locationResult.confirmedLat,
          confirmedLng: locationResult.confirmedLng,
          saleId: params.saleId,
          docNo: params.docNo,
        },
      });
    }
    const signals = await evaluateFakeCustomerSignals(db, {
      tenantId: params.tenantId,
      customerId: params.customerId,
      justSoldOnCredit: params.creditOwed > 0,
      justSoldWithGps: params.lat != null && params.lng != null,
    });
    for (const signal of signals) {
      await fraudRadar.recordSuspicionEvent({
        tenantId: params.tenantId,
        accountId: params.accountId,
        repId: params.repId,
        tripId: params.tripId,
        customerId: params.customerId,
        customerName: params.customerName,
        eventCode: 'VAN_SUSPICION_FAKE_CUSTOMER',
        wasBlocked: false,
        severity: 'medium',
        titleAr: 'إشارة عميل محتمل الوهمية لمراجعة الإدارة',
        detailsAr: signal.detailsAr,
        metadata: { signal: signal.signal, saleId: params.saleId, docNo: params.docNo, ...signal.metadata },
      });
    }
  } catch {
    // Location learning is best-effort after posting.
  }
}
