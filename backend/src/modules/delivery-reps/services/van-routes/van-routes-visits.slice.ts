import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { tenantBaseCurrency, currencyMoneyDigits } from '../../../accounting/accounting-door';
import { normalizeCustomerCode, getCustomerRepBalancesMap } from '../van-common.util';
import { getTenantTimezone, todayTenantDate } from '../../../../common/utils/tenant-timezone.util';
import {
  extractCoordinatesFromCustomerLocation,
  evaluateGeofenceCompliance,
  extractAssignedRepIds,
  hasGpsCoordinates,
  loadRepPermissions,
  repVisibleAvailableCredit,
  resolveIsolatedRepCustomerBalance,
} from '../../rep-target.engine';
import {
  getCurrentBusinessDay,
  extractCustomerVisitDays,
  isCustomerScheduledForDay,
} from '../../van-routes-schedule.util';
import { VanFraudRadarService } from '../van-fraud-radar.service';
import type { ListFieldVisitsFilters } from '../../van-sales/van-sales-types';
import {
  recordCustomerLocationObservation,
  recordLocationClusterAlertIfConfirmed,
} from '../van-customer-location.helper';
import { isCreditUnlimited } from '../../../../common/utils/customer-credit-limit';
import { isVanFeatureEnabled } from '../van-feature-lock.helper';

export class VanRoutesVisitsSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly fraudRadar?: VanFraudRadarService,
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * INV-REP-SCOPED-CUSTOMER-READS (H7/D1+D14): the customer ids this rep
   * has served — a field visit on one of his trips, a pre-sale order
   * assigned to him, or a delivered sale carrying his delivery_rep_id.
   * Same served definition as VanSalesService.assertRepServedCustomer
   * (that service owns the read gate; this service cannot import it
   * without a cycle, so the three evidence queries are mirrored here
   * verbatim and must stay in step with it).
   */
  async listRepServedCustomerIds(tenantId: string, repId: number): Promise<Set<number>> {
    const ids = new Set<number>();
    const collect = (rows: any[]): void => {
      for (const row of rows || []) {
        const id = Number(row.customer_id ?? row.customerId);
        if (Number.isInteger(id) && id > 0) ids.add(id);
      }
    };
    const [visits, orders, sales] = await Promise.all([
      this.anyDb
        .selectFrom('van_field_visits')
        .select('customer_id')
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .execute(),
      this.anyDb
        .selectFrom('sales_orders')
        .select('customer_id')
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .execute(),
      this.anyDb
        .selectFrom('sales')
        .select('customer_id')
        .where('tenant_id', '=', tenantId)
        .where('delivery_rep_id', '=', repId)
        .execute(),
    ]);
    collect(visits);
    collect(orders);
    collect(sales);
    return ids;
  }

  /**
   * INV-REP-SCOPED-CUSTOMER-READS (H7/D5): a rep may record a visit /
   * check-in only for a customer assigned to him, or on a trip he owns.
   * Served history alone does NOT authorize a new visit — a visit row
   * is itself the evidence that opens the customer reads, so letting
   * one visit bootstrap the next would rebuild the self-built scope
   * gate this fix closes. A missing trip fails closed (404); a trip
   * belonging to another rep fails with a specific 403 naming the trip.
   */
  private async assertRepVisitScope(
    tenantId: string,
    repId: number,
    customerId: number,
    tripId?: number | null,
  ): Promise<void> {
    const customer = await this.anyDb
      .selectFrom('customers')
      .select(['id', 'metadata'])
      .where('id', '=', customerId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!customer) {
      throw new AppError('العميل غير مسجل في النظام', 'CUSTOMER_NOT_FOUND', 404);
    }
    if (tripId != null) {
      const trip = await this.anyDb
        .selectFrom('van_sales_trips')
        .select(['id', 'rep_id'])
        .where('id', '=', tripId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!trip) {
        throw new AppError('الرحلة غير موجودة', 'TRIP_NOT_FOUND', 404);
      }
      if (Number(trip.rep_id) !== Number(repId)) {
        throw new AppError('هذه الرحلة تخص مندوباً آخر، لا يمكنك تسجيل زيارة عليها', 'REP_TRIP_NOT_OWNED', 403);
      }
      return;
    }
    if (extractAssignedRepIds(customer.metadata).includes(Number(repId))) return;
    throw new AppError(
      'العميل غير مسند إليك ولا توجد رحلة مملوكة لك تبرر تسجيل الزيارة',
      'REP_CUSTOMER_NOT_ASSIGNED',
      403,
    );
  }

  async getDriverTodayItinerary(tenantId: string, repId: number, tripId?: number) {
    void tripId;
    const customers = await this.anyDb
      .selectFrom('customers')
      .select([
        'id',
        'name',
        'phone',
        'address',
        sql<number>`cast(coalesce(balance, 0) as numeric)`.as('balance'),
        sql<number>`cast(coalesce(credit_limit, 0) as numeric)`.as('creditLimit'),
        sql<string | null>`to_jsonb(customers)->>'credit_unlimited'`.as('creditUnlimitedRaw'),
        'metadata',
      ])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .orderBy('id', 'asc')
      .execute();

    const customerIds: number[] = [];
    const customerTotalBalances: Record<number, number> = {};
    for (const c of customers) {
      const cid = Number(c.id);
      customerIds.push(cid);
      customerTotalBalances[cid] = Number(c.balance || 0);
    }
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const repBalancesMap = await getCustomerRepBalancesMap(this.anyDb, tenantId, {
      customerIds,
      customerTotalBalances,
      moneyDigits,
    });

    // 1. Calculate today's Arabic & English day names in the TENANT
    // timezone (P7, single-server-clock rule) — never the Cairo
    // default: a Kuwait tenant's route day is Kuwait's day.
    // The tenant zone is resolved ONCE and reused for the day name AND
    // the today-visits filter below (single-server-clock rule): the DB
    // day (CURRENT_DATE) is the database host's day, not the tenant's,
    // so visits in the first hours of the tenant day were missing from
    // "today" (and visits from the tenant's yesterday were included).
    const tenantTimezone = await getTenantTimezone(this.anyDb, tenantId);
    const { dayKey: todayDayKey, dayArabicName: currentDayName } = getCurrentBusinessDay(tenantTimezone);
    const todayDateKey = todayTenantDate(tenantTimezone);
    const currentEnglishDayName = todayDayKey;

    // 2. Filter customers based on rep assignment (supporting multi-rep shared customers & ledger ownership)
    const parseCustMeta = (raw: any): any => {
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw);
        } catch {
          return {};
        }
      }
      return raw && typeof raw === 'object' ? raw : {};
    };

    const numRepId = Number(repId);
    // INV-REP-SCOPED-CUSTOMER-READS (H7/D14): the open-region fallback is
    // CLOSED, not documented as open. A rep sees only assigned customers,
    // customers he served (same served definition as
    // assertRepServedCustomer), and customers with ledger activity under
    // his own rep id (a field collection writes a customer_ledger row but
    // no visit row, so without this leg a collected-from customer would
    // vanish from the itinerary). The ledger leg is rep-scoped
    // (byRepId[this rep]) — it is not a leak. A rep with no assignments
    // sees only the customers he served or transacted with, never the
    // unassigned pool. The old fallback handed every rep the full
    // unassigned book with balances, credit limits and GPS links
    // whenever he had no explicit assignment.
    const servedCustomerIds = await this.listRepServedCustomerIds(tenantId, numRepId);
    const repCustomers = customers.filter((c: any) => {
      const cid = Number(c.id);
      const assignedIds = extractAssignedRepIds(c.metadata);
      const hasRepLedgerActivity = Boolean(repBalancesMap.get(cid)?.byRepId[numRepId]);
      return assignedIds.includes(numRepId) || servedCustomerIds.has(cid) || hasRepLedgerActivity;
    });

    const todayVisits = await this.anyDb
      .selectFrom('van_field_visits as vfv')
      .leftJoin('sales as s', (join: any) => join.onRef('s.id', '=', 'vfv.sale_id').on('s.tenant_id', '=', tenantId))
      .select([
        'vfv.id',
        'vfv.customer_id as customerId',
        'vfv.visit_type as visitType',
        'vfv.sale_id as saleId',
        sql<string>`coalesce(s.doc_no, '')`.as('saleDocNo'),
        sql<number>`cast(coalesce(s.total, 0) as numeric)`.as('saleTotal'),
        'vfv.negative_reason as negativeReason',
        'vfv.postponed_to_date as postponedToDate',
        'vfv.visited_at as visitedAt',
        'vfv.notes',
      ])
      .where('vfv.tenant_id', '=', tenantId)
      .where('vfv.rep_id', '=', repId)
      .where(sql`DATE(vfv.visited_at AT TIME ZONE ${tenantTimezone})`, '=', todayDateKey)
      .execute();

    const visitMap = new Map<number, any>();
    for (const v of todayVisits) {
      visitMap.set(Number(v.customerId), v);
    }

    const recentNegativeCounts = await this.anyDb
      .selectFrom('van_field_visits')
      .select([
        'customer_id as customerId',
        sql<number>`count(*) filter (where visit_type = 'negative')`.as('negativeCount'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .groupBy('customer_id')
      .execute();

    // Route-card badge: customer has a pre-sale order loaded on this
    // rep's van ready for door delivery. Locked feature = no query,
    // no badge (week-1 default stays off).
    const loadedPreSaleMap = new Map<number, { count: number; totalAmount: number; orderNumbers: string[] }>();
    if (await isVanFeatureEnabled(this.anyDb, tenantId, 'preSales')) {
      const loadedRows = await this.anyDb
        .selectFrom('sales_orders')
        .select(['customer_id as customerId', 'order_number as orderNumber', 'total_amount as totalAmount'])
        .where('tenant_id', '=', tenantId)
        .where('order_source', '=', 'pre_sales_rep')
        .where('status', '=', 'loaded')
        .where((eb: any) => eb.or([eb('assigned_rep_id', '=', numRepId), eb('rep_id', '=', numRepId)]))
        .execute()
        .catch(() => []);
      for (const row of loadedRows) {
        const key = Number(row.customerId);
        if (!key) continue;
        const entry = loadedPreSaleMap.get(key) || { count: 0, totalAmount: 0, orderNumbers: [] };
        entry.count += 1;
        entry.totalAmount += Number(row.totalAmount || 0);
        if (row.orderNumber) entry.orderNumbers.push(String(row.orderNumber));
        loadedPreSaleMap.set(key, entry);
      }
    }

    // Customer-tagged load badge: a dispatched requisition this rep
    // requested FOR a customer is on the van; the card opens it as a
    // pre-order draft (edit add/remove, then normal invoice/print).
    const loadedCustomerLoadMap = new Map<number, { count: number; docNos: string[]; itemsCount: number }>();
    // Bound to the rep's CURRENT open trip: a dispatched tag from a
    // settled trip is no longer on the van and must not badge. A
    // legacy row with no trip link counts only while recent (7d).
    const openTrip = await this.anyDb
      .selectFrom('van_sales_trips')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', numRepId)
      .where('status', '=', 'open')
      .orderBy('id', 'desc')
      .executeTakeFirst()
      .catch(() => null);
    const recentCutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const taggedRows = await this.anyDb
      .selectFrom('van_load_requisitions')
      .select([
        'customer_id as customerId',
        'doc_no as docNo',
        'approved_items as approvedItems',
        'requested_items as requestedItems',
        'trip_id as tripId',
        'created_at as createdAt',
      ])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', numRepId)
      .where('status', '=', 'dispatched')
      .where('customer_id', 'is not', null)
      .orderBy('id', 'desc')
      .limit(50)
      .execute()
      .catch(() => []);
    // Badge clears once the customer was actually sold to on the
    // current trip — the tagged load has been delivered.
    const soldOnTrip = new Set<number>();
    if (openTrip) {
      const soldRows = await this.anyDb
        .selectFrom('sales')
        .select(['customer_id as customerId'])
        .where('tenant_id', '=', tenantId)
        .where('van_trip_id', '=', Number(openTrip.id))
        .where('customer_id', 'is not', null)
        .execute()
        .catch(() => []);
      for (const s of soldRows) soldOnTrip.add(Number(s.customerId));
    }
    for (const row of taggedRows) {
      const key = Number(row.customerId);
      if (!key || soldOnTrip.has(key)) continue;
      const rowTripId = row.tripId != null ? Number(row.tripId) : null;
      if (rowTripId != null) {
        if (!openTrip || rowTripId !== Number(openTrip.id)) continue;
      } else if (!row.createdAt || new Date(row.createdAt) < recentCutoff) {
        continue;
      }
      const raw = row.approvedItems || row.requestedItems;
      let items: any[] = [];
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        items = Array.isArray(parsed) ? parsed : [];
      } catch {
        items = [];
      }
      const entry = loadedCustomerLoadMap.get(key) || { count: 0, docNos: [], itemsCount: 0 };
      entry.count += 1;
      if (row.docNo) entry.docNos.push(String(row.docNo));
      entry.itemsCount += Array.isArray(items) ? items.length : 0;
      loadedCustomerLoadMap.set(key, entry);
    }

    const negativeMap = new Map<number, number>();
    for (const r of recentNegativeCounts) {
      negativeMap.set(Number(r.customerId), Number(r.negativeCount || 0));
    }

    return repCustomers
      .map((c: any) => {
        const cId = Number(c.id);
        const meta = parseCustMeta(c.metadata);
        const assignedRepIds = extractAssignedRepIds(meta);
        const isolated = resolveIsolatedRepCustomerBalance({
          repId: numRepId,
          breakdown: repBalancesMap.get(cId),
          assignedRepIds,
          fallbackTotalBalance: Number(c.balance || 0),
          moneyDigits,
        });
        const todayVisit = visitMap.get(cId);
        const totalNegatives = negativeMap.get(cId) || 0;

        let status: 'pending' | 'positive' | 'negative' = 'pending';
        if (todayVisit) {
          status = todayVisit.visitType;
        }

        const { visitDays, visitDay } = extractCustomerVisitDays(meta);

        // Support rep-specific daily schedules (e.g. Rep A visits on Sunday, Rep B visits on Thursday)
        let effectiveVisitDays = visitDays;
        let effectiveVisitDay = visitDay;
        if (Array.isArray(meta.rep_schedules) && meta.rep_schedules.length > 0) {
          const specificSchedule = meta.rep_schedules.find((s: any) => Number(s?.repId ?? s?.rep_id) === numRepId);
          // A present schedule wins over the unified union even when
          // its days are empty: empty means "every day" on the
          // customer screen, not "fall back to everyone's days".
          if (specificSchedule && Array.isArray(specificSchedule.days)) {
            const extractedSpecific = extractCustomerVisitDays({ visit_days: specificSchedule.days });
            effectiveVisitDays = extractedSpecific.visitDays;
            effectiveVisitDay = extractedSpecific.visitDay;
          }
        }

        const isScheduledToday = isCustomerScheduledForDay(effectiveVisitDays, todayDayKey);
        const assignedRepId = assignedRepIds.includes(numRepId)
          ? numRepId
          : meta.assigned_rep_id
            ? Number(meta.assigned_rep_id)
            : null;

        const coords = extractCoordinatesFromCustomerLocation({
          locationUrl: meta.location_url,
          metadata: meta,
        });

        return {
          customerId: cId,
          customerName: c.name,
          customerPhone: c.phone || '',
          ownerName: meta.owner_name || '',
          customerPhone2: meta.phone2 || '',
          customerAddress: c.address || '',
          customerCode: normalizeCustomerCode(meta.customer_code || meta.code, cId),
          route: meta.route || 'الخط العام',
          district: meta.district || meta.area || meta.neighborhood || '',
          routeSequence: Number(meta.route_sequence || 0),
          visitDay: effectiveVisitDay || meta.visit_day || '',
          visitDays: effectiveVisitDays,
          repSchedules: meta.rep_schedules || [],
          isScheduledToday,
          currentDayName,
          assignedRepId,
          assignedRepIds,
          assignedRepName: meta.assigned_rep_name || '',
          locationUrl: meta.location_url || (coords ? `https://maps.google.com/?q=${coords.lat},${coords.lng}` : ''),
          gpsLat: coords?.lat ?? null,
          gpsLng: coords?.lng ?? null,
          balance: isolated.repBalance,
          availableCredit: repVisibleAvailableCredit({
            creditLimit: Number(c.creditLimit || 0),
            creditUnlimited: isCreditUnlimited(c.creditUnlimitedRaw, Number(c.creditLimit || 0)),
            totalCustomerBalance: isolated.totalCustomerBalance,
            moneyDigits,
          }),
          creditLimit: Number(c.creditLimit || 0),
          creditUnlimited: isCreditUnlimited(c.creditUnlimitedRaw, Number(c.creditLimit || 0)),
          visitStatus: status,
          todayVisit: todayVisit || null,
          repeatedNegativesCount: totalNegatives,
          hasRepeatedNegativeAlert: totalNegatives >= 3,
          loadedPreSale: loadedPreSaleMap.get(cId) || null,
          loadedCustomerLoad: loadedCustomerLoadMap.get(cId) || null,
        };
      })
      .sort((a: any, b: any) => {
        const seqA = a.routeSequence > 0 ? a.routeSequence : 999999;
        const seqB = b.routeSequence > 0 ? b.routeSequence : 999999;
        return seqA - seqB;
      });
  }

  async recordFieldVisit(
    arg1: string | number,
    arg2: string,
    arg3: string | number,
    payload: {
      tripId: number;
      customerId: number;
      visitType: 'positive' | 'negative';
      saleId?: number | null;
      negativeReason?: 'no_cash' | 'shop_closed' | 'sufficient_stock' | 'item_unavailable' | 'postponed' | 'other';
      postponedToDate?: string | null;
      gpsLat?: number | null;
      gpsLng?: number | null;
      notes?: string;
    },
  ) {
    let tenantId: string;
    let accountId: string;
    let repId: number;
    if (typeof arg1 === 'number') {
      repId = arg1;
      tenantId = arg2;
      accountId = String(arg3);
    } else {
      tenantId = arg1;
      accountId = arg2;
      repId = Number(arg3);
    }

    if (!payload.customerId || !payload.tripId) {
      throw new AppError('يرجى تحديد الرحلة والعميل', 'INVALID_PARAMS', 400);
    }
    if (payload.visitType === 'negative' && !payload.negativeReason) {
      throw new AppError('يرجى تحديد سبب الزيارة السلبية', 'MISSING_NEGATIVE_REASON', 400);
    }

    // H9 (D4): when the acting rep's require_gps_on_visit flag is on,
    // a field visit without usable GPS coordinates is refused — a
    // visit with no location is exactly the unverifiable visit the
    // flag exists to prevent. The gate runs before the scope checks,
    // so a GPS-less attempt is refused without learning anything
    // about the trip or customer. Reps whose stored flags do not set
    // the flag (legacy rows) keep the pre-flag behaviour; see
    // parseRepPermissions.
    if (!hasGpsCoordinates(payload.gpsLat, payload.gpsLng)) {
      const repFlags = await loadRepPermissions(this.anyDb, tenantId, repId);
      if (repFlags.require_gps_on_visit) {
        throw new AppError(
          'إحداثيات GPS مطلوبة لتسجيل الزيارة الميدانية (require_gps_on_visit مفعّل لهذا المندوب) ولم يتم إرسالها',
          'REP_VISIT_GPS_REQUIRED',
          403,
        );
      }
    }

    // INV-REP-SCOPED-CUSTOMER-READS (H7/D5): no visit on another rep's
    // trip and no visit to a customer the rep is not assigned to
    // without an owned trip — otherwise any rep could manufacture the
    // very visit row that opens another rep's customer reads.
    await this.assertRepVisitScope(tenantId, repId, payload.customerId, payload.tripId);

    // A linked sale, when given, must be the rep's own sale to this
    // customer: another rep's sale must not be attachable to my visit.
    // No live caller passes saleId today (the only driver caller sends
    // negative visits without one), so this narrows nothing in use.
    if (payload.saleId != null) {
      const sale = await this.anyDb
        .selectFrom('sales')
        .select(['id', 'customer_id', 'delivery_rep_id'])
        .where('id', '=', payload.saleId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!sale) {
        throw new AppError('الفاتورة غير موجودة', 'SALE_NOT_FOUND', 404);
      }
      if (Number(sale.customer_id) !== Number(payload.customerId)) {
        throw new AppError('الفاتورة لا تخص هذا العميل', 'VISIT_SALE_CUSTOMER_MISMATCH', 400);
      }
      if (sale.delivery_rep_id != null && Number(sale.delivery_rep_id) !== Number(repId)) {
        throw new AppError('الفاتورة تخص مندوباً آخر، لا يمكنك ربطها بزيارتك', 'REP_SALE_NOT_OWNED', 403);
      }
    }

    const inserted = await this.anyDb
      .insertInto('van_field_visits')
      .values({
        tenant_id: tenantId,
        account_id: accountId,
        trip_id: payload.tripId,
        rep_id: repId,
        customer_id: payload.customerId,
        visit_type: payload.visitType,
        sale_id: payload.saleId || null,
        negative_reason: payload.negativeReason || null,
        postponed_to_date: payload.postponedToDate || null,
        gps_lat: payload.gpsLat != null ? Number(payload.gpsLat) : null,
        gps_lng: payload.gpsLng != null ? Number(payload.gpsLng) : null,
        notes: payload.notes || null,
        visited_at: sql`NOW()`,
        created_at: sql`NOW()`,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    // Check Geofence Compliance if GPS coordinates were supplied
    const custRow = await this.anyDb
      .selectFrom('customers')
      .select(['id', 'name', 'metadata'])
      .where('id', '=', payload.customerId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    let isWithinGeofence = true;
    let distanceMeters: number | null = null;
    if (custRow && payload.gpsLat != null && payload.gpsLng != null) {
      const custCoords = extractCoordinatesFromCustomerLocation({ metadata: custRow.metadata });
      const geo = evaluateGeofenceCompliance({
        repLat: Number(payload.gpsLat),
        repLng: Number(payload.gpsLng),
        customerLat: custCoords?.lat ?? null,
        customerLng: custCoords?.lng ?? null,
        maxAllowedMeters: 300,
      });
      isWithinGeofence = geo.isCompliant !== false;
      distanceMeters = geo.distanceMeters;
      if (geo.status === 'outside_geofence') {
        await this.fraudRadar?.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          customerName: custRow.name,
          eventCode: 'VAN_SUSPICION_GEOFENCE_VIOLATION',
          wasBlocked: false,
          severity: 'medium',
          titleAr: 'تسجيل زيارة ميدانية خارج النطاق الجغرافي للعميل (Ghost Visit)',
          detailsAr: `سجل المندوب زيارة (${payload.visitType === 'negative' ? 'سلبية' : 'إيجابية'}) للعميل "${custRow.name}" من على بعد ${Math.round(geo.distanceMeters || 0)} متر (الحد المسموح 300 متر).`,
          referenceType: 'van_field_visits',
          referenceId: Number(inserted.id),
          extraMetadata: {
            distanceMeters: geo.distanceMeters,
            visitType: payload.visitType,
            negativeReason: payload.negativeReason,
          },
        });
      }
    }

    // GPS customer-location learning (2026-12-23): the visit point
    // is a candidate observation for a customer with no confirmed
    // location. Best-effort; never fails the visit.
    try {
      const locationResult = await recordCustomerLocationObservation(this.anyDb, {
        tenantId,
        accountId,
        customerId: payload.customerId,
        repId,
        tripId: payload.tripId,
        visitId: Number(inserted.id),
        source: 'field_visit',
        lat: payload.gpsLat != null ? Number(payload.gpsLat) : null,
        lng: payload.gpsLng != null ? Number(payload.gpsLng) : null,
      });
      await recordLocationClusterAlertIfConfirmed(this.anyDb, this.fraudRadar, {
        tenantId,
        accountId,
        customerId: payload.customerId,
        customerName: custRow?.name,
        repId,
        tripId: payload.tripId,
        result: locationResult,
      });
    } catch {
      // Location learning is best-effort.
    }

    const lastThreeVisits = await this.anyDb
      .selectFrom('van_field_visits')
      .select(['visit_type'])
      .where('customer_id', '=', payload.customerId)
      .where('tenant_id', '=', tenantId)
      .orderBy('visited_at', 'desc')
      .limit(3)
      .execute();

    const isConsecutiveThreeNegatives =
      lastThreeVisits.length >= 3 && lastThreeVisits.every((v: any) => v.visit_type === 'negative');

    return {
      ok: true,
      visitId: Number(inserted.id),
      consecutiveNegativeAlert: isConsecutiveThreeNegatives,
      isWithinGeofence,
      distanceMeters,
    };
  }

  async listFieldVisits(tenantId: string, filters?: ListFieldVisitsFilters) {
    let query = this.anyDb
      .selectFrom('van_field_visits as vfv')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'vfv.customer_id').on('c.tenant_id', '=', tenantId),
      )
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vfv.rep_id').on('dr.tenant_id', '=', tenantId),
      )
      .leftJoin('sales as s', (join: any) => join.onRef('s.id', '=', 'vfv.sale_id').on('s.tenant_id', '=', tenantId))
      .select([
        'vfv.id',
        'vfv.trip_id as tripId',
        'vfv.rep_id as repId',
        sql<string>`coalesce(dr.name, 'مندوب توزيع')`.as('repName'),
        'vfv.customer_id as customerId',
        sql<string>`coalesce(c.name, 'عميل ميداني')`.as('customerName'),
        'c.phone as customerPhone',
        'c.metadata as customerMetadata',
        'vfv.visit_type as visitType',
        'vfv.sale_id as saleId',
        sql<string>`coalesce(s.doc_no, '')`.as('saleDocNo'),
        sql<number>`cast(coalesce(s.total, 0) as numeric)`.as('saleTotal'),
        'vfv.negative_reason as negativeReason',
        'vfv.postponed_to_date as postponedToDate',
        'vfv.gps_lat as gpsLat',
        'vfv.gps_lng as gpsLng',
        'vfv.notes',
        'vfv.visited_at as visitedAt',
      ])
      .where('vfv.tenant_id', '=', tenantId);

    if (filters?.repId) query = query.where('vfv.rep_id', '=', filters.repId);
    if (filters?.customerId) query = query.where('vfv.customer_id', '=', filters.customerId);
    if (filters?.tripId) query = query.where('vfv.trip_id', '=', filters.tripId);
    if (filters?.visitType) query = query.where('vfv.visit_type', '=', filters.visitType);
    if (filters?.dateFrom) query = query.where('vfv.visited_at', '>=', filters.dateFrom);
    if (filters?.dateTo) query = query.where('vfv.visited_at', '<=', `${filters.dateTo} 23:59:59`);

    const rows = await query.orderBy('vfv.visited_at', 'desc').limit(300).execute();

    let directSaleVisits: any[] = [];
    if (!filters?.visitType || filters.visitType === 'positive') {
      const linkedSaleIds = rows.map((r: any) => r.saleId).filter(Boolean);
      let sq = this.anyDb
        .selectFrom('sales as s')
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('delivery_representatives as dr', (join: any) =>
          join.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 's.tenant_id'),
        )
        .select([
          's.id as saleId',
          's.van_trip_id as tripId',
          's.delivery_rep_id as repId',
          sql<string>`coalesce(dr.name, 'مندوب توزيع')`.as('repName'),
          's.customer_id as customerId',
          sql<string>`coalesce(c.name, s.customer_name, 'عميل نقدي عام')`.as('customerName'),
          's.customer_phone as customerPhone',
          'c.metadata as customerMetadata',
          sql<string>`'positive'`.as('visitType'),
          's.doc_no as saleDocNo',
          sql<number>`cast(coalesce(s.total, 0) as numeric)`.as('saleTotal'),
          sql<string | null>`null`.as('negativeReason'),
          sql<string | null>`null`.as('postponedToDate'),
          sql<number | null>`cast(s.delivery_gps_lat as double precision)`.as('gpsLat'),
          sql<number | null>`cast(s.delivery_gps_lng as double precision)`.as('gpsLng'),
          sql<string>`coalesce(s.note, 'فاتورة بيع ميداني مباشر')`.as('notes'),
          's.created_at as visitedAt',
        ])
        .where('s.tenant_id', '=', tenantId)
        .where('s.van_trip_id', 'is not', null);

      if (filters?.repId) sq = sq.where('s.delivery_rep_id', '=', filters.repId);
      if (filters?.customerId) sq = sq.where('s.customer_id', '=', filters.customerId);
      if (filters?.tripId) sq = sq.where('s.van_trip_id', '=', filters.tripId);
      if (filters?.dateFrom) sq = sq.where('s.created_at', '>=', new Date(filters.dateFrom));
      if (filters?.dateTo) sq = sq.where('s.created_at', '<=', new Date(`${filters.dateTo} 23:59:59`));
      if (linkedSaleIds.length > 0) {
        sq = sq.where('s.id', 'not in', linkedSaleIds);
      }

      const directRows = await sq.orderBy('s.created_at', 'desc').limit(100).execute();
      directSaleVisits = directRows.map((r: any) => ({
        ...r,
        id: -Number(r.saleId),
      }));
    }

    const allVisits = [...rows, ...directSaleVisits].sort((a: any, b: any) => {
      const ta = new Date(a.visitedAt).getTime();
      const tb = new Date(b.visitedAt).getTime();
      return tb - ta;
    });

    return allVisits.map((r: any) => {
      const custCoords = extractCoordinatesFromCustomerLocation({ metadata: r.customerMetadata });
      const geo = evaluateGeofenceCompliance({
        repLat: r.gpsLat != null ? Number(r.gpsLat) : null,
        repLng: r.gpsLng != null ? Number(r.gpsLng) : null,
        customerLat: custCoords?.lat ?? null,
        customerLng: custCoords?.lng ?? null,
        maxAllowedMeters: 300,
      });
      const { customerMetadata: _cm, ...rest } = r;
      return {
        ...rest,
        customerLat: custCoords?.lat ?? null,
        customerLng: custCoords?.lng ?? null,
        distanceMeters: geo.distanceMeters,
        isWithinGeofence: geo.isCompliant,
        geofenceStatus: geo.status,
      };
    });
  }
}
