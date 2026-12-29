import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../../../database/kysely';
import { KYSELY_DB } from '../../../../database/database.constants';
import { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { AuditService } from '../../../../core/audit/audit.service';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { OwnerAlertPort } from '../../../../common/utils/owner-alert.port';
import {
  AccountingPostingService,
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
} from '../../../accounting/accounting-door';
import {
  normalizeTransferReference,
  validateTransferCorrectionInputs,
} from '../../engines/van-shortage-correction.engine';

export interface CorrectShortageAsTransferInput {
  amount: number;
  transferChannel: 'instapay' | 'wallet' | 'bank_transfer' | 'owner_personal' | 'clearing';
  transferReference: string;
  transferDate?: string | null;
  targetAccountId?: number | null;
  linkedCustomerPaymentId?: number | null;
  linkedSaleId?: number | null;
  linkedCustomerId?: number | null;
  evidenceUrl?: string | null;
  evidenceBase64?: string | null;
  evidenceFilename?: string | null;
  evidenceMimeType?: string | null;
  evidenceSha256?: string | null;
  allowDuplicateEvidenceWithReason?: boolean;
  priorYearCreditAccountCode?: '7100' | '3200' | null;
  reason: string;
}

@Injectable()
export class VanShortageCorrectionService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly accountingPosting: AccountingPostingService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly ownerAlerts?: OwnerAlertPort,
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  private async readNumberSetting(trx: any, tenantId: string, key: string, fallback: number): Promise<number> {
    const row = await trx
      .selectFrom('settings')
      .select(['value'])
      .where('tenant_id', '=', tenantId)
      .where('key', '=', key)
      .executeTakeFirst()
      .catch(() => null);
    if (!row || row.value === undefined || row.value === null || String(row.value).trim() === '') {
      return fallback;
    }
    const parsed = Number(row.value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }

  /**
   * Marks a pending shortage as "under_review" so supervisors can pause
   * investigation while keeping the custody balance on 1160 rather than
   * prematurely writing it off to 7200.
   */
  async markShortageUnderReview(
    tenantId: string,
    accountId: string,
    settlementItemId: number,
    payload: { notes: string },
    auth: AuthContext,
  ) {
    const notes = String(payload.notes || '').trim();
    if (notes.length < 4) {
      throw new AppError('يرجى كتابة سبب تعليق العجز للمراجعة (4 أحرف على الأقل)', 'UNDER_REVIEW_NOTES_REQUIRED', 400);
    }
    return this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      const item = await trxAny
        .selectFrom('van_rep_financial_settlements')
        .selectAll()
        .where('id', '=', settlementItemId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!item) {
        throw new AppError('بند العجز غير موجود', 'SETTLEMENT_NOT_FOUND', 404);
      }
      if (!['pending', 'under_review'].includes(String(item.status || ''))) {
        throw new AppError(
          'يمكن تعليق بنود العجز المفتوحة فقط للمراجعة — هذا البند تمت تسويته أو إعفاؤه بالفعل',
          'INVALID_STATUS_FOR_UNDER_REVIEW',
          409,
        );
      }
      const nextNotes = `${item.notes ? `${item.notes} | ` : ''}تعليق للمراجعة: ${notes}`;
      await trxAny
        .updateTable('van_rep_financial_settlements')
        .set({
          status: 'under_review',
          under_review_at: sql`NOW()`,
          under_review_notes: notes,
          notes: nextNotes,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', settlementItemId)
        .where('tenant_id', '=', tenantId)
        .execute();

      if (this.audit) {
        await this.audit.logWithExecutor(
          trxAny,
          'تعليق عجز مندوب للمراجعة',
          `تم تعليق بند عجز #${settlementItemId} (رحلة #${item.trip_id || '-'}) للمراجعة على عهدة 1160 — السبب: ${notes}`,
          auth,
          { eventCode: 'REP_SHORTAGE_MARKED_UNDER_REVIEW' },
        );
      }

      return { ok: true, id: settlementItemId, status: 'under_review', notes };
    });
  }

  /**
   * Governed, non-destructive transfer correction flow for a rep shortage item
   * (supports pending, under_review, waived, partially_resolved, and pushed_to_payroll):
   * - Never deletes or backdates any historical journal entry or payment row.
   * - Prevents transfer-reference reuse across van_shortage_resolutions, sales, and customer_payments.
   * - Checks SHA-256 evidence fingerprint duplication.
   * - If the item was waived with a posted JE, atomically posts a linked waiver reversal
   *   (respecting open vs closed fiscal year) AND a verified-transfer settlement JE + matching
   *   treasury row (when targeting a bank/wallet account) in ONE database transaction.
   * - If the item was pushed to payroll, cancels pending unposted payroll deduction automatically
   *   (or creates a clear rep credit if payroll already deducted it).
   */
  async correctShortageAsTransfer(
    tenantId: string,
    accountId: string,
    settlementItemId: number,
    payload: CorrectShortageAsTransferInput,
    auth: AuthContext,
  ) {
    const actorUserId = auth.userId && Number(auth.userId) > 0 ? Number(auth.userId) : null;

    // Derive deterministic SHA-256 hash when inline evidence data/URL is provided.
    const rawEvidence = String(payload.evidenceUrl || payload.evidenceBase64 || '').trim();
    const evidenceSha256 =
      String(payload.evidenceSha256 || '').trim() ||
      (rawEvidence ? createHash('sha256').update(rawEvidence).digest('hex') : null);

    return this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      const digits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
      const r = (v: unknown) => roundMoney(Number(v || 0), digits);
      const tolerance = 10 ** -digits;

      // 1. Lock the shortage settlement row.
      const item = await trxAny
        .selectFrom('van_rep_financial_settlements')
        .selectAll()
        .where('id', '=', settlementItemId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!item) {
        throw new AppError('بند العجز غير موجود', 'SETTLEMENT_NOT_FOUND', 404);
      }

      const entryType = String(item.entry_type || '');
      if (!['cash_shortage', 'stock_shortage'].includes(entryType)) {
        throw new AppError(
          'تصحيح التحويل متاح لبنود العجز فقط (عجز كاش أو عجز مخزني).',
          'SHORTAGE_TRANSFER_CORRECTION_UNSUPPORTED',
          422,
        );
      }

      const currentStatus = String(item.status || 'pending');
      if (currentStatus === 'settled') {
        throw new AppError(
          'تم سداد هذا العجز نقداً بالخزينة بالفعل — لا يمكن تصحيحه كتحويل إلكتروني بدون معالجة سند القبض النقدي أولاً.',
          'ALREADY_SETTLED_IN_CASH',
          409,
        );
      }
      if (currentStatus === 'settled_by_transfer') {
        throw new AppError('تم تصحيح وإقفال هذا العجز كتحويل إلكتروني بالكامل مسبقاً.', 'ALREADY_CORRECTED_AS_TRANSFER', 409);
      }

      // 2. Compute already-resolved transfer total and validate inputs via pure engine.
      const priorResRows = await trxAny
        .selectFrom('van_shortage_resolutions')
        .select([sql<number>`COALESCE(SUM(amount), 0)`.as('total')])
        .where('tenant_id', '=', tenantId)
        .where('settlement_item_id', '=', settlementItemId)
        .where('status', '=', 'posted')
        .where('resolution_kind', '=', 'verified_transfer')
        .executeTakeFirst();

      const alreadyResolved = r(priorResRows?.total || 0);
      const evidenceThreshold = await this.readNumberSetting(
        trxAny,
        tenantId,
        'van_transfer_correction_evidence_threshold',
        500,
      );

      const validation = validateTransferCorrectionInputs({
        itemAmount: Number(item.amount || 0),
        alreadyResolvedTransferAmount: alreadyResolved,
        requestedAmount: Number(payload.amount || 0),
        transferReference: payload.transferReference,
        transferChannel: payload.transferChannel,
        evidenceUrl: rawEvidence || null,
        evidenceRequiredThreshold: evidenceThreshold,
        reason: payload.reason,
        digits,
      });

      if (!validation.valid) {
        throw new AppError(validation.errorMessageAr!, validation.errorCode!, 400);
      }

      const { amount, normalizedRef, fullyResolved } = validation;

      // 3. Cross-table transfer reference uniqueness guard (prevents double-counting
      //    with VanTransferReviewService, field sales, collections, and other corrections).
      const dupResolution = await trxAny
        .selectFrom('van_shortage_resolutions')
        .select(['id', 'settlement_item_id', 'transfer_reference'])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'posted')
        .where('normalized_transfer_ref', '=', normalizedRef)
        .executeTakeFirst();
      if (dupResolution) {
        throw new AppError(
          `مرجع التحويل (${payload.transferReference}) استُخدم مسبقاً في تصحيح بند العجز #${dupResolution.settlement_item_id} ولا يمكن استخدامه مرتين.`,
          'DUPLICATE_TRANSFER_REFERENCE',
          409,
        );
      }

      // Check sales & customer_payments normalized transfer references.
      const dupSale = await trxAny
        .selectFrom('sales')
        .select(['id', 'doc_no', 'transfer_reference'])
        .where('tenant_id', '=', tenantId)
        .where('status', '!=', 'cancelled')
        .where('transfer_reference', 'is not', null)
        .where(
          sql<boolean>`lower(regexp_replace(trim(transfer_reference), '[\\s\\-_/#\\\\]+', '', 'g')) = ${normalizedRef}`,
        )
        .executeTakeFirst();
      if (dupSale) {
        throw new AppError(
          `مرجع التحويل (${payload.transferReference}) مسجّل ومُستخدم بالفعل في الفاتورة ${dupSale.doc_no || `#${dupSale.id}`} — لا يمكن احتساب نفس التحويل مرتين.`,
          'DUPLICATE_TRANSFER_REFERENCE_IN_SALE',
          409,
        );
      }

      const dupPayment = await trxAny
        .selectFrom('customer_payments')
        .select(['id', 'transfer_reference'])
        .where('tenant_id', '=', tenantId)
        .where('transfer_reference', 'is not', null)
        .where(
          sql<boolean>`lower(regexp_replace(trim(transfer_reference), '[\\s\\-_/#\\\\]+', '', 'g')) = ${normalizedRef}`,
        )
        .executeTakeFirst();
      if (dupPayment) {
        throw new AppError(
          `مرجع التحويل (${payload.transferReference}) مسجّل ومُستخدم بالفعل في سند التحصيل #${dupPayment.id} — لا يمكن احتساب نفس التحويل مرتين.`,
          'DUPLICATE_TRANSFER_REFERENCE_IN_PAYMENT',
          409,
        );
      }

      // 4. Evidence SHA-256 duplicate guard.
      if (evidenceSha256 && !payload.allowDuplicateEvidenceWithReason) {
        const dupEvidence = await trxAny
          .selectFrom('van_shortage_resolutions')
          .select(['id', 'settlement_item_id'])
          .where('tenant_id', '=', tenantId)
          .where('status', '=', 'posted')
          .where('evidence_sha256', '=', evidenceSha256)
          .executeTakeFirst();
        if (dupEvidence) {
          throw new AppError(
            `نفس ملف إثبات التحويل استُخدم مسبقاً في تصحيح بند العجز #${dupEvidence.settlement_item_id}. إذا كان الملف كشف حساب مجمعاً لأكثر من عملية، فعّل خيار «إثبات مجمع» مع توضيح السبب.`,
            'DUPLICATE_TRANSFER_EVIDENCE',
            409,
          );
        }
      }

      // 5. Optional linked original cash payment / sale validation (NEVER mutate original row).
      let resolvedCustomerId: number | null =
        payload.linkedCustomerId && Number(payload.linkedCustomerId) > 0 ? Number(payload.linkedCustomerId) : null;
      const linkedPaymentId =
        payload.linkedCustomerPaymentId && Number(payload.linkedCustomerPaymentId) > 0
          ? Number(payload.linkedCustomerPaymentId)
          : null;
      const linkedSaleId =
        payload.linkedSaleId && Number(payload.linkedSaleId) > 0 ? Number(payload.linkedSaleId) : null;

      if (linkedPaymentId) {
        const cp = await trxAny
          .selectFrom('customer_payments')
          .select(['id', 'customer_id', 'amount', 'payment_channel', 'van_trip_id', 'transfer_review_status'])
          .where('id', '=', linkedPaymentId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        if (!cp) {
          throw new AppError('سند التحصيل المرتبط غير موجود.', 'LINKED_PAYMENT_NOT_FOUND', 404);
        }
        const ch = String(cp.payment_channel || 'cash').toLowerCase();
        if (ch !== 'cash' || cp.transfer_review_status) {
          throw new AppError(
            'التحصيل المرتبط مسجّل بالفعل كتحويل إلكتروني وليس كاش — لا يمكن إعادة تصنيفه كتحويل مرة ثانية.',
            'LINKED_PAYMENT_NOT_CASH',
            422,
          );
        }
        const usedOnPaymentRow = await trxAny
          .selectFrom('van_shortage_resolutions')
          .select([sql<number>`COALESCE(SUM(amount), 0)`.as('total')])
          .where('tenant_id', '=', tenantId)
          .where('status', '=', 'posted')
          .where('linked_customer_payment_id', '=', linkedPaymentId)
          .executeTakeFirst();
        const usedOnPayment = r(usedOnPaymentRow?.total || 0);
        if (usedOnPayment + amount > r(cp.amount) + tolerance) {
          throw new AppError(
            `إجمالي التصحيحات المرتبطة بالتحصيل #${linkedPaymentId} يتجاوز قيمته الأصلية (${r(cp.amount)}).`,
            'LINKED_PAYMENT_AMOUNT_EXCEEDED',
            422,
          );
        }
        if (!resolvedCustomerId && cp.customer_id) resolvedCustomerId = Number(cp.customer_id);
      }

      if (linkedSaleId) {
        const sale = await trxAny
          .selectFrom('sales')
          .select(['id', 'customer_id', 'total', 'payment_channel', 'payment_type', 'transfer_review_status'])
          .where('id', '=', linkedSaleId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        if (!sale) {
          throw new AppError('الفاتورة المرتبطة غير موجودة.', 'LINKED_SALE_NOT_FOUND', 404);
        }
        const ch = String(sale.payment_channel || sale.payment_type || 'cash').toLowerCase();
        if (!['cash', 'split', 'mixed'].includes(ch) || sale.transfer_review_status) {
          throw new AppError(
            'الفاتورة المرتبطة مسجلة بالفعل كتحويل إلكتروني وليس كاش.',
            'LINKED_SALE_NOT_CASH',
            422,
          );
        }
        const usedOnSaleRow = await trxAny
          .selectFrom('van_shortage_resolutions')
          .select([sql<number>`COALESCE(SUM(amount), 0)`.as('total')])
          .where('tenant_id', '=', tenantId)
          .where('status', '=', 'posted')
          .where('linked_sale_id', '=', linkedSaleId)
          .executeTakeFirst();
        const usedOnSale = r(usedOnSaleRow?.total || 0);
        if (usedOnSale + amount > r(sale.total) + tolerance) {
          throw new AppError(
            `إجمالي التصحيحات المرتبطة بالفاتورة #${linkedSaleId} يتجاوز قيمتها الأصلية (${r(sale.total)}).`,
            'LINKED_SALE_AMOUNT_EXCEEDED',
            422,
          );
        }
        if (!resolvedCustomerId && sale.customer_id) resolvedCustomerId = Number(sale.customer_id);
      }

      // 6. Resolve branch & van location from the trip.
      let locationId: number | null = null;
      let branchId: number | null = null;
      if (item.trip_id) {
        const tripRow = await trxAny
          .selectFrom('van_sales_trips')
          .select(['van_location_id'])
          .where('id', '=', Number(item.trip_id))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        locationId = tripRow?.van_location_id ? Number(tripRow.van_location_id) : null;
        if (locationId) {
          const locRow = await trxAny
            .selectFrom('stock_locations')
            .select(['branch_id'])
            .where('id', '=', locationId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          branchId = locRow?.branch_id ? Number(locRow.branch_id) : null;
        }
      }

      // 7. Handle pushed_to_payroll safety (SQL only — zero import of Tier-2 HR).
      let payrollHandlingNote = '';
      if (currentStatus === 'pushed_to_payroll') {
        const adj = await trxAny
          .selectFrom('hr_employee_adjustments')
          .select(['id', 'status', 'amount', 'payroll_run_id'])
          .where('tenant_id', '=', tenantId)
          .where('source_type', '=', 'van_sales_settlement')
          .where('source_id', '=', String(settlementItemId))
          .forUpdate()
          .executeTakeFirst()
          .catch(() => null);
        if (adj) {
          if (String(adj.status) === 'pending') {
            await trxAny
              .updateTable('hr_employee_adjustments')
              .set({ status: 'cancelled', updated_at: sql`NOW()` })
              .where('id', '=', Number(adj.id))
              .where('tenant_id', '=', tenantId)
              .execute();
            payrollHandlingNote = ' | تم إلغاء استقطاع الرواتب المعلق تلقائياً لمنع الخصم المزدوج';
          } else {
            payrollHandlingNote =
              ' | تنبيه: تم خصم هذا العجز في مسير رواتب سابق — ينشأ رصيد دائن للمندوب في حساب 1160 يستحق الرد';
          }
        }
      }

      // 8. Insert the immutable resolution row first so its ID is the deterministic
      //    source_id for the accounting journals and treasury request_key.
      const insertedRes = await trxAny
        .insertInto('van_shortage_resolutions')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          settlement_item_id: settlementItemId,
          trip_id: item.trip_id ? Number(item.trip_id) : null,
          rep_id: Number(item.rep_id),
          resolution_kind: 'verified_transfer',
          amount,
          transfer_channel: payload.transferChannel,
          transfer_reference: payload.transferReference.trim(),
          normalized_transfer_ref: normalizedRef,
          transfer_date: payload.transferDate ? new Date(payload.transferDate) : new Date(),
          target_account_id: payload.targetAccountId ? Number(payload.targetAccountId) : null,
          linked_customer_payment_id: linkedPaymentId,
          linked_sale_id: linkedSaleId,
          linked_customer_id: resolvedCustomerId,
          evidence_url: rawEvidence || null,
          evidence_sha256: evidenceSha256,
          evidence_mime_type: payload.evidenceMimeType || null,
          evidence_filename: payload.evidenceFilename || null,
          reason: payload.reason.trim(),
          status: 'posted',
          created_by: actorUserId,
          approved_by: actorUserId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const resolutionId = Number(insertedRes.id);

      // 9. If previously waived WITH a posted rep_shortage_waiver journal, reverse
      //    the waiver leg atomically (Dr 1160 / Cr 7200 or 7100/3200 if prior FY closed).
      let waiverReversalJournalEntryId: number | null = null;
      let waiverReversalCreditCode: string | null = null;
      let isPriorFiscalYearClosed = false;

      if (currentStatus === 'waived' || item.waiver_reversed_at) {
        const waiverJe = await trxAny
          .selectFrom('journal_entries')
          .select(['id', 'status'])
          .where('tenant_id', '=', tenantId)
          .where('source_type', '=', 'rep_shortage_waiver')
          .where('source_id', '=', settlementItemId)
          .where('status', '=', 'posted')
          .orderBy('id', 'asc')
          .executeTakeFirst();

        if (waiverJe) {
          const revResult = await this.accountingPosting.postRepShortageWaiverReversal(
            trx,
            resolutionId,
            {
              settlementItemId,
              originalWaiverJournalId: Number(waiverJe.id),
              amount,
              priorYearCreditAccountCode: payload.priorYearCreditAccountCode ?? null,
              reason: payload.reason.trim(),
              branchId,
              locationId,
              repId: Number(item.rep_id),
            },
            auth,
          );
          waiverReversalJournalEntryId = revResult.journalEntryId;
          waiverReversalCreditCode = revResult.creditAccountCode;
          isPriorFiscalYearClosed = revResult.isPriorFiscalYearClosed;
        }
      }

      // 10. Post the verified transfer settlement journal (Dr Target Account / Cr 1160)
      //     + matching treasury_transactions row whenever targeting bank/wallet.
      const settleResult = await this.accountingPosting.postRepShortageTransferSettlement(
        trx,
        resolutionId,
        {
          settlementItemId,
          tripId: item.trip_id ? Number(item.trip_id) : null,
          amount,
          transferChannel: payload.transferChannel,
          transferReference: payload.transferReference.trim(),
          targetAccountId: payload.targetAccountId ?? null,
          reason: payload.reason.trim(),
          branchId,
          locationId,
          repId: Number(item.rep_id),
        },
        auth,
      );

      // 11. Back-link the posted journal IDs & resolved target account onto the resolution row.
      await trxAny
        .updateTable('van_shortage_resolutions')
        .set({
          target_account_id: settleResult.targetAccountId,
          waiver_reversal_journal_entry_id: waiverReversalJournalEntryId,
          settlement_journal_entry_id: settleResult.journalEntryId,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', resolutionId)
        .where('tenant_id', '=', tenantId)
        .execute();

      // 12. Update settlement item status & audit trail without erasing prior notes.
      const newResolvedTotal = r(alreadyResolved + amount);
      const nextStatus = fullyResolved
        ? 'settled_by_transfer'
        : currentStatus === 'waived'
          ? 'waived'
          : 'partially_resolved';
      const noteAppend = `تصحيح كتحويل مثبت (${amount} — مرجع ${payload.transferReference.trim()} — حساب ${settleResult.targetAccountCode}): ${payload.reason.trim()}${payrollHandlingNote}`;

      await trxAny
        .updateTable('van_rep_financial_settlements')
        .set({
          status: nextStatus,
          settlement_method: fullyResolved ? 'transfer_correction' : item.settlement_method,
          resolved_transfer_amount: newResolvedTotal,
          ...(waiverReversalJournalEntryId ? { waiver_reversed_at: sql`NOW()` } : {}),
          notes: `${item.notes ? `${item.notes} | ` : ''}${noteAppend}`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', settlementItemId)
        .where('tenant_id', '=', tenantId)
        .execute();

      // 13. Audit log & instant Owner Radar notification.
      const repRow = await trxAny
        .selectFrom('delivery_representatives')
        .select(['name'])
        .where('id', '=', Number(item.rep_id))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      const repName = String(repRow?.name || `مندوب #${item.rep_id}`);

      if (this.audit) {
        await this.audit.logWithExecutor(
          trxAny,
          'تصحيح عجز مندوب كتحويل إلكتروني مثبت',
          `صحّح ${auth.username || 'المشرف'} بند عجز #${settlementItemId} للمندوب ${repName} (رحلة #${item.trip_id || '-'}) بمبلغ ${amount} كتحويل (${payload.transferChannel} — مرجع ${payload.transferReference.trim()}) على حساب ${settleResult.targetAccountCode}${waiverReversalJournalEntryId ? ` مع عكس قيد الإعفاء السابق` : ''}. السبب: ${payload.reason.trim()}`,
          auth,
          { eventCode: 'REP_SHORTAGE_TRANSFER_CORRECTED' },
        );
      }

      if (this.ownerAlerts) {
        await this.ownerAlerts
          .enqueueVanRadar(trxAny, {
            tenantId,
            accountId,
            eventCode: 'REP_SHORTAGE_TRANSFER_CORRECTED',
            repId: Number(item.rep_id),
            repName,
            titleAr: 'تصحيح عجز مندوب كتحويل إلكتروني مثبت',
            detailsAr: `تم تصحيح بند العجز #${settlementItemId} (رحلة #${item.trip_id || '-'}) بمبلغ ${amount} كتحويل (${payload.transferChannel} — مرجع ${payload.transferReference.trim()}) إلى حساب ${settleResult.targetAccountCode} بواسطة ${auth.username || 'المشرف'}.${waiverReversalJournalEntryId ? ' تم عكس قيد الإعفاء السابق وإزالة الخسارة.' : ''}`,
            amountInvolved: amount,
            wasBlocked: false,
            severity: 'high',
            moneyDigits: digits,
          })
          .catch(() => undefined);
      }

      return {
        ok: true,
        resolutionId,
        settlementItemId,
        status: nextStatus,
        amount,
        resolvedTransferTotal: newResolvedTotal,
        remainingAmount: validation.remainingAfter,
        targetAccountId: settleResult.targetAccountId,
        targetAccountCode: settleResult.targetAccountCode,
        wroteTreasuryRow: settleResult.wroteTreasuryRow,
        waiverReversalJournalEntryId,
        waiverReversalCreditCode,
        isPriorFiscalYearClosed,
        settlementJournalEntryId: settleResult.journalEntryId,
      };
    });
  }
}
