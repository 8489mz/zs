import { Kysely, sql } from '../../../../database/kysely';
import { toNumericTenantScope } from '../../../../common/utils/numeric-tenant-scope.util';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { VanFraudRadarService } from '../van-fraud-radar.service';
import { FmcgVisitExecutionEngine, GeofenceEvaluationResult } from '../../fmcg-visit-execution.engine';
import {
  extractAssignedRepIds,
  extractCoordinatesFromCustomerLocation,
  hasGpsCoordinates,
  loadRepPermissions,
} from '../../rep-target.engine';
import {
  recordCustomerLocationObservation,
  recordLocationClusterAlertIfConfirmed,
} from '../van-customer-location.helper';
import {
  CheckInVisitPayload,
  RecordStoreInventoryPayload,
  RecordNoSalePayload,
  CheckOutVisitPayload,
} from './van-field-execution.types';

export class VanFieldExecutionVisitsSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly fraudRadar: VanFraudRadarService,
  ) {}

  /**
   * INV-REP-DRIVER-WRITES-OWNERSHIP (M16/D6+D7): every driver write
   * below verifies the visit / trip / vehicle / customer belongs to
   * the calling rep and refuses with a specific 403 otherwise, before
   * any write. Staff callers pass repId null and skip the ownership
   * check (the supervisor view); the amount-anchoring in
   * checkOutVisit still applies to them. A missing row is a 404; a
   * row owned by another rep is a 403 — never a silent no-op.
   */
  private async assertVisitOwnedByRep(tenantId: string, visitId: number, repId: number) {
    const visit = await this.db
      .selectFrom('van_store_visits')
      .selectAll()
      .where('id', '=', visitId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!visit) {
      throw new AppError('سجل الزيارة غير موجود', 'VISIT_NOT_FOUND', 404);
    }
    if (Number(visit.rep_id) !== Number(repId)) {
      throw new AppError('هذه الزيارة تخص مندوباً آخر، لا يمكنك التعديل عليها', 'REP_VISIT_NOT_OWNED', 403);
    }
    return visit;
  }

  /**
   * 1. Check-In: Initiates a structured store visit with GPS geofencing verification
   */
  async checkInVisit(tenantId: string, accountId: string | number, repId: number, payload: CheckInVisitPayload) {
    if (!payload.customerId) {
      throw new AppError('معرف العميل مطلوب لتسجيل الزيارة', 'CUSTOMER_ID_REQUIRED', 400);
    }

    // H9 (D4): when the acting rep's require_gps_on_visit flag is on,
    // a check-in without usable GPS coordinates is refused — the same
    // gate as recordFieldVisit, at the other check-in entry point.
    // Runs before the customer and scope reads, so a GPS-less attempt
    // is refused without learning anything about the customer.
    if (!hasGpsCoordinates(payload.latitude, payload.longitude)) {
      const repFlags = await loadRepPermissions(this.db, tenantId, repId);
      if (repFlags.require_gps_on_visit) {
        throw new AppError(
          'إحداثيات GPS مطلوبة لتسجيل الزيارة الميدانية (require_gps_on_visit مفعّل لهذا المندوب) ولم يتم إرسالها',
          'REP_VISIT_GPS_REQUIRED',
          403,
        );
      }
    }

    // Fetch customer GPS and details
    const customer = await this.db
      .selectFrom('customers')
      .select([
        'id',
        'name',
        'metadata',
        // Learned/confirmed shop location lives in these columns
        // (mirrored to metadata on confirm); read both so a
        // confirmed shop never reads as unmapped at check-in.
        sql<number | null>`to_jsonb(customers)->>'gps_lat'`.as('gps_lat'),
        sql<number | null>`to_jsonb(customers)->>'gps_lng'`.as('gps_lng'),
      ])
      .where('id', '=', payload.customerId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!customer) {
      throw new AppError('العميل غير مسجل في النظام', 'CUSTOMER_NOT_FOUND', 404);
    }

    const meta =
      typeof customer.metadata === 'string' ? JSON.parse(customer.metadata || '{}') : customer.metadata || {};

    // INV-REP-SCOPED-CUSTOMER-READS (H7/D5): a check-in is not a free
    // pass to a customer. The rep must be assigned to this customer, or
    // the trip he names must be his own — otherwise one check-in
    // manufactures the visit row that opens another rep's customer
    // reads (field statement, last sold prices). Served history alone
    // does NOT authorize a new check-in, for the same reason. A missing
    // trip fails closed (404); another rep's trip fails with a specific
    // 403 naming the trip. Same codes/messages as the recordFieldVisit
    // gate in VanRoutesService.
    let tripOwned = false;
    if (payload.tripId != null) {
      const trip = await this.db
        .selectFrom('van_sales_trips')
        .select(['id', 'rep_id'])
        .where('id', '=', payload.tripId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!trip) {
        throw new AppError('الرحلة غير موجودة', 'TRIP_NOT_FOUND', 404);
      }
      if (Number(trip.rep_id) !== Number(repId)) {
        throw new AppError('هذه الرحلة تخص مندوباً آخر، لا يمكنك تسجيل زيارة عليها', 'REP_TRIP_NOT_OWNED', 403);
      }
      tripOwned = true;
    }
    if (!tripOwned && !extractAssignedRepIds(meta).includes(Number(repId))) {
      throw new AppError(
        'العميل غير مسند إليك ولا توجد رحلة مملوكة لك تبرر تسجيل الزيارة',
        'REP_CUSTOMER_NOT_ASSIGNED',
        403,
      );
    }

    const metaCoords = extractCoordinatesFromCustomerLocation({ metadata: meta });
    const customerLat = customer.gps_lat != null ? Number(customer.gps_lat) : (metaCoords?.lat ?? null);
    const customerLng = customer.gps_lng != null ? Number(customer.gps_lng) : (metaCoords?.lng ?? null);

    // INV-VAN-MID-VISIT-SWITCH-GUARD: a rep has at most one open
    // visit — a check-in for another customer while one is open is
    // refused with 409, never auto-closed: the open row is the
    // supervisor-visible "left open" signal, and auto-closing it
    // would erase that signal. A check-in for the SAME customer is
    // idempotent and returns the open visit (resume after a reload,
    // and the shelf-inventory fast path, which checks in for the
    // customer it is inventorying). Runs after the scope checks, so
    // an unauthorized caller still gets the scope refusal first, and
    // before the geofence evaluation, so a refused switch records no
    // fraud suspicion.
    const openVisit = await this.db
      .selectFrom('van_store_visits')
      .select([
        'id',
        'customer_id',
        'customer_name',
        'check_in_at',
        'is_geofence_valid',
        'geofence_distance_meters',
        'is_unmapped_customer',
      ])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('check_out_at', 'is', null)
      .orderBy('check_in_at', 'desc')
      .executeTakeFirst();
    if (openVisit) {
      if (Number(openVisit.customer_id) === Number(payload.customerId)) {
        return {
          ok: true,
          visitId: openVisit.id,
          customerName: openVisit.customer_name ?? customer.name,
          geofence: {
            isValid: openVisit.is_geofence_valid,
            distanceMeters:
              openVisit.geofence_distance_meters != null ? Number(openVisit.geofence_distance_meters) : null,
            thresholdMeters: 300,
            isUnmappedCustomer: openVisit.is_unmapped_customer ?? false,
          },
          checkInAt: openVisit.check_in_at,
        };
      }
      throw new AppError(
        `لديك زيارة مفتوحة للعميل "${openVisit.customer_name ?? openVisit.customer_id}" لم تُغلق بعد — أغلقها أولاً قبل بدء زيارة عميل آخر`,
        'VAN_VISIT_ALREADY_OPEN',
        409,
      );
    }

    const geofenceResult: GeofenceEvaluationResult = FmcgVisitExecutionEngine.evaluateGeofence(
      customerLat,
      customerLng,
      payload.latitude,
      payload.longitude,
      300,
    );

    // If geofence is violated (more than 300m away), trigger fraud radar suspicion event
    if (!geofenceResult.isValid && !geofenceResult.isUnmappedCustomer) {
      await this.fraudRadar.recordSuspicionEvent({
        tenantId,
        accountId: String(accountId),
        repId,
        tripId: payload.tripId ?? null,
        customerId: payload.customerId,
        customerName: customer.name,
        eventCode: 'VAN_SUSPICION_GEOFENCE_VIOLATION',
        wasBlocked: false,
        severity: 'high',
        titleAr: 'تسجيل زيارة وهمية خارج النطاق الجغرافي للمحل (Geofence Breach)',
        detailsAr: `قام المندوب بتسجيل وصول للعميل "${customer.name}" على بعد (${geofenceResult.distanceMeters} متر) متجاوزاً النطاق المسموح (300 متر).`,
        attemptedAmount: 0,
        metadata: {
          customerLat,
          customerLng,
          repLat: payload.latitude,
          repLng: payload.longitude,
          distanceMeters: geofenceResult.distanceMeters,
        },
      });
    }

    // Insert visit record
    const [visit] = await this.db
      .insertInto('van_store_visits')
      .values({
        tenant_id: tenantId,
        account_id: toNumericTenantScope(accountId),
        trip_id: payload.tripId ?? null,
        rep_id: repId,
        customer_id: payload.customerId,
        customer_name: customer.name,
        check_in_at: new Date().toISOString(),
        check_in_lat: payload.latitude != null ? payload.latitude : null,
        check_in_lng: payload.longitude != null ? payload.longitude : null,
        is_geofence_valid: geofenceResult.isValid,
        geofence_distance_meters: geofenceResult.distanceMeters,
        // INV-VAN-GEOFENCE-NO-COORDS: persist the unmapped flag —
        // without this the history read cannot tell a verified
        // 0m check-in from a shop that was never checked.
        is_unmapped_customer: geofenceResult.isUnmappedCustomer,
        store_inventory: JSON.stringify([]),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .returningAll()
      .execute();

    // INV-VAN-BREADCRUMB-SALE-VISIT: a check-in IS a trail point.
    // recordBreadcrumb existed but nothing ever called it, so the
    // live map read "no points" on trips full of visits/sales.
    if (payload.tripId && payload.latitude != null && payload.longitude != null) {
      try {
        await this.db
          .insertInto('van_rep_live_breadcrumbs')
          .values({
            tenant_id: tenantId,
            account_id: toNumericTenantScope(accountId),
            trip_id: payload.tripId,
            rep_id: repId,
            latitude: payload.latitude,
            longitude: payload.longitude,
            speed_kmh: 0,
            battery_level: 100,
            recorded_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          })
          .execute();
      } catch {
        /* trail point is best-effort, visit stands */
      }
    }

    // GPS customer-location learning (2026-12-23): the check-in
    // point is a candidate observation for a customer with no
    // confirmed location. Best-effort; never fails the visit.
    try {
      const locationResult = await recordCustomerLocationObservation(this.db, {
        tenantId,
        accountId,
        customerId: payload.customerId,
        repId,
        tripId: payload.tripId ?? null,
        visitId: Number(visit.id),
        source: 'store_visit',
        lat: payload.latitude != null ? Number(payload.latitude) : null,
        lng: payload.longitude != null ? Number(payload.longitude) : null,
      });
      await recordLocationClusterAlertIfConfirmed(this.db, this.fraudRadar, {
        tenantId,
        accountId,
        customerId: payload.customerId,
        customerName: customer.name,
        repId,
        tripId: payload.tripId ?? null,
        result: locationResult,
      });
    } catch {
      // Location learning is best-effort.
    }

    return {
      ok: true,
      visitId: visit.id,
      customerName: customer.name,
      geofence: geofenceResult,
      checkInAt: visit.check_in_at,
    };
  }

  /**
   * 2. Store Shelf Inventory: Records optional shelf stock counts and expiries
   */
  async recordVisitInventory(
    tenantId: string,
    visitId: number,
    payload: RecordStoreInventoryPayload,
    repId?: number | null,
  ) {
    // INV-REP-DRIVER-WRITES-OWNERSHIP (M16/D6): a driver writes shelf
    // stock only on his own visit. Staff callers pass no repId.
    if (repId != null) {
      await this.assertVisitOwnedByRep(tenantId, visitId, repId);
    } else {
      const visit = await this.db
        .selectFrom('van_store_visits')
        .select(['id'])
        .where('id', '=', visitId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();

      if (!visit) {
        throw new AppError('سجل الزيارة غير موجود', 'VISIT_NOT_FOUND', 404);
      }
    }

    await this.db
      .updateTable('van_store_visits')
      .set({
        store_inventory: JSON.stringify(payload.items || []),
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', visitId)
      .where('tenant_id', '=', tenantId)
      .execute();

    return { ok: true, visitId, itemsCount: (payload.items || []).length };
  }

  /**
   * 3. Reason for No-Sale: Records mandatory reason when visit yielded no transaction
   */
  async recordVisitNoSale(tenantId: string, visitId: number, payload: RecordNoSalePayload, repId?: number | null) {
    if (!payload.noSaleReason) {
      throw new AppError('سبب عدم البيع إلزامي', 'NO_SALE_REASON_REQUIRED', 400);
    }

    // INV-REP-DRIVER-WRITES-OWNERSHIP (M16/D6): a driver records a
    // no-sale only on his own visit. The check also closes the old
    // silent no-op: a missing visit on the driver path is a 404, not
    // an update that touches zero rows. Staff callers pass no repId.
    if (repId != null) {
      await this.assertVisitOwnedByRep(tenantId, visitId, repId);
    }

    await this.db
      .updateTable('van_store_visits')
      .set({
        no_sale_reason: payload.noSaleReason,
        no_sale_notes: payload.noSaleNotes || null,
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', visitId)
      .where('tenant_id', '=', tenantId)
      .execute();

    return { ok: true, visitId, reason: payload.noSaleReason };
  }

  /**
   * 4. Check-Out: Completes visit and computes dwell time
   */
  async checkOutVisit(tenantId: string, visitId: number, payload?: CheckOutVisitPayload, repId?: number | null) {
    // INV-REP-DRIVER-WRITES-OWNERSHIP (M16/D6): a driver checks out
    // only his own visit. Staff callers pass no repId.
    const visit =
      repId != null
        ? await this.assertVisitOwnedByRep(tenantId, visitId, repId)
        : await (async () => {
            const row = await this.db
              .selectFrom('van_store_visits')
              .selectAll()
              .where('id', '=', visitId)
              .where('tenant_id', '=', tenantId)
              .executeTakeFirst();
            if (!row) {
              throw new AppError('سجل الزيارة غير موجود', 'VISIT_NOT_FOUND', 404);
            }
            return row;
          })();

    // INV-REP-DRIVER-WRITES-OWNERSHIP (M16/D6): caller-supplied
    // sale/collection amounts are NEVER trusted as typed. An amount
    // may only be attached when it is anchored in a real record the
    // caller owns — REJECT, never ignore-and-derive silently, so no
    // invented amount can reach the visit KPIs. No shipped UI sends
    // these amounts without a sale (no frontend caller passes
    // saleAmount/collectionAmount to check-out today), so rejecting
    // unanchored amounts narrows nothing in use.
    //  - saleId, when given, must resolve to a sale of this visit's
    //    customer, on this visit's trip when both name one, belonging
    //    to the caller when the sale names a rep (same rule as
    //    recordFieldVisit, H7). A supplied saleAmount must equal that
    //    sale's total within 0.01, and is derived from the sale when
    //    omitted. A saleAmount with no saleId is invented by
    //    definition; a sale claim (hasSale) with no verified sale is
    //    the same.
    //  - collectionAmount, when positive, must equal either the cash
    //    paid on the linked verified sale or the sum of this rep's
    //    field collections for this visit's trip + customer; a
    //    collection claim (hasCollection) with no verifiable amount
    //    is refused the same way.
    let verifiedSale: any = null;
    if (payload?.saleId != null) {
      verifiedSale = await this.db
        .selectFrom('sales')
        .select(['id', 'total', 'paid_amount', 'payment_type', 'customer_id', 'delivery_rep_id', 'van_trip_id'])
        .where('id', '=', payload.saleId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!verifiedSale) {
        throw new AppError('الفاتورة غير موجودة', 'SALE_NOT_FOUND', 404);
      }
      if (Number(verifiedSale.customer_id) !== Number(visit.customer_id)) {
        throw new AppError('الفاتورة لا تخص هذا العميل', 'VISIT_SALE_CUSTOMER_MISMATCH', 400);
      }
      if (
        verifiedSale.delivery_rep_id != null &&
        repId != null &&
        Number(verifiedSale.delivery_rep_id) !== Number(repId)
      ) {
        throw new AppError('الفاتورة تخص مندوباً آخر، لا يمكنك ربطها بزيارتك', 'REP_SALE_NOT_OWNED', 403);
      }
      if (
        visit.trip_id != null &&
        verifiedSale.van_trip_id != null &&
        Number(verifiedSale.van_trip_id) !== Number(visit.trip_id)
      ) {
        throw new AppError('الفاتورة ليست على رحلة هذه الزيارة', 'REP_SALE_NOT_OWNED', 403);
      }
    }

    const suppliedSaleAmount = payload?.saleAmount;
    if (suppliedSaleAmount != null && verifiedSale == null) {
      throw new AppError('لا يمكن إرفاق مبلغ بيع بلا فاتورة موثقة تخص هذه الزيارة', 'REP_VISIT_SALE_UNVERIFIED', 403);
    }
    if (
      suppliedSaleAmount != null &&
      verifiedSale != null &&
      Math.abs(Number(suppliedSaleAmount) - Number(verifiedSale.total)) > 0.01
    ) {
      throw new AppError('مبلغ البيع المرسل لا يطابق إجمالي الفاتورة المرتبطة', 'REP_VISIT_SALE_AMOUNT_MISMATCH', 403);
    }
    const explicitHasSale =
      verifiedSale != null
        ? true
        : (payload?.hasSale ?? (suppliedSaleAmount != null && Number(suppliedSaleAmount) > 0));
    if (explicitHasSale && verifiedSale == null) {
      throw new AppError(
        'لا يمكن تسجيل بيع على الزيارة بلا فاتورة موثقة تخص هذه الزيارة',
        'REP_VISIT_SALE_UNVERIFIED',
        403,
      );
    }
    // Preserve an already-linked sale (stamped inside executeFieldSaleInternal
    // by linkOpenVisitToSale) when the mobile client checks out with `{}` right
    // after issuing the invoice — never wipe `has_sale = true` back to false.
    const hasSale =
      verifiedSale != null
        ? true
        : payload?.hasSale !== undefined || suppliedSaleAmount !== undefined
          ? explicitHasSale
          : Boolean(visit.has_sale || visit.sale_id != null);

    const suppliedCollectionAmount = payload?.collectionAmount;
    const saleCashPaid =
      verifiedSale != null && verifiedSale.payment_type === 'cash' ? Number(verifiedSale.paid_amount || 0) : 0;
    let fieldCollectionsSum: number | null = null;
    const readFieldCollectionsSum = async (): Promise<number> => {
      if (fieldCollectionsSum != null) return fieldCollectionsSum;
      if (repId == null || visit.trip_id == null) {
        fieldCollectionsSum = 0;
        return 0;
      }
      const row = await this.db
        .selectFrom('customer_payments')
        .select(sql<number>`coalesce(sum(amount), 0)`.as('total'))
        .where('tenant_id', '=', tenantId)
        .where('van_trip_id', '=', visit.trip_id)
        .where('rep_id', '=', repId)
        .where('customer_id', '=', visit.customer_id)
        .executeTakeFirst();
      fieldCollectionsSum = Number(row?.total || 0);
      return fieldCollectionsSum;
    };
    if (suppliedCollectionAmount != null && Number(suppliedCollectionAmount) > 0) {
      const paymentsSum = await readFieldCollectionsSum();
      if (
        Math.abs(Number(suppliedCollectionAmount) - saleCashPaid) > 0.01 &&
        Math.abs(Number(suppliedCollectionAmount) - paymentsSum) > 0.01
      ) {
        throw new AppError(
          'مبلغ التحصيل المرسل لا يطابق أي تحصيل موثق لهذه الزيارة (فاتورة نقدية أو تحصيل ميداني)',
          'REP_VISIT_COLLECTION_UNVERIFIED',
          403,
        );
      }
    }
    const explicitHasCollection =
      payload?.hasCollection ?? (suppliedCollectionAmount != null && Number(suppliedCollectionAmount) > 0);
    if (explicitHasCollection) {
      const paymentsSum = await readFieldCollectionsSum();
      if (saleCashPaid <= 0 && paymentsSum <= 0) {
        throw new AppError(
          'لا يمكن تسجيل تحصيل على الزيارة بلا مبلغ تحصيل موثق لهذه الزيارة',
          'REP_VISIT_COLLECTION_UNVERIFIED',
          403,
        );
      }
    }
    const hasCollection =
      payload?.hasCollection !== undefined || suppliedCollectionAmount !== undefined
        ? explicitHasCollection
        : Boolean(visit.has_collection);

    const checkOutAt = new Date();
    const dwellSeconds = FmcgVisitExecutionEngine.calculateDwellTimeSeconds(visit.check_in_at, checkOutAt);

    const [updated] = await this.db
      .updateTable('van_store_visits')
      .set({
        check_out_at: checkOutAt.toISOString(),
        dwell_time_seconds: dwellSeconds,
        has_sale: hasSale,
        sale_id: verifiedSale != null ? Number(verifiedSale.id) : visit.sale_id,
        sale_amount:
          verifiedSale != null
            ? Number(verifiedSale.total)
            : payload?.saleAmount != null
              ? payload.saleAmount
              : visit.sale_amount,
        has_collection: hasCollection,
        collection_amount: payload?.collectionAmount != null ? payload.collectionAmount : visit.collection_amount,
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', visitId)
      .where('tenant_id', '=', tenantId)
      .returningAll()
      .execute();

    return {
      ok: true,
      visitId,
      dwellTimeSeconds: dwellSeconds,
      dwellTimeMinutes: Number((dwellSeconds / 60).toFixed(1)),
      hasSale,
      hasCollection,
    };
  }
}
