import { Kysely } from '../../../database/kysely';
import type { RepRouteGateResult } from '../../../common/utils/rep-route-gate';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { tenantBaseCurrency, currencyMoneyDigits } from '../../accounting/accounting-door';
import { fieldCollectionPaymentScope, resolveFieldCollectionChannel } from '../services/van-common.util';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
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
      return await this.getRecordFieldCollectionInternal()(repId, tenantId, accountId, payload);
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
   * COL-261229-OFF-0021 650 EGP): the offline copy of a collection
   * that was ALREADY recorded (same tenant/customer/amount/channel,
   * recorded at/after the offline instant, different clientTxId)
   * can never post — retargeting refuses 409 to stop a double — and
   * with no close path it blocked settlement forever. This closes
   * ONLY that proven-duplicate copy: supervisor secret + mandatory
   * reason, server-side duplicate proof re-checked here (never the
   * client's word), no payment/journal/balance/trip write at all,
   * one audit row keyed by clientTxId so a repeat call returns the
   * same recorded receipt without a second audit row. Without the
   * proof it refuses and the item stays quarantined.
   */
  async resolveQuarantinedDuplicateCollection(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      clientTxId: string;
      customerId: number;
      amount: number;
      paymentMethod?: string;
      offlineCreatedAt: string;
      supervisorPassword: string;
      reason: string;
    },
  ): Promise<{ ok: true; resolvedDuplicate: true; receiptNo: string; amount: number }> {
    const reason = String(payload.reason || '').trim();
    if (reason.length < 3) {
      throw new AppError(
        'سبب إغلاق العملية المحجورة إجباري — اكتب سبباً واضحاً قبل التأكيد',
        'QUARANTINE_RESOLVE_REASON_REQUIRED',
        400,
      );
    }
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError(
        'يرجى إدخال كلمة مرور المشرف لتأكيد إغلاق العملية المحجورة',
        'SUPERVISOR_PASSWORD_REQUIRED',
        400,
      );
    }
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
    const authorized = await authorizeManagerSecret(
      this.anyDb,
      {
        userId: 0,
        sessionId: 'driver-portal',
        username: `rep-${repId}`,
        role: 'cashier',
        permissions: [],
        tenantId,
        accountId,
      } as never,
      payload.supervisorPassword,
    );
    const channel = resolveFieldCollectionChannel(payload.paymentMethod as never);
    const recorded = await this.anyDb
      .selectFrom('customer_payments')
      .select(['id', 'note', 'amount'])
      .where('tenant_id', '=', tenantId)
      .where('customer_id', '=', payload.customerId)
      .where('amount', '=', amount)
      .where('payment_channel', '=', channel)
      .where('created_at', '>=', offlineCreatedAt)
      .where((eb: any) => eb.or([eb('client_tx_id', 'is', null), eb('client_tx_id', '!=', clientTxId)]))
      .orderBy('id', 'asc')
      .executeTakeFirst();
    if (!recorded) {
      throw new AppError(
        'لا يوجد تحصيل مسجل بالفعل لنفس العميل والمبلغ بعد وقت التحصيل الأوفلاين — لا يمكن إغلاق العملية، أعد المحاولة لترحيلها أو راجع الإدارة',
        'QUARANTINE_DUPLICATE_NOT_PROVEN',
        409,
      );
    }
    const receiptNo = String(recorded.note || '').match(/#([A-Z0-9-]+)/)?.[1] || `COL-${recorded.id}`;
    const audit = this.getAudit?.();
    if (audit && typeof audit.logWithExecutor === 'function') {
      await audit.logWithExecutor(
        this.anyDb,
        'إغلاق تحصيل أوفلاين محجور مكرر',
        `أُغلقت العملية الأوفلاين المحجورة ${clientTxId} للمندوب #${repId} بمبلغ ${amount} من العميل #${payload.customerId} لأنها مسجلة بالفعل بسند ${receiptNo} — لم يُرحَّل أي مبلغ جديد. السبب: ${reason}. الاعتماد: ${authorized.authorizedByName}`,
        { userId: authorized.authorizedById ?? null, tenantId, accountId },
        {
          eventCode: AUDIT_EVENT_CODES.VAN_FIELD_COLLECTION,
          idempotencyKey: `quarantine-dup-resolve:${tenantId}:${clientTxId}`,
        },
      );
    }
    return { ok: true, resolvedDuplicate: true, receiptNo, amount };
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
