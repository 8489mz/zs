import { sql } from '../../../../database/kysely';
import { AUDIT_EVENT_CODES } from '../../../../core/audit/audit.service';
import { AppError } from '../../../../common/errors/app-error';
import { applyCustomerSubledgerEntry } from '../../../../common/utils/partner-ledger-writer';
import {
  getCustomerRepBalancesMap,
  fieldCollectionPaymentScope,
  resolveFieldCollectionChannel,
  resolveVanMoneyAuditActor,
} from '../van-common.util';
import {
  extractCoordinatesFromCustomerLocation,
  evaluateGeofenceCompliance,
  isValidCoordinatePair,
  extractAssignedRepIds,
  hasGpsCoordinates,
  loadRepPermissions,
  resolveIsolatedRepCustomerBalance,
  validateIsolatedRepCollection,
} from '../../rep-target.engine';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../../../accounting/accounting-door';
import { offlineSaleTimestamps } from '../../../cash-drawer/helpers/cash-drawer.helper';
import { validateVanOfflineCreatedAt } from '../../van-offline-timestamps.helper';
import type { VanCollectionsAndSwapsDeps } from './van-collections-and-swaps.types';
import { findFieldCollectionByClientTxId } from '../van-client-tx-idempotency.helper';

export class RecordFieldCollectionSlice {
  constructor(private readonly deps: VanCollectionsAndSwapsDeps) {}

  private get anyDb(): any {
    return this.deps.db;
  }

  async recordFieldCollectionInternal(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      tripId: number;
      customerId: number;
      amount: number;
      paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';
      transferReference?: string;
      transferReceiptUrl?: string;
      supervisorOverridePin?: string;
      notes?: string;
      gpsLat?: number;
      gpsLng?: number;
      clientTxId?: string;
      // INV-VAN-OFFLINE-TIMESTAMPS: the instant the collection was
      // made offline (outbox createdAt, ISO with offset). Absent on
      // the online path.
      offlineCreatedAt?: string;
      // INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION: named-manager
      // decision to post a quarantined copy as a genuine second
      // payment; internal only, never from a DTO.
      supervisorDuplicateOverride?: boolean;
    },
  ) {
    const amount = Number(payload.amount || 0);

    // INV-VAN-OFFLINE-TIMESTAMPS: the gate runs first, before any
    // read — a tampered or stale offline stamp fails fast.
    let offlineCreatedAt: Date | null;
    try {
      offlineCreatedAt =
        payload.supervisorDuplicateOverride && payload.offlineCreatedAt
          ? new Date(payload.offlineCreatedAt)
          : validateVanOfflineCreatedAt(payload.offlineCreatedAt);
    } catch (err) {
      await this.deps.vanFraudRadarService?.checkDateChangeAttempt?.({
        tenantId,
        accountId,
        repId,
        tripId: payload.tripId,
        offlineCreatedAt: payload.offlineCreatedAt,
        movementAr: 'تحصيل ميداني',
      });
      throw err;
    }

    // INV-VAN-COLLECTION-GPS: the acting rep's flags are loaded
    // once, lazily, on the pool handle before any read — the GPS gate
    // below and the cash gate share the one load.
    let repFlags: Awaited<ReturnType<typeof loadRepPermissions>> | null = null;
    const getRepFlags = async () => {
      if (!repFlags) repFlags = await loadRepPermissions(this.anyDb, tenantId, repId);
      return repFlags;
    };

    // H9 (D4 + B10): a cash collection is gated on the acting rep's
    // can_collect_cash flag, read on the pool handle before any
    // write. Non-cash channels (instapay / vodafone_cash /
    // bank_transfer — resolved by the same channel rule the posting
    // uses, so an omitted paymentMethod counts as cash) are
    // unaffected: they keep the transfer-reference
    // evidence gate below. The refusal happens before the trip and
    // customer reads, so a forbidden rep learns nothing about the
    // trip or customer from the attempt.
    if (resolveFieldCollectionChannel(payload.paymentMethod) === 'cash') {
      const flags = await getRepFlags();
      if (!flags.can_collect_cash) {
        await this.deps.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          eventCode: 'VAN_SUSPICION_CASH_COLLECTION_FLAG',
          wasBlocked: true,
          severity: 'high',
          titleAr: 'محاولة تحصيل نقدي بدون صلاحية تحصيل نقدي (can_collect_cash مغلقة)',
          detailsAr: `حاول المندوب تحصيل مبلغ نقدي بقيمة ${amount} ج.م رغم أن صلاحية التحصيل النقدي (can_collect_cash) مغلقة له.`,
          attemptedAmount: amount,
        });
        throw new AppError(
          'صلاحية التحصيل النقدي (can_collect_cash) مغلقة لهذا المندوب، فلا يمكنه تحصيل نقدية ميدانياً',
          'REP_CANNOT_COLLECT_CASH',
          403,
        );
      }
    }

    // INV-VAN-COLLECTION-GPS: when the acting rep's
    // require_gps_on_visit flag is on, a field collection without
    // usable GPS coordinates is refused — the same gate as the visit
    // check-in, at the collection entry point. A partial fix (one
    // coordinate only) and the (0, 0) "no fix" pair both count as
    // missing GPS. Runs before the trip and customer reads, so a
    // GPS-less attempt is refused without learning anything about
    // them; a rep whose flag is explicitly off, or a legacy rep with
    // no permissions object at all, keeps collecting without GPS
    // and the payment row stores NULL coordinates honestly.
    if (!hasGpsCoordinates(payload.gpsLat, payload.gpsLng)) {
      const flags = await getRepFlags();
      if (flags.require_gps_on_visit) {
        throw new AppError(
          'إحداثيات GPS مطلوبة لتسجيل سند التحصيل الميداني (require_gps_on_visit مفعّل لهذا المندوب) ولم يتم إرسالها',
          'REP_COLLECTION_GPS_REQUIRED',
          403,
        );
      }
    }

    let trip = await this.anyDb
      .selectFrom('van_sales_trips as vt')
      .leftJoin('stock_locations as van', (join: any) =>
        join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
      )
      .select(['vt.id', 'vt.status', 'vt.settlement_status', 'vt.van_location_id', 'van.branch_id as vanBranchId'])
      .where('vt.id', '=', payload.tripId)
      .where('vt.tenant_id', '=', tenantId)
      .where('vt.rep_id', '=', repId)
      .executeTakeFirst();

    if (!trip || trip.status !== 'open') {
      // INV-VAN-QUARANTINED-COLLECTION-RESOLUTION (2026-12-30 live:
      // COL-261229-OFF-0021 quarantined forever, alerting twice):
      // an OFFLINE collection (offlineCreatedAt + clientTxId) whose
      // trip closed before sync is real money already in the rep's
      // hand — retrying the closed trip can never succeed. Post it
      // onto the rep's current (latest) open trip instead, so the
      // cash is expected at today's settlement, with the original
      // trip named in the note/audit. Online collections and
      // keyless payloads keep the hard INVALID_TRIP refusal, and a
      // same customer+amount+channel collection already recorded
      // since the offline instant (supervisor entered it manually)
      // blocks retargeting for manual review instead of doubling.
      const retargeted =
        trip && offlineCreatedAt && payload.clientTxId
          ? await this.retargetOfflineCollectionToOpenTrip(repId, tenantId, payload, offlineCreatedAt)
          : null;
      if (!retargeted) {
        throw new AppError(
          'رحلة التوزيع المحددة مغلقة أو تمت تصفيتها، ولا يمكن تسجيل تحصيل جديد عليها',
          'INVALID_TRIP',
          400,
        );
      }
      payload = retargeted.payload;
      trip = retargeted.trip;
    }

    const cust = await this.anyDb
      .selectFrom('customers')
      .select(['id', 'name'])
      .where('id', '=', payload.customerId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!cust) throw new AppError('العميل غير موجود', 'CUSTOMER_NOT_FOUND', 404);

    let branchId = trip.vanBranchId ? Number(trip.vanBranchId) : null;
    let vanLocId = trip.van_location_id ? Number(trip.van_location_id) : null;
    let receiptNo = '';
    let finalBalance = 0;
    let repPreviousBalance = 0;
    let repNewBalance = 0;

    // Advance-over-debt radar facts, captured under the customer lock
    // and emitted AFTER commit (a rolled-back collection must not
    // leave a radar event; a replay returns before this is set).
    let advanceRadar: { advanceAmount: number; companyPreviousBalance: number } | null = null;
    // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): the posting identity
    // and the audit actor are resolved here, on the pool handle
    // BEFORE the transaction starts (P2 pattern — same hoist as the
    // field sale above). The posting identity prefers the acting
    // rep's linked login; F20 (trial problem 38): a rep with no
    // linked login resolves to userId 0 (NULL created_by
    // downstream), never the tenant's first active user.
    const systemAuth = await this.deps.resolveSystemAuthContext(tenantId, accountId, repId);
    const auditActor = await resolveVanMoneyAuditActor(this.anyDb, tenantId, repId);

    let replayResult: {
      ok: boolean;
      receiptNo: string;
      amount: number;
      customerName: string;
      previousBalance: number;
      newBalance: number;
    } | null = null;
    await this.deps.db.transaction().execute(async (trx) => {
      const trxAny = trx as any;

      // INV-VAN-TRIP-LOCKED-STATE-RECHECK: the trip read above runs on
      // an unlocked handle, so a trip settled between it and this
      // transaction would still collect cash into a closed trip.
      // Re-read the governing row under lock FIRST, before the
      // customer lock and any other work, and collect only from the
      // locked row's location/branch.
      const lockedTrip = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id', 'van_location_id', 'status'])
        .where('id', '=', payload.tripId)
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .forUpdate()
        .executeTakeFirst();
      if (!lockedTrip || lockedTrip.status !== 'open') {
        throw new AppError(
          'رحلة التوزيع المحددة مغلقة أو تمت تصفيتها، ولا يمكن تسجيل تحصيل جديد عليها',
          'INVALID_TRIP',
          400,
        );
      }
      vanLocId = lockedTrip.van_location_id ? Number(lockedTrip.van_location_id) : null;
      const lockedVanLocRow = vanLocId
        ? await trxAny
            .selectFrom('stock_locations')
            .select(['branch_id'])
            .where('id', '=', vanLocId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()
        : null;
      const lockedBranchId = lockedVanLocRow?.branch_id ? Number(lockedVanLocRow.branch_id) : null;
      branchId = lockedBranchId;

      // INV-VAN-OFFLINE-PAYLOAD-PARITY: under the trip row lock,
      // recheck the persisted client_tx_id on this transaction
      // handle before any balance moves. The pre-transaction dedup
      // in field-collection.ts is the fast path; THIS check is the
      // authority — two concurrent retries serialise on the trip
      // lock and the second replays the original payment (real
      // balances, same shape as the fast-path replay) instead of
      // collecting twice. Scope is (tenant_id, client_tx_id),
      // unified with sale/return/load (owner decision 2026-12-17,
      // superseding the B8 trip scope; the client key is a real
      // UUID per operation); the partial unique index (migration
      // 2040000000361) backstops the same scope in the database,
      // including a retry landing on a different trip.
      if (payload.clientTxId) {
        const existingPayment = await findFieldCollectionByClientTxId(trxAny, tenantId, payload.clientTxId);
        if (existingPayment) {
          const custRow = await trxAny
            .selectFrom('customers')
            .select(['name', 'balance'])
            .where('id', '=', existingPayment.customer_id ?? payload.customerId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          const currentBalance = Number(custRow?.balance || 0);
          const paidAmount = Number(existingPayment.amount);
          replayResult = {
            ok: true,
            receiptNo: existingPayment.note?.match(/#([A-Z0-9-]+)/)?.[1] || 'COL-SYNCED',
            amount: paidAmount,
            customerName: custRow?.name || cust.name,
            previousBalance: currentBalance + paidAmount,
            newBalance: currentBalance,
          };
          return;
        }
      }

      // Owner decision 2026-12-24: transfer reference is OPTIONAL
      // for non-cash field collections too — a typed reference is
      // stored below (transfer_reference), a missing one never
      // blocks the collection. No supervisor PIN either.

      const lockedCust = await trxAny
        .selectFrom('customers')
        .select(['id', 'name', 'balance', 'metadata'])
        .where('id', '=', payload.customerId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!lockedCust) {
        throw new AppError('العميل غير موجود', 'CUSTOMER_NOT_FOUND', 404);
      }

      // Security Invariant: Geofence Audit on Collections
      if (payload.gpsLat != null && payload.gpsLng != null) {
        let custMeta: any = {};
        if (typeof lockedCust.metadata === 'string') {
          try {
            custMeta = JSON.parse(lockedCust.metadata);
          } catch {
            custMeta = {};
          }
        } else if (lockedCust.metadata && typeof lockedCust.metadata === 'object') {
          custMeta = lockedCust.metadata;
        }
        const custCoords = extractCoordinatesFromCustomerLocation({
          metadata: custMeta,
          locationUrl: lockedCust.location_url || custMeta?.location_url || custMeta?.locationUrl,
        });
        if (custCoords && isValidCoordinatePair(custCoords.lat, custCoords.lng)) {
          const geo = evaluateGeofenceCompliance({
            repLat: Number(payload.gpsLat),
            repLng: Number(payload.gpsLng),
            customerLat: custCoords.lat,
            customerLng: custCoords.lng,
            maxAllowedMeters: 200,
          });
          if (geo.status === 'outside_geofence' || geo.isCompliant === false) {
            await this.deps.vanFraudRadarService.recordSuspicionEvent({
              tenantId,
              accountId,
              repId,
              tripId: payload.tripId,
              customerId: payload.customerId,
              customerName: lockedCust.name,
              eventCode: 'VAN_SUSPICION_GEOFENCE_VIOLATION',
              wasBlocked: false,
              severity: 'high',
              titleAr: 'تحصيل نقدية خارج النطاق الجغرافي لدكان العميل',
              detailsAr: `قام المندوب بتسجيل سند تحصيل بقيمة ${amount} ج.م للعميل "${lockedCust.name}" وهو يبعد مسافة (${geo.distanceMeters} متر) عن موقع المحل المسجل (المسموح ${geo.maxAllowedMeters}م).`,
              amountInvolved: amount,
              metadata: {
                distanceMeters: geo.distanceMeters,
                maxAllowedMeters: geo.maxAllowedMeters,
                repLat: payload.gpsLat,
                repLng: payload.gpsLng,
                customerLat: custCoords.lat,
                customerLng: custCoords.lng,
              },
            });
          }
        }
      }

      const currentCompanyBalance = Number(lockedCust.balance || 0);
      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
      const repBalancesMap = await getCustomerRepBalancesMap(trxAny, tenantId, {
        customerIds: [payload.customerId],
        customerTotalBalances: { [payload.customerId]: currentCompanyBalance },
        moneyDigits,
      });

      const assignedRepIds = extractAssignedRepIds(lockedCust.metadata);
      const isolated = resolveIsolatedRepCustomerBalance({
        repId: Number(repId),
        breakdown: repBalancesMap.get(payload.customerId),
        assignedRepIds,
        fallbackTotalBalance: currentCompanyBalance,
        moneyDigits,
      });

      const validation = validateIsolatedRepCollection({
        repId: Number(repId),
        collectionAmount: amount,
        repBalance: isolated.repBalance,
        otherRepsBalance: isolated.otherRepsBalance,
        totalCustomerBalance: isolated.totalCustomerBalance,
        moneyDigits,
      });

      if (!validation.allowed) {
        await this.deps.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: payload.customerId,
          customerName: String(lockedCust.name || cust.name || ''),
          eventCode: AUDIT_EVENT_CODES.VAN_SUSPICION_CROSS_REP_COLLECTION,
          wasBlocked: true,
          severity: 'high',
          titleAr: 'محاولة تحصيل مديونية تخص مندوباً آخر على عميل مشترك',
          detailsAr:
            validation.errorMessage ||
            `حاول المندوب تحصيل مبلغ (${amount}) من العميل "${lockedCust.name}" بينما رصيده المعزول لدى العميل (${isolated.repBalance}) ومديونية المناديب الآخرين (${isolated.otherRepsBalance}).`,
          amountInvolved: amount,
          metadata: {
            repBalance: isolated.repBalance,
            otherRepsBalance: isolated.otherRepsBalance,
            totalCustomerBalance: isolated.totalCustomerBalance,
            errorCode: validation.errorCode,
          },
        });
        throw new AppError(
          validation.errorMessage || 'لا يمكن تحصيل مديونية تخص مندوباً آخر',
          validation.errorCode || 'REP_ISOLATED_BALANCE_EXCEEDED',
          422,
        );
      }

      repPreviousBalance = validation.repPreviousBalance;
      repNewBalance = validation.repNewBalance;

      const advanceAmount = roundMoney(
        Math.max(0, amount - Math.max(0, validation.companyPreviousBalance)),
        moneyDigits,
      );
      if (advanceAmount > 0) {
        advanceRadar = { advanceAmount, companyPreviousBalance: validation.companyPreviousBalance };
      }
      // The balance move itself happens at the ledger site below
      // through the canonical owner (its note carries the receipt
      // number generated from the payment row), still inside this
      // transaction — payment, balance and ledger commit together.

      const isInstapayCollection =
        payload.paymentMethod === 'instapay' ||
        payload.paymentMethod === 'vodafone_cash' ||
        payload.paymentMethod === 'bank_transfer';
      const defaultColNote = isInstapayCollection
        ? `سند تحصيل إلكتروني (${payload.paymentMethod === 'vodafone_cash' ? 'فودافون كاش' : 'إنستاباي/تحويل'}) بواسطة المندوب`
        : `سند تحصيل نقدي ميداني بواسطة المندوب`;

      const insertedPayment = await trxAny
        .insertInto('customer_payments')
        .values({
          customer_id: payload.customerId,
          amount: amount,
          note: payload.notes || defaultColNote,
          transfer_reference: payload.transferReference || null,
          transfer_receipt_url: payload.transferReceiptUrl || null,
          // Transfer under accountant review (migration 0383): a
          // non-cash collection posts and drops the customer balance
          // now, but does not close as confirmed collected until an
          // accountant matches it. Cash keeps NULL (spread omitted).
          ...(isInstapayCollection ? { transfer_review_status: 'pending_review' } : {}),
          // INV-VAN-COLLECTION-GPS: the voucher carries the
          // collection coordinates itself, next to the ledger row —
          // NULL when the rep collected without GPS (flag off or
          // legacy rep), never a (0, 0) pair.
          gps_lat: payload.gpsLat != null ? Number(payload.gpsLat) : null,
          gps_lng: payload.gpsLng != null ? Number(payload.gpsLng) : null,
          tenant_id: tenantId,
          account_id: accountId,
          // INV-VAN-OFFLINE-TIMESTAMPS: an offline collection keeps
          // its original instant as created_at and carries the server
          // receipt instant as received_at. Online: the spread is
          // empty and the column defaults apply.
          ...offlineSaleTimestamps(offlineCreatedAt),
          ...fieldCollectionPaymentScope({
            tripId: payload.tripId,
            repId,
            paymentMethod: payload.paymentMethod,
            clientTxId: payload.clientTxId,
          }),
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      receiptNo = await this.deps.generateDailySequenceNumber(trxAny, 'customer_payments', 'note', 'COL', tenantId);
      // INV-VAN-TX-TAG-NEVER-DISPLAYED: the clientTxId lives in
      // the client_tx_id column (the dedup authority); it is
      // never appended to the user-visible note.
      const finalNote = payload.notes ? `${payload.notes} (#${receiptNo})` : `${defaultColNote} (#${receiptNo})`;

      await trxAny
        .updateTable('customer_payments')
        .set({ note: finalNote })
        .where('id', '=', insertedPayment.id)
        .where('tenant_id', '=', tenantId)
        .execute();

      const appliedCollection = await applyCustomerSubledgerEntry(trxAny, {
        customerId: payload.customerId,
        // INV-VAN-COLLECTION-LEDGER-CUSTOMER-COLLECTION: a van
        // collection is money FROM a customer — the generic
        // 'payment' fell into the mapper's supplier branch and
        // the customer statement showed it as "سداد للمورد".
        entryType: 'customer_collection',
        amount: -amount,
        note: finalNote,
        /* INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS: the ledger row
         * references the PAYMENT itself (like the office path), so
         * statement details resolve the receipt; the trip stays on
         * vanTripId. Legacy rows referenced the trip and resolve
         * by their COL number in the note. */
        referenceType: 'customer_payment',
        referenceId: Number(insertedPayment.id),
        vanTripId: payload.tripId,
        gpsLat: payload.gpsLat != null ? Number(payload.gpsLat) : null,
        gpsLng: payload.gpsLng != null ? Number(payload.gpsLng) : null,
        tenantId,
        accountId,
      });
      finalBalance = appliedCollection.balanceAfter;

      // INV-VAN-COLLECTION-ADVANCE-CREDIT: finalBalance may go
      // negative — that is the customer's advance credit (له),
      // shown blue on the debt badge and drawn down by later sales.
      if (isInstapayCollection) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            total_instapay_collections: sql`total_instapay_collections + ${amount}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();
      } else {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            cash_collected: sql`cash_collected + ${amount}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();
      }

      // The cash just collected is with the rep, not the till, until settleTrip — this only moves
      // the debt off the customer's receivable and into the same pooled bucket postVanTripSettlement
      // later clears against real cash.
      await this.deps.accountingPosting.postVanFieldCollection(
        trx,
        Number(insertedPayment.id),
        {
          amount,
          customerId: payload.customerId,
          branchId,
          locationId: vanLocId,
          paymentMethod: payload.paymentMethod || 'cash',
          transferReference: payload.transferReference,
          repId: Number(repId),
          repName: auditActor.repName,
        },
        systemAuth,
      );

      // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): one audit row per
      // field collection, in this same transaction — a rolled-back
      // collection leaves no audit trace, and a committed one always
      // has one. Replays return before this internal method runs, so
      // a retried collection writes no second row. The actor is the
      // collecting rep's linked login (resolved before the
      // transaction above); a rep with no linked login records
      // created_by null and is named in the details. The
      // function-check guards harnesses that pass a `{}` audit stub.
      if (this.deps.audit && typeof this.deps.audit.logWithExecutor === 'function') {
        await this.deps.audit.logWithExecutor(
          trx,
          'تحصيل ميداني',
          `حصّل المندوب ${auditActor.repName} (#${Number(repId)}) مبلغ ${amount} (${resolveFieldCollectionChannel(payload.paymentMethod)}) من العميل ${cust.name} (#${Number(payload.customerId)}) على الرحلة #${Number(payload.tripId)} — إيصال ${receiptNo}، الرصيد ${repPreviousBalance} ← ${repNewBalance}`,
          { userId: auditActor.userId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_COLLECTION },
        );
      }
    });

    if (replayResult) return replayResult;

    const advanceRadarFacts = advanceRadar as { advanceAmount: number; companyPreviousBalance: number } | null;
    if (advanceRadarFacts) {
      await this.deps.recordSuspicionEvent({
        tenantId,
        accountId,
        repId,
        tripId: payload.tripId,
        customerId: payload.customerId,
        customerName: cust.name,
        eventCode: AUDIT_EVENT_CODES.VAN_SUSPICION_CASH_COLLECTION_FLAG,
        wasBlocked: false,
        severity: 'medium',
        titleAr: 'تحصيل دفعة مقدمة فوق مديونية العميل',
        detailsAr: `حصّل المندوب مبلغ (${amount} ج.م) من العميل "${cust.name}" ومديونيته عند الشركة قبل التحصيل (${advanceRadarFacts.companyPreviousBalance} ج.م)، فاتسجلت زيادة (${advanceRadarFacts.advanceAmount} ج.م) رصيد دائن للعميل (له). التحصيل تم — التنبيه لمراجعة الإدارة.`,
        amountInvolved: advanceRadarFacts.advanceAmount,
        metadata: {
          kind: 'advance_collection',
          collectionAmount: amount,
          companyPreviousBalance: advanceRadarFacts.companyPreviousBalance,
          receiptNo,
        },
      });
    }
    return {
      ok: true,
      receiptNo,
      amount,
      customerName: cust.name,
      previousBalance: repPreviousBalance,
      newBalance: repNewBalance,
    };
  }

  private async retargetOfflineCollectionToOpenTrip(
    repId: number,
    tenantId: string,
    payload: {
      tripId: number;
      customerId: number;
      amount: number;
      paymentMethod?: string;
      transferReference?: string;
      notes?: string;
      clientTxId?: string;
      supervisorDuplicateOverride?: boolean;
    },
    offlineCreatedAt: Date,
  ): Promise<{ payload: any; trip: any } | null> {
    const openTrip = await this.anyDb
      .selectFrom('van_sales_trips as vt')
      .leftJoin('stock_locations as van', (join: any) =>
        join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
      )
      .select(['vt.id', 'vt.status', 'vt.settlement_status', 'vt.van_location_id', 'van.branch_id as vanBranchId'])
      .where('vt.tenant_id', '=', tenantId)
      .where('vt.rep_id', '=', repId)
      .where('vt.status', '=', 'open')
      .orderBy('vt.id', 'desc')
      .executeTakeFirst();
    if (!openTrip) return null;
    if (!payload.supervisorDuplicateOverride) {
      const channel = resolveFieldCollectionChannel(payload.paymentMethod as never);
      const windowStart = new Date(offlineCreatedAt.getTime() - 15 * 60 * 1000);
      const windowEnd = new Date(offlineCreatedAt.getTime() + 72 * 60 * 60 * 1000);
      const rows = await this.anyDb
        .selectFrom('customer_payments')
        .select(['id', 'note', 'created_at', 'transfer_reference'])
        .where('tenant_id', '=', tenantId)
        .where('customer_id', '=', payload.customerId)
        .where('amount', '=', payload.amount)
        .where('payment_channel', '=', channel)
        .where('created_at', '>=', windowStart)
        .where('created_at', '<=', windowEnd)
        .where((eb: any) => eb.or([eb('rep_id', '=', repId), eb('rep_id', 'is', null)]))
        .where((eb: any) => eb.or([eb('client_tx_id', 'is', null), eb('client_tx_id', '!=', payload.clientTxId)]))
        .where((eb: any) =>
          eb.or([eb('transfer_review_status', 'is', null), eb('transfer_review_status', '!=', 'rejected')]),
        )
        .execute();
      const consumedRows = await this.anyDb
        .selectFrom('van_quarantine_resolutions')
        .select(['matched_payment_id'])
        .where('tenant_id', '=', tenantId)
        .where('matched_payment_id', 'is not', null)
        .execute()
        .catch(() => []);
      const consumedIds = new Set<number>((consumedRows || []).map((r: any) => Number(r.matched_payment_id)));
      const sorted = [...(rows || [])].sort(
        (a: any, b: any) =>
          Math.abs(new Date(a.created_at).getTime() - offlineCreatedAt.getTime()) -
          Math.abs(new Date(b.created_at).getTime() - offlineCreatedAt.getTime()),
      );
      let manualTwin: any = null;
      for (const row of sorted) {
        if (consumedIds.has(Number(row.id))) continue;
        if (
          payload.transferReference &&
          row.transfer_reference &&
          String(row.transfer_reference) !== String(payload.transferReference)
        ) {
          continue;
        }
        const reversal = await this.anyDb
          .selectFrom('journal_entries')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('source_type', '=', 'van_field_collection_reversal')
          .where('source_id', '=', row.id)
          .executeTakeFirst()
          .catch(() => null);
        if (reversal) continue;
        manualTwin = row;
        break;
      }
      if (manualTwin) {
        const twinCust = await this.anyDb
          .selectFrom('customers')
          .select(['name'])
          .where('id', '=', payload.customerId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
          .catch(() => null);
        const custLabel = twinCust?.name ? ` للعميل «${twinCust.name}»` : '';
        const twinWhen = manualTwin.created_at
          ? ` بتاريخ ${new Date(manualTwin.created_at).toLocaleString('ar-EG-u-nu-latn', {
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
            })}`
          : '';
        throw new AppError(
          `يوجد تحصيل مسجل بالفعل${custLabel} بنفس المبلغ (${payload.amount}) بعد وقت التحصيل الأوفلاين${twinWhen} (${manualTwin.note || manualTwin.id}) — راجع البيانات واختر إن كانت نفس الدفعة أم دفعة ثانية حقيقية`,
          'OFFLINE_COLLECTION_POSSIBLE_DUPLICATE',
          409,
        );
      }
    }
    // No '#' before the trip numbers: receipt readers extract
    // the first #TOKEN from the note as the COL receipt number.
    const originNote = `تحصيل أوفلاين من رحلة مقفولة رقم ${payload.tripId} رُحّل على الرحلة المفتوحة رقم ${openTrip.id}`;
    return {
      trip: openTrip,
      payload: {
        ...payload,
        tripId: Number(openTrip.id),
        notes: payload.notes ? `${payload.notes} — ${originNote}` : originNote,
      },
    };
  }
}
