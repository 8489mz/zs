import { Kysely } from '../../../database/kysely';
import type { RepRouteGateResult } from '../../../common/utils/rep-route-gate';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { tenantBaseCurrency, currencyMoneyDigits } from '../../accounting/accounting-door';
import { fieldCollectionPaymentScope, resolveFieldCollectionChannel } from '../services/van-common.util';
import { AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import { VanCollectionsAndSwapsService } from '../services/van-collections-and-swaps.service';
import {
  getTenantTimezone,
  todayTenantDate,
  tenantDayStartInstant,
  tenantDayEndInstant,
  formatTenantTime24,
} from '../../../common/utils/tenant-timezone.util';
import type {
  RecordFieldCollectionPayload,
  RecordFieldCollectionInternalPayload,
  ExecuteDamagedSwapPayload,
  ExecuteDamagedSwapResult,
} from './van-sales-types';

export class FieldCollectionService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly getCollectionsAndSwaps: () => VanCollectionsAndSwapsService,
    private readonly inFlightCollectionPromises: Map<string, Promise<any>>,
    private readonly recentCollectionsCache: Map<string, { result: any; timestamp: number }>,
    // Lazy getter for the FACADE's recordFieldCollectionInternal (resolved
    // at call time): specs mock that method on the facade instance after
    // construction, and the mock must win over this slice's own method.
    private readonly getRecordFieldCollectionInternal: () => (
      repId: number,
      tenantId: string,
      accountId: string,
      payload: RecordFieldCollectionInternalPayload,
    ) => Promise<{
      ok: boolean;
      receiptNo: string;
      amount: number;
      customerName: string;
      previousBalance: number;
      newBalance: number;
    }>,
    // Lazy audit getter (facade owns AuditService; spec harnesses swap
    // a capturing stub after construction).
    private readonly getAudit?: () => any,
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * Records a field debt collection from a customer in the street.
   */
  async recordFieldCollection(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: RecordFieldCollectionPayload,
  ): Promise<{
    ok: boolean;
    receiptNo: string;
    amount: number;
    customerName: string;
    previousBalance: number;
    newBalance: number;
  }> {
    const amount = Number(payload.amount || 0);
    if (amount <= 0) throw new AppError('المبلغ المحصل يجب أن يكون أكبر من صفر', 'INVALID_AMOUNT', 400);

    // Owner decision 2026-12-17: collection identity is
    // (tenant_id, client_tx_id) like sale/return/load — the key is
    // a real UUID per operation, so no trip segment in the key.
    const txKey = payload.clientTxId ? `${tenantId}:${payload.clientTxId}` : null;
    // INV-REP-FIELD-COLLECTION-DEDUP-KEYS (B3): the fingerprint must
    // include the payment channel — a cash collection then an
    // instapay collection of the same amount within 5s are two
    // different collections, not a retry. The channel resolves by the
    // same rule the posting uses (omitted method counts as cash), so
    // a true retry (same channel, same everything) still dedups.
    const fingerprintKey = `${tenantId}:${payload.tripId}:${repId}:${payload.customerId}:${amount}:${resolveFieldCollectionChannel(payload.paymentMethod)}`;

    // 1. In-flight Promise Deduplication: Await concurrent request and return its result
    if (txKey && this.inFlightCollectionPromises.has(txKey)) {
      return await this.inFlightCollectionPromises.get(txKey)!;
    }
    // A keyed submission dedups ONLY by (tenant_id, client_tx_id):
    // two equal collections with distinct keys are two collections,
    // so the fingerprint layers below apply to keyless calls only.
    if (!txKey && this.inFlightCollectionPromises.has(fingerprintKey)) {
      return await this.inFlightCollectionPromises.get(fingerprintKey)!;
    }

    // 2. Recent In-Memory Cache Deduplication (< 5 seconds for fingerprint, < 30s for txKey)
    const nowMs = Date.now();
    if (txKey && this.recentCollectionsCache.has(txKey)) {
      const entry = this.recentCollectionsCache.get(txKey)!;
      if (nowMs - entry.timestamp < 30000) return entry.result;
    }
    if (!txKey && this.recentCollectionsCache.has(fingerprintKey)) {
      const entry = this.recentCollectionsCache.get(fingerprintKey)!;
      if (nowMs - entry.timestamp < 5000) return entry.result;
    }

    // Register collection promise IMMEDIATELY (synchronously) before any await
    const colPromise = (async () => {
      // INV-REP-FIELD-COLLECTION-MONEY-PRECISION (M10/B6): REJECT — never
      // silently round — a collection amount that does not fit the
      // tenant's money digits, mirroring the general customer-payment
      // path (createCustomerPayment, INVALID_PAYMENT_AMOUNT). Rounding
      // would silently alter the cash the driver actually holds and
      // the amount the customer actually paid, while only the journal
      // rounds (postVanFieldCollection via toBookMoney) — so the
      // payment row, customer balance, trip totals and ledger would
      // disagree with the journal by fractions of a minor unit on
      // every collection. This runs FIRST inside the closure — before
      // the dedup reads and before recordFieldCollectionInternal — so
      // a refused amount writes nothing: no payment row, no balance
      // change, no JE, no trip total. It stays inside the closure
      // (rather than above the promise registration) so concurrent
      // identical requests still register synchronously and dedup.
      const baseCurrency = await tenantBaseCurrency(this.anyDb, tenantId);
      const moneyDigits = currencyMoneyDigits(baseCurrency);
      const scale = 10 ** moneyDigits;
      if (Math.abs(amount * scale - Math.round(amount * scale)) > 0.000001) {
        throw new AppError(
          `Field collection amount must have at most ${moneyDigits} decimal places for the tenant currency (${baseCurrency})`,
          'INVALID_PAYMENT_AMOUNT',
          400,
        );
      }

      // 3. Database Idempotency Check via client_tx_id, falling back to
      // the legacy [tx:clientTxId] note tag for rows written before
      // migration 2040000000268 (whose backfill could not parse a tag).
      if (payload.clientTxId) {
        // INV-REP-FIELD-COLLECTION-DEDUP-KEYS: the client_tx_id
        // lookup is scoped by (tenant_id, client_tx_id) only,
        // unified with sale/return/load (owner decision 2026-12-17,
        // superseding the B8 trip scope; the client key is a real
        // UUID per operation, so a retry on any trip replays the
        // one original collection). The legacy note-tag fallback
        // is scoped the same way.
        const existingByColumn = await this.anyDb
          .selectFrom('customer_payments')
          .select(['id', 'amount', 'note', 'customer_id', 'van_trip_id'])
          .where('tenant_id', '=', tenantId)
          .where('client_tx_id', '=', payload.clientTxId)
          .executeTakeFirst();
        const existingPayment =
          existingByColumn ??
          (await this.anyDb
            .selectFrom('customer_payments')
            .select(['id', 'amount', 'note', 'customer_id', 'van_trip_id'])
            .where('tenant_id', '=', tenantId)
            .where('note', 'like', `%[tx:${payload.clientTxId}]%`)
            .executeTakeFirst());

        if (existingPayment) {
          // INV-REP-FIELD-COLLECTION-DEDUP-KEYS (B7): a dedup replay
          // returns the REAL balances, not 0/0. newBalance is the
          // customer's current balance (re-read here, after the
          // original collection posted); previousBalance is that
          // balance plus the stored payment amount — the balance just
          // before this collection, the same figure the receipt
          // screen derives as newBalance + amount. Exact when no
          // later collection intervened; always a real current
          // balance, never 0/0.
          const cust = await this.anyDb
            .selectFrom('customers')
            .select(['name', 'balance'])
            .where('id', '=', existingPayment.customer_id ?? payload.customerId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          const currentBalance = Number(cust?.balance || 0);
          const paidAmount = Number(existingPayment.amount);
          return {
            ok: true,
            receiptNo: existingPayment.note?.match(/#([A-Z0-9-]+)/)?.[1] || 'COL-SYNCED',
            amount: paidAmount,
            customerName: cust?.name || 'العميل',
            previousBalance: currentBalance + paidAmount,
            newBalance: currentBalance,
          };
        }

        // INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION: if this offline
        // clientTxId was already closed as a duplicate on the server,
        // a later retry (e.g. phone lost the 200 OK) returns its
        // linked receipt idempotently with no new money or 409 loop.
        if (payload.offlineCreatedAt) {
          let closedDup: any = null;
          try {
            closedDup = await this.anyDb
              .selectFrom('van_quarantine_resolutions')
              .select(['matched_receipt_no', 'amount', 'customer_id', 'resolution'])
              .where('tenant_id', '=', tenantId)
              .where('client_tx_id', '=', payload.clientTxId)
              .where('resolution', '=', 'closed_duplicate')
              .executeTakeFirst();
          } catch {
            closedDup = null;
          }
          if (closedDup) {
            const cust = await this.anyDb
              .selectFrom('customers')
              .select(['name', 'balance'])
              .where('id', '=', closedDup.customer_id ?? payload.customerId)
              .where('tenant_id', '=', tenantId)
              .executeTakeFirst();
            const currentBalance = Number(cust?.balance || 0);
            return {
              ok: true,
              receiptNo: String(closedDup.matched_receipt_no || 'COL-SYNCED'),
              amount: Number(closedDup.amount || amount),
              customerName: cust?.name || 'العميل',
              previousBalance: currentBalance,
              newBalance: currentBalance,
            };
          }
        }
      }

      // 4. Database Rapid-Fire Duplicate Check (within last 4 seconds for
      // the same trip, rep, customer, channel, and amount). The pre-0268
      // check matched customer + amount only, so a second legitimate
      // collection — another trip, another rep, another channel — inside
      // the window was swallowed and reported as the first collection.
      // Keyed: skip the twin check entirely (identity is the key).
      let recentDbPayment: any = null;
      if (!payload.clientTxId) {
        const twinScope = fieldCollectionPaymentScope({
          tripId: payload.tripId,
          repId,
          paymentMethod: payload.paymentMethod,
          clientTxId: payload.clientTxId,
        });
        const fourSecondsAgo = new Date(Date.now() - 4000);
        recentDbPayment = await this.anyDb
          .selectFrom('customer_payments')
          .select(['id', 'amount', 'note'])
          .where('tenant_id', '=', tenantId)
          .where('customer_id', '=', payload.customerId)
          .where('van_trip_id', '=', twinScope.van_trip_id)
          .where('rep_id', '=', twinScope.rep_id)
          .where('payment_channel', '=', twinScope.payment_channel)
          .where('amount', '=', amount)
          .where('created_at', '>=', fourSecondsAgo)
          .orderBy('id', 'desc')
          .executeTakeFirst();
      }
      if (recentDbPayment) {
        // INV-REP-FIELD-COLLECTION-DEDUP-KEYS (B7): same real-balance
        // replay as the clientTxId branch above — the stored twin's
        // amount plus the customer's current balance.
        const cust = await this.anyDb
          .selectFrom('customers')
          .select(['name', 'balance'])
          .where('id', '=', payload.customerId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const currentBalance = Number(cust?.balance || 0);
        const paidAmount = Number(recentDbPayment.amount);
        return {
          ok: true,
          receiptNo: recentDbPayment.note?.match(/#([A-Z0-9-]+)/)?.[1] || 'COL-SYNCED',
          amount: paidAmount,
          customerName: cust?.name || 'العميل',
          previousBalance: currentBalance + paidAmount,
          newBalance: currentBalance,
        };
      }

      // 4b. INV-VAN-DUPLICATE-COLLECTION-WARNING: a second field
      // collection for the SAME customer and SAME amount on the
      // SAME tenant day (the live duplicate: 500 + 500 nine minutes
      // apart, each a separate manual entry the dedup layers above
      // correctly treat as two collections) must be confirmed by
      // the rep before it posts — warn, never hard-block: a real
      // second payment of the same amount stays one tap away.
      // Reversed originals do not warn (the money was undone).
      // Offline sync is exempt: nobody is present to confirm at
      // replay time, and refusing would poison the outbox queue.
      if (!payload.confirmDuplicateCollection && !payload.offlineCreatedAt) {
        const timezone = await getTenantTimezone(this.anyDb, tenantId);
        const dayKey = todayTenantDate(timezone);
        const candidates = await this.anyDb
          .selectFrom('customer_payments')
          .select(['id', 'amount', 'note', 'created_at'])
          .where('tenant_id', '=', tenantId)
          .where('customer_id', '=', payload.customerId)
          .where('amount', '=', amount)
          .where('payment_channel', '=', resolveFieldCollectionChannel(payload.paymentMethod))
          .where('van_trip_id', 'is not', null)
          .where('created_at', '>=', tenantDayStartInstant(dayKey, timezone))
          .where('created_at', '<=', tenantDayEndInstant(dayKey, timezone))
          .orderBy('id', 'desc')
          .execute();
        let duplicate: any = null;
        for (const candidate of candidates || []) {
          const reversal = await this.anyDb
            .selectFrom('journal_entries')
            .select(['id'])
            .where('tenant_id', '=', tenantId)
            .where('source_type', '=', 'van_field_collection_reversal')
            .where('source_id', '=', candidate.id)
            .executeTakeFirst();
          if (!reversal) {
            duplicate = candidate;
            break;
          }
        }
        if (duplicate) {
          const receiptNo = String(duplicate.note || '').match(/#([A-Z0-9-]+)/)?.[1];
          const at = duplicate.created_at
            ? formatTenantTime24(timezone, new Date(duplicate.created_at)).slice(0, 5)
            : null;
          throw new AppError(
            `تم تسجيل تحصيل بالمبلغ نفسه (${amount}) لهذا العميل اليوم${at ? ` الساعة ${at}` : ''}${receiptNo ? ` بموجب إيصال ${receiptNo}` : ''}. إذا كانت هذه دفعة إضافية مستقلة، يرجى تأكيد التسجيل.`,
            'VAN_DUPLICATE_COLLECTION_TODAY',
            409,
          );
        }
      }

      // 5. Execute internal collection — through the facade method (see
      // ctor): a spec mock on the facade instance must intercept this call.
      const res = await this.getRecordFieldCollectionInternal()(repId, tenantId, accountId, payload);
      if (payload.clientTxId && payload.offlineCreatedAt) {
        try {
          await this.anyDb
            .updateTable('van_quarantine_resolutions')
            .set({ status: 'synced_recovered', matched_receipt_no: res?.receiptNo || null })
            .where('tenant_id', '=', tenantId)
            .where('client_tx_id', '=', payload.clientTxId)
            .where('status', '=', 'quarantined_open')
            .execute();
        } catch {
          // Non-blocking cleanup for minimal test schemas.
        }
      }
      return res;
    })();

    if (txKey) this.inFlightCollectionPromises.set(txKey, colPromise);
    if (!txKey) this.inFlightCollectionPromises.set(fingerprintKey, colPromise);

    try {
      const result = await colPromise;
      const ts = Date.now();
      if (txKey) this.recentCollectionsCache.set(txKey, { result, timestamp: ts });
      if (!txKey) this.recentCollectionsCache.set(fingerprintKey, { result, timestamp: ts });

      if (this.recentCollectionsCache.size > 200) {
        const threshold = ts - 60000;
        for (const [k, v] of this.recentCollectionsCache.entries()) {
          if (v.timestamp < threshold) this.recentCollectionsCache.delete(k);
        }
      }
      return result;
    } finally {
      if (txKey) this.inFlightCollectionPromises.delete(txKey);
      if (!txKey) this.inFlightCollectionPromises.delete(fingerprintKey);
    }
  }

  /**
   * INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION (2026-12-30, live Emad
   * COL-261229-OFF-0021 650 EGP; Neon review same day): a quarantined
   * offline collection whose twin may already be recorded gets TWO
   * supervisor paths, never a trap: (a) close as duplicate — no new
   * money; (b) post as a genuine second payment. Both need a NAMED
   * manager account password (shared PIN refused), a mandatory
   * reason, and one van_quarantine_resolutions row
   * (UNIQUE tenant+clientTxId, UNIQUE tenant+matchedPaymentId) so
   * replays return the same receipt. Matching re-verifies in the
   * transaction: same tenant/customer/amount/channel, same rep or
   * office (rep_id null, never another rep), recorded within
   * offline-15m..+72h, reversed and transfer-rejected twins
   * excluded, transfer_reference compared when supplied; candidates
   * ordered nearest first with their time difference. The close
   * path is exempt from the 7-day offline limit (it posts nothing).
   */
  async resolveQuarantinedDuplicateCollection(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      clientTxId: string;
      offlineDocNo?: string;
      tripId?: number;
      customerId: number;
      amount: number;
      paymentMethod?: string;
      transferReference?: string;
      offlineCreatedAt: string;
      supervisorPassword?: string;
      reason?: string;
      mode?: 'close_duplicate' | 'post_second';
      matchedPaymentId?: number;
    },
  ): Promise<{
    ok: true;
    resolvedDuplicate: boolean;
    postedSecond: boolean;
    receiptNo: string;
    amount: number;
    candidates: Array<{ paymentId: number; receiptNo: string; minutesFromOffline: number }>;
  }> {
    // Owner decision 2026-12-30: NO supervisor/PIN before
    // settlement — the rep declares and closes immediately, admin
    // reviews after (pending_admin_review). Reason defaults to the
    // declaration text when the rep does not type one.
    const reason =
      String(payload.reason || '').trim() ||
      (payload.mode === 'post_second' ? 'إقرار المندوب: دفعة ثانية حقيقية' : 'إقرار المندوب: نفس الدفعة المسجلة');
    const clientTxId = String(payload.clientTxId || '').trim();
    const amount = Number(payload.amount || 0);
    const offlineCreatedAt = new Date(String(payload.offlineCreatedAt || ''));
    if (!clientTxId || !(amount > 0) || Number.isNaN(offlineCreatedAt.getTime())) {
      throw new AppError(
        'بيانات العملية المحجورة غير مكتملة — حدّث الصفحة وحاول مرة أخرى',
        'QUARANTINE_RESOLVE_INVALID',
        400,
      );
    }
    const authorized = { authorizedById: undefined as number | undefined, authorizedByName: `إقرار المندوب #${repId}` };
    const mode = payload.mode === 'post_second' ? 'post_second' : 'close_duplicate';
    const channel = resolveFieldCollectionChannel(payload.paymentMethod as never);

    // Idempotent replay: a prior resolved decision returns its receipt
    // (an open quarantine report is NOT a completed resolution).
    const prior = await this.anyDb
      .selectFrom('van_quarantine_resolutions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('client_tx_id', '=', clientTxId)
      .where('status', '!=', 'quarantined_open')
      .executeTakeFirst()
      .catch(() => null);
    if (prior) {
      return {
        ok: true,
        resolvedDuplicate: prior.resolution === 'closed_duplicate',
        postedSecond: prior.resolution === 'posted_second',
        receiptNo: String(prior.matched_receipt_no || ''),
        amount,
        candidates: [],
      };
    }

    if (mode === 'post_second') {
      // Genuine second payment: post today on the rep's open trip
      // through the one collection logic, twin guard overridden by
      // the named-manager decision recorded below.
      const posted = await this.getRecordFieldCollectionInternal()(repId, tenantId, accountId, {
        tripId: Number(payload.tripId || 0),
        customerId: payload.customerId,
        amount,
        paymentMethod: payload.paymentMethod as never,
        transferReference: payload.transferReference,
        clientTxId,
        offlineCreatedAt: payload.offlineCreatedAt,
        notes: `تحصيل أوفلاين محجور ${payload.offlineDocNo || clientTxId} رُحّل كدفعة ثانية حقيقية بإقرار المندوب للمراجعة الإدارية — ${reason}`,
        supervisorDuplicateOverride: true,
      } as never);
      const payment = await this.anyDb
        .selectFrom('customer_payments')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('client_tx_id', '=', clientTxId)
        .executeTakeFirst();
      await this.recordQuarantineResolution(tenantId, accountId, repId, payload, {
        resolution: 'posted_second',
        matchedPaymentId: payment?.id ? Number(payment.id) : null,
        matchedReceiptNo: posted.receiptNo,
        authorized,
        reason,
        channel,
      });
      return {
        ok: true,
        resolvedDuplicate: false,
        postedSecond: true,
        receiptNo: posted.receiptNo,
        amount,
        candidates: [],
      };
    }

    return await this.anyDb.transaction().execute(async (trx: any) => {
      const windowStart = new Date(offlineCreatedAt.getTime() - 15 * 60 * 1000);
      const windowEnd = new Date(offlineCreatedAt.getTime() + 72 * 60 * 60 * 1000);
      const rows = await trx
        .selectFrom('customer_payments')
        .select(['id', 'note', 'amount', 'rep_id', 'created_at', 'transfer_reference', 'transfer_review_status'])
        .where('tenant_id', '=', tenantId)
        .where('customer_id', '=', payload.customerId)
        .where('amount', '=', amount)
        .where('payment_channel', '=', channel)
        .where('created_at', '>=', windowStart)
        .where('created_at', '<=', windowEnd)
        .where((eb: any) => eb.or([eb('rep_id', '=', repId), eb('rep_id', 'is', null)]))
        .where((eb: any) => eb.or([eb('client_tx_id', 'is', null), eb('client_tx_id', '!=', clientTxId)]))
        .where((eb: any) =>
          eb.or([eb('transfer_review_status', 'is', null), eb('transfer_review_status', '!=', 'rejected')]),
        )
        .forUpdate()
        .execute();
      const consumedRows = await trx
        .selectFrom('van_quarantine_resolutions')
        .select(['matched_payment_id'])
        .where('tenant_id', '=', tenantId)
        .where('matched_payment_id', 'is not', null)
        .execute();
      const consumedPaymentIds = new Set<number>((consumedRows || []).map((r: any) => Number(r.matched_payment_id)));
      const candidates: Array<{ paymentId: number; receiptNo: string; minutesFromOffline: number; row: any }> = [];
      for (const row of rows || []) {
        if (consumedPaymentIds.has(Number(row.id))) continue;
        if (
          payload.transferReference &&
          row.transfer_reference &&
          String(row.transfer_reference) !== String(payload.transferReference)
        ) {
          continue;
        }
        const reversal = await trx
          .selectFrom('journal_entries')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('source_type', '=', 'van_field_collection_reversal')
          .where('source_id', '=', row.id)
          .executeTakeFirst();
        if (reversal) continue;
        candidates.push({
          paymentId: Number(row.id),
          receiptNo: String(row.note || '').match(/#([A-Z0-9-]+)/)?.[1] || `COL-${row.id}`,
          minutesFromOffline: Math.round((new Date(row.created_at).getTime() - offlineCreatedAt.getTime()) / 60000),
          row,
        });
      }
      candidates.sort((a, b) => Math.abs(a.minutesFromOffline) - Math.abs(b.minutesFromOffline));
      const chosen = payload.matchedPaymentId
        ? candidates.find((c) => c.paymentId === Number(payload.matchedPaymentId))
        : candidates[0];
      if (!chosen) {
        throw new AppError(
          'لا يوجد تحصيل مسجل بالفعل لنفس العميل والمبلغ والقناة في نافذة وقت التحصيل الأوفلاين — لا يمكن إغلاق العملية كمكررة، أعد المحاولة لترحيلها أو اختر «لا، دي دفعة تانية حقيقية»',
          'QUARANTINE_DUPLICATE_NOT_PROVEN',
          409,
        );
      }
      await this.recordQuarantineResolution(tenantId, accountId, repId, payload, {
        resolution: 'closed_duplicate',
        matchedPaymentId: chosen.paymentId,
        matchedReceiptNo: chosen.receiptNo,
        authorized,
        reason,
        channel,
        trx,
      });
      return {
        ok: true as const,
        resolvedDuplicate: true,
        postedSecond: false,
        receiptNo: chosen.receiptNo,
        amount,
        candidates: candidates.map(({ paymentId, receiptNo, minutesFromOffline }) => ({
          paymentId,
          receiptNo,
          minutesFromOffline,
        })),
      };
    });
  }

  private async recordQuarantineResolution(
    tenantId: string,
    accountId: string,
    repId: number,
    payload: { clientTxId: string; offlineDocNo?: string; customerId: number; amount: number },
    outcome: {
      resolution: 'closed_duplicate' | 'posted_second';
      matchedPaymentId: number | null;
      matchedReceiptNo: string;
      authorized: { authorizedById?: number; authorizedByName: string };
      reason: string;
      channel: string;
      trx?: any;
    },
  ): Promise<void> {
    const db = outcome.trx ?? this.anyDb;
    try {
      const existingOpen = await db
        .selectFrom('van_quarantine_resolutions')
        .select(['id', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('client_tx_id', '=', payload.clientTxId)
        .executeTakeFirst();
      if (existingOpen && existingOpen.status === 'quarantined_open') {
        await db
          .updateTable('van_quarantine_resolutions')
          .set({
            offline_doc_no: payload.offlineDocNo || null,
            rep_id: repId,
            customer_id: payload.customerId,
            amount: payload.amount,
            payment_channel: outcome.channel,
            resolution: outcome.resolution,
            matched_payment_id: outcome.matchedPaymentId,
            matched_receipt_no: outcome.matchedReceiptNo,
            reason: outcome.reason,
            authorized_by_id: outcome.authorized.authorizedById ?? null,
            authorized_by_name: outcome.authorized.authorizedByName,
            status: 'pending_admin_review',
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', existingOpen.id)
          .execute();
      } else {
        await db
          .insertInto('van_quarantine_resolutions')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            client_tx_id: payload.clientTxId,
            offline_doc_no: payload.offlineDocNo || null,
            rep_id: repId,
            customer_id: payload.customerId,
            amount: payload.amount,
            payment_channel: outcome.channel,
            resolution: outcome.resolution,
            matched_payment_id: outcome.matchedPaymentId,
            matched_receipt_no: outcome.matchedReceiptNo,
            reason: outcome.reason,
            authorized_by_id: outcome.authorized.authorizedById ?? null,
            authorized_by_name: outcome.authorized.authorizedByName,
            status: 'pending_admin_review',
          })
          .onConflict((oc: any) => oc.columns(['tenant_id', 'client_tx_id']).doNothing())
          .execute();
      }
    } catch (err: any) {
      if (err?.code === '23505') {
        throw new AppError(
          'السند المسجل استُخدم بالفعل لإغلاق عملية محجورة أخرى — لا يمكن إغلاق عمليتين بنفس السند',
          'QUARANTINE_DUPLICATE_ALREADY_MATCHED',
          409,
        );
      }
      throw err;
    }
    const audit = this.getAudit?.();
    if (audit && typeof audit.logWithExecutor === 'function') {
      await audit.logWithExecutor(
        db,
        outcome.resolution === 'closed_duplicate' ? 'إغلاق تحصيل أوفلاين محجور مكرر' : 'ترحيل تحصيل محجور كدفعة ثانية',
        `العملية الأوفلاين المحجورة ${payload.offlineDocNo || payload.clientTxId} للمندوب #${repId} بمبلغ ${payload.amount} من العميل #${payload.customerId}: ${
          outcome.resolution === 'closed_duplicate'
            ? `أُغلقت لأنها مسجلة بالفعل بسند ${outcome.matchedReceiptNo} — لم يُرحَّل أي مبلغ جديد`
            : `رُحّلت كدفعة ثانية حقيقية بسند ${outcome.matchedReceiptNo}`
        }. السبب: ${outcome.reason}. الاعتماد: ${outcome.authorized.authorizedByName}`,
        { userId: outcome.authorized.authorizedById ?? null, tenantId, accountId },
        {
          eventCode: AUDIT_EVENT_CODES.VAN_FIELD_COLLECTION,
          idempotencyKey: `quarantine-dup-resolve:${tenantId}:${payload.clientTxId}`,
        },
      );
    }
  }

  /** Admin review queue: live quarantined items on rep phones + rep declarations awaiting decision. */
  async listQuarantineResolutions(tenantId: string, status?: string) {
    let query = this.anyDb
      .selectFrom('van_quarantine_resolutions as qr')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'qr.customer_id').onRef('c.tenant_id', '=', 'qr.tenant_id'),
      )
      .leftJoin('delivery_representatives as r', (join: any) =>
        join.onRef('r.id', '=', 'qr.rep_id').onRef('r.tenant_id', '=', 'qr.tenant_id'),
      )
      .select([
        'qr.id',
        'qr.client_tx_id as clientTxId',
        'qr.offline_doc_no as offlineDocNo',
        'qr.rep_id as repId',
        'r.name as repName',
        'qr.customer_id as customerId',
        'c.name as customerName',
        'qr.amount',
        'qr.payment_channel as paymentChannel',
        'qr.resolution',
        'qr.matched_payment_id as matchedPaymentId',
        'qr.matched_receipt_no as matchedReceiptNo',
        'qr.reason',
        'qr.status',
        'qr.created_at as createdAt',
      ])
      .where('qr.tenant_id', '=', tenantId);
    if (status) {
      query = query.where('qr.status', '=', status);
    } else {
      query = query.where('qr.status', 'in', ['quarantined_open', 'pending_admin_review']);
    }
    const rows = await query
      .orderBy('qr.id', 'desc')
      .execute()
      .catch(() => []);
    return { ok: true, resolutions: rows };
  }

  /**
   * Admin decision on a rep declaration. Confirm closes it.
   * Reject (close_duplicate only) charges the amount to the rep as
   * a cash-shortage claim through the existing financial-ledger
   * mechanism; the declaration row stays for audit.
   */
  async decideQuarantineResolution(
    tenantId: string,
    accountId: string,
    id: number,
    decision: 'confirm' | 'reject',
    reason: string,
    auth: { userId: number; username?: string },
  ) {
    return await this.anyDb.transaction().execute(async (trx: any) => {
      const row = await trx
        .selectFrom('van_quarantine_resolutions')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new AppError('قرار العملية المحجورة غير موجود', 'QUARANTINE_RESOLUTION_NOT_FOUND', 404);
      if (row.status !== 'pending_admin_review') {
        return { ok: true, status: row.status, alreadyDecided: true };
      }
      const status = decision === 'confirm' ? 'confirmed' : 'rejected';
      await trx
        .updateTable('van_quarantine_resolutions')
        .set({
          status,
          reviewed_by_id: auth.userId,
          reviewed_at: new Date(),
          review_reason: String(reason || '').trim() || null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
      let shortageItemId: number | null = null;
      if (decision === 'reject' && row.resolution === 'closed_duplicate' && row.rep_id) {
        const rejectTxKey = `quarantine-reject:${row.client_tx_id}`;
        const existingShortage = await trx
          .selectFrom('van_rep_financial_settlements')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('client_tx_id', '=', rejectTxKey)
          .executeTakeFirst();
        if (existingShortage?.id) {
          shortageItemId = Number(existingShortage.id);
        } else {
          const inserted = await trx
            .insertInto('van_rep_financial_settlements')
            .values({
              tenant_id: tenantId,
              account_id: accountId,
              rep_id: Number(row.rep_id),
              entry_type: 'cash_shortage',
              amount: Number(row.amount),
              status: 'pending',
              notes: `رفض إقرار إغلاق تحصيل محجور ${row.offline_doc_no || row.client_tx_id} — المبلغ مطالبة عجز على المندوب. ${String(reason || '').trim()}`,
              client_tx_id: rejectTxKey,
            })
            .returning(['id'])
            .executeTakeFirst();
          shortageItemId = inserted?.id ? Number(inserted.id) : null;
        }
      }
      const audit = this.getAudit?.();
      if (audit && typeof audit.logWithExecutor === 'function') {
        await audit.logWithExecutor(
          trx,
          decision === 'confirm' ? 'اعتماد إقرار عملية محجورة' : 'رفض إقرار عملية محجورة',
          `العملية ${row.offline_doc_no || row.client_tx_id} بمبلغ ${row.amount} للمندوب #${row.rep_id}: ${
            decision === 'confirm' ? 'اعتُمد الإقرار وأُغلقت' : 'رُفض الإقرار وتحوّل المبلغ لمطالبة عجز على المندوب'
          }. ${String(reason || '').trim()}`,
          { userId: auth.userId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_COLLECTION },
        );
      }
      return { ok: true, status, shortageItemId };
    });
  }

  async recordFieldCollectionInternal(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: RecordFieldCollectionInternalPayload,
  ) {
    return this.getCollectionsAndSwaps().recordFieldCollectionInternal(repId, tenantId, accountId, payload);
  }

  async submitDamagedSwap(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: ExecuteDamagedSwapPayload,
  ): Promise<ExecuteDamagedSwapResult> {
    return this.getCollectionsAndSwaps().submitDamagedSwap(repId, tenantId, accountId, payload);
  }

  async approveDamagedSwap(
    tenantId: string,
    accountId: string,
    swapId: number,
    approvedByUserId: number,
  ): Promise<ExecuteDamagedSwapResult> {
    return this.getCollectionsAndSwaps().approveDamagedSwap(tenantId, accountId, swapId, approvedByUserId);
  }

  async rejectDamagedSwap(
    tenantId: string,
    swapId: number,
    rejectionReason: string,
    rejectedByUserId: number,
  ): Promise<{ ok: boolean; swapId: number; status: 'rejected' }> {
    return this.getCollectionsAndSwaps().rejectDamagedSwap(tenantId, swapId, rejectionReason, rejectedByUserId);
  }

  async listDamagedSwaps(
    tenantId: string,
    filters: { status?: string; repId?: number; tripId?: number; customerId?: number } = {},
  ) {
    return this.getCollectionsAndSwaps().listDamagedSwaps(tenantId, filters);
  }

  /**
   * Lists all damaged goods swaps performed on a trip.
   */
  async assertTripOwnedByRep(tenantId: string, tripId: number, repId: number): Promise<void> {
    return this.getCollectionsAndSwaps().assertTripOwnedByRep(tenantId, tripId, repId);
  }

  async listRepServedCustomerIds(tenantId: string, repId: number): Promise<Set<number>> {
    return this.getCollectionsAndSwaps().listRepServedCustomerIds(tenantId, repId);
  }

  async listCustomerServingRepIds(tenantId: string, customerId: number): Promise<Set<number>> {
    return this.getCollectionsAndSwaps().listCustomerServingRepIds(tenantId, customerId);
  }

  async assertRepRouteForSale(tenantId: string, repId: number, customerId: number): Promise<RepRouteGateResult> {
    return this.getCollectionsAndSwaps().assertRepRouteForSale(tenantId, repId, customerId);
  }

  async assertRepServedCustomer(tenantId: string, repId: number, customerId: number): Promise<void> {
    return this.getCollectionsAndSwaps().assertRepServedCustomer(tenantId, repId, customerId);
  }

  async listTripDamagedSwaps(tenantId: string, tripId: number, repId?: number) {
    return this.getCollectionsAndSwaps().listTripDamagedSwaps(tenantId, tripId, repId);
  }
}
