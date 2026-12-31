import { sql, type Kysely } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
import type { AuditService } from '../../../core/audit/audit.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import type { AccountingPostingService } from './van-common.util';
import { updateVanSaleTransferRow } from './van-transfer-review.service';

export type VanReclassifiableChannel = 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';

export interface ReclassifyFieldSaleDeps {
  db: any;
  accountingPosting: AccountingPostingService;
  audit?: AuditService;
}

export interface ReclassifyFieldSalePayload {
  newChannel: VanReclassifiableChannel;
  reason: string;
  transferReference?: string;
  supervisorPassword?: string;
}

function normalizeSaleChannel(paymentTypeRaw: unknown, paymentChannelRaw: unknown): VanReclassifiableChannel | null {
  const pType = String(paymentTypeRaw || '')
    .trim()
    .toLowerCase();
  const pChan = String(paymentChannelRaw || '')
    .trim()
    .toLowerCase();
  if (
    pType === 'credit' ||
    pType === 'split' ||
    pChan === 'credit' ||
    pChan === 'mixed' ||
    pType === 'card' ||
    pChan === 'card'
  ) {
    return null;
  }
  if (pType === 'instapay' || pChan === 'instapay') return 'instapay';
  if (pType === 'vodafone_cash' || pChan === 'vodafone_cash' || pChan === 'wallet') return 'vodafone_cash';
  if (pType === 'bank_transfer' || pChan === 'bank_transfer') return 'bank_transfer';
  if (pType === 'cash' && (!pChan || pChan === 'cash')) return 'cash';
  return null;
}

function channelLabelAr(ch: string): string {
  if (ch === 'cash') return 'نقدي (كاش)';
  if (ch === 'instapay') return 'إنستاباي';
  if (ch === 'vodafone_cash' || ch === 'wallet') return 'محفظة إلكترونية';
  return 'تحويل بنكي';
}

/**
 * Reclassifies the payment channel of an open-trip full-paid van field sale
 * (cash <-> instapay / vodafone_cash / bank_transfer) without touching stock,
 * COGS, revenue, or customer_ledger.
 *
 * - Strictly requires an OPEN, unsubmitted, unsettled van trip.
 * - Refuses credit, split/mixed, card, cancelled, ZATCA-signed, returned, or late-discounted sales.
 * - Updates sales + sale_payments + van_sales_trips counters atomically, and posts a pure
 *   GL reclassification journal (Dr 1120 Bank / Cr 1130 Rep Custody, or mirror) when crossing
 *   cash <-> electronic (reversed automatically if the sale is later cancelled).
 */
export async function reclassifyFieldSaleChannelImpl(
  deps: ReclassifyFieldSaleDeps,
  tenantId: string,
  accountId: string,
  saleId: number,
  payload: ReclassifyFieldSalePayload,
  auth: AuthContext,
) {
  const reason = String(payload.reason || '').trim();
  if (reason.length < 3) {
    throw new AppError('سبب تغيير قناة الدفع إجباري — اكتب سبباً واضحاً', 'RECLASSIFY_REASON_REQUIRED', 400);
  }
  let actorLabel = auth.username || String(auth.userId || '');
  const isAdmin = auth.role === 'admin' || auth.role === 'super_admin';
  if (!isAdmin || String(payload.supervisorPassword || '').trim()) {
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError(
        'يرجى إدخال كلمة مرور المشرف لتأكيد تغيير قناة دفع الفاتورة',
        'SUPERVISOR_PASSWORD_REQUIRED',
        400,
      );
    }
    const authorized = await authorizeManagerSecret(deps.db, auth, payload.supervisorPassword!);
    actorLabel = authorized.authorizedByName;
  }

  return await deps.db.transaction().execute(async (trx: any) => {
    const trxAny: Kysely<any> = trx;

    // Canonical lock order: sales -> van_sales_trips (matches cancelSale / updateSale / grantLateDiscount).
    const sale = await trxAny
      .selectFrom('sales')
      .selectAll()
      .where('id', '=', saleId)
      .where('tenant_id', '=', tenantId)
      .forUpdate()
      .executeTakeFirst();
    if (!sale || !sale.van_trip_id) {
      throw new AppError('فاتورة التوزيع الميداني غير موجودة', 'SALE_NOT_FOUND', 404);
    }
    if (String(sale.status || '').toLowerCase() !== 'posted') {
      throw new AppError('لا يمكن تغيير قناة الدفع لفاتورة ملغاة أو غير مرحّلة', 'SALE_CANCELLED', 409);
    }
    if (['reported', 'cleared'].includes(String(sale.zatca_status || '').toLowerCase())) {
      throw new AppError('لا يمكن تعديل فاتورة تم اعتمادها ضريبياً', 'ZATCA_INVOICE_LOCKED', 422);
    }
    const amount = Number(sale.total || 0);
    if (!(amount > 0)) {
      throw new AppError('قيمة الفاتورة غير صالحة لإعادة التصنيف', 'SALE_NOT_RECLASSIFIABLE', 409);
    }

    const trip = await trxAny
      .selectFrom('van_sales_trips')
      .selectAll()
      .where('id', '=', Number(sale.van_trip_id))
      .where('tenant_id', '=', tenantId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !trip ||
      trip.status !== 'open' ||
      trip.settlement_status === 'settled' ||
      trip.settlement_status === 'submitted_by_rep' ||
      String(sale.delivery_status || '') === 'settled' ||
      Boolean(sale.driver_cash_settled)
    ) {
      throw new AppError(
        'تم إغلاق الرحلة أو تقديمها للتصفية — لا يمكن تغيير قناة دفع الفاتورة بعد إغلاق الرحلة',
        'TRIP_ALREADY_SETTLED',
        409,
      );
    }

    const oldChannel = normalizeSaleChannel(sale.payment_type, sale.payment_channel);
    if (!oldChannel) {
      throw new AppError(
        'تغيير القناة متاح للفواتير المدفوعة بالكامل (كاش أو تحويل إلكتروني) فقط؛ الفواتير الآجلة والمجزأة والبطاقات لها مسار تسوية مستقل',
        'SALE_CHANNEL_RECLASSIFY_UNSUPPORTED',
        422,
      );
    }

    const newChannel = String(payload.newChannel || '')
      .trim()
      .toLowerCase() as VanReclassifiableChannel;
    if (!['cash', 'instapay', 'vodafone_cash', 'bank_transfer'].includes(newChannel)) {
      throw new AppError('قناة الدفع المحددة غير صالحة', 'INVALID_PAYMENT_CHANNEL', 400);
    }
    if (oldChannel === newChannel) {
      throw new AppError('القناة الجديدة مطابقة للقناة المسجلة حالياً على الفاتورة', 'SAME_PAYMENT_CHANNEL', 400);
    }

    // Refuse if the invoice already has returns or late discounts (they depend on the prior payment channel).
    const tablesRes = await sql<{ vfr: string | null; rd: string | null; vld: string | null }>`
      SELECT
        to_regclass('public.van_field_returns')::text AS vfr,
        to_regclass('public.return_documents')::text AS rd,
        to_regclass('public.van_late_discounts')::text AS vld
    `.execute(trxAny);
    const tbl = tablesRes.rows?.[0];
    if (tbl?.vfr) {
      const hasSaleIdCol = await sql<{ n: string }>`
        SELECT COUNT(*)::text AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'van_field_returns' AND column_name = 'sale_id'
      `.execute(trxAny);
      if (Number(hasSaleIdCol.rows?.[0]?.n || 0) > 0) {
        const fieldRet = await trxAny
          .selectFrom('van_field_returns')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('sale_id', '=', saleId)
          .where('status', 'in', ['pending_approval', 'approved'])
          .limit(1)
          .executeTakeFirst();
        if (fieldRet) {
          throw new AppError('لا يمكن تغيير قناة الدفع لفاتورة عليها مرتجع ميداني', 'SALE_HAS_RETURNS', 409);
        }
      }
    }
    if (tbl?.rd) {
      const officeRet = await trxAny
        .selectFrom('return_documents')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('return_type', '=', 'sale')
        .where('invoice_id', '=', saleId)
        .limit(1)
        .executeTakeFirst();
      if (officeRet) {
        throw new AppError('لا يمكن تغيير قناة الدفع لفاتورة عليها مستند مرتجع', 'SALE_HAS_RETURNS', 409);
      }
    }
    if (tbl?.vld) {
      const lateDisc = await trxAny
        .selectFrom('van_late_discounts')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('sale_id', '=', saleId)
        .limit(1)
        .executeTakeFirst();
      if (lateDisc) {
        throw new AppError('لا يمكن تغيير قناة الدفع لفاتورة تم منح خصم لاحق عليها', 'SALE_HAS_LATE_DISCOUNT', 409);
      }
    }

    const wasElectronic = oldChannel !== 'cash';
    const nowElectronic = newChannel !== 'cash';
    const nextTransferRef = nowElectronic
      ? String(payload.transferReference || '').trim() || sale.transfer_reference || null
      : null;

    await updateVanSaleTransferRow(trxAny, tenantId, saleId, {
      payment_type: newChannel,
      payment_channel: newChannel,
      paid_amount: nowElectronic ? amount : 0,
      collection_status: nowElectronic ? 'settled_to_bank' : 'prepaid_by_rep',
      transfer_reference: nextTransferRef,
      transfer_review_status: nowElectronic ? 'pending_review' : null,
      transfer_reviewed_by: null,
      transfer_reviewed_at: null,
      updated_at: sql`NOW()`,
    });

    await trxAny.deleteFrom('sale_payments').where('sale_id', '=', saleId).where('tenant_id', '=', tenantId).execute();

    if (nowElectronic) {
      await trxAny
        .insertInto('sale_payments')
        .values({
          sale_id: saleId,
          payment_channel: newChannel,
          amount,
          applied_amount: amount,
          tendered_amount: amount,
          change_amount: 0,
          card_rrn: nextTransferRef ? String(nextTransferRef).slice(0, 64) : null,
          tenant_id: tenantId,
          account_id: accountId,
        })
        .execute();
    }

    let journalEntryId: number | null = null;
    if (wasElectronic !== nowElectronic) {
      await trxAny
        .updateTable('van_sales_trips')
        .set(
          nowElectronic
            ? {
                cash_collected: sql`COALESCE(cash_collected, 0) - ${amount}`,
                total_instapay_sales: sql`COALESCE(total_instapay_sales, 0) + ${amount}`,
                updated_at: sql`NOW()`,
              }
            : {
                cash_collected: sql`COALESCE(cash_collected, 0) + ${amount}`,
                total_instapay_sales: sql`COALESCE(total_instapay_sales, 0) - ${amount}`,
                updated_at: sql`NOW()`,
              },
        )
        .where('id', '=', Number(trip.id))
        .where('tenant_id', '=', tenantId)
        .execute();

      await deps.accountingPosting.ensureTenantFoundationForScope(trx, { tenantId, accountId });
      const settings = await trxAny
        .selectFrom('accounting_settings')
        .select(['bank_account_id', 'customer_receivable_account_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', 1)
        .executeTakeFirst();
      const bankAccountId =
        Number(settings?.bank_account_id || 0) ||
        (await deps.accountingPosting.resolveSystemAccountByCode(trx, tenantId, '1120'));
      const receivableAccountId =
        Number(settings?.customer_receivable_account_id || 0) ||
        (await deps.accountingPosting.resolveSystemAccountByCode(trx, tenantId, '1130'));

      const vanLoc = trip.van_location_id
        ? await trxAny
            .selectFrom('stock_locations')
            .select(['branch_id'])
            .where('id', '=', Number(trip.van_location_id))
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()
        : null;
      const branchId = sale.branch_id ? Number(sale.branch_id) : vanLoc?.branch_id ? Number(vanLoc.branch_id) : null;
      const locationId = sale.location_id
        ? Number(sale.location_id)
        : trip.van_location_id
          ? Number(trip.van_location_id)
          : null;

      const docNo = String(sale.doc_no || `#${saleId}`);
      const desc = `إعادة تصنيف قناة دفع فاتورة ميدانية ${docNo} (${channelLabelAr(oldChannel)} ← ${channelLabelAr(newChannel)}) — السبب: ${reason}`;
      journalEntryId = await deps.accountingPosting.postDomainJournal(trx, {
        sourceType: 'van_field_sale_reclassification',
        sourceId: saleId,
        tenantId,
        accountId,
        entryDate: new Date(),
        description: desc,
        branchId,
        locationId,
        createdBy: auth.userId ?? null,
        postedBy: auth.userId ?? null,
        lines: nowElectronic
          ? [
              {
                accountId: bankAccountId,
                description: desc,
                debit: amount,
                credit: 0,
                partnerType: 'none',
                partnerId: null,
                branchId,
                locationId,
              },
              {
                accountId: receivableAccountId,
                description: `تحويل عهدة نقدية مندوب إلى بيع إلكتروني — فاتورة ${docNo}`,
                debit: 0,
                credit: amount,
                partnerType: 'none',
                partnerId: null,
                branchId,
                locationId,
                controlAccountCustody: true,
              },
            ]
          : [
              {
                accountId: receivableAccountId,
                description: `إعادة تصنيف بيع إلكتروني إلى عهدة نقدية مندوب — فاتورة ${docNo}`,
                debit: amount,
                credit: 0,
                partnerType: 'none',
                partnerId: null,
                branchId,
                locationId,
                controlAccountCustody: true,
              },
              {
                accountId: bankAccountId,
                description: desc,
                debit: 0,
                credit: amount,
                partnerType: 'none',
                partnerId: null,
                branchId,
                locationId,
              },
            ],
      });
    }

    const docNo = String(sale.doc_no || `#${saleId}`);
    if (deps.audit && typeof deps.audit.logWithExecutor === 'function') {
      await deps.audit.logWithExecutor(
        trx,
        'إعادة تصنيف قناة دفع فاتورة ميدانية',
        `عدّل ${actorLabel} قناة دفع الفاتورة الميدانية ${docNo} بمبلغ ${amount} على الرحلة #${Number(sale.van_trip_id)} من (${channelLabelAr(oldChannel)}) إلى (${channelLabelAr(newChannel)})${nextTransferRef ? ` — مرجع ${nextTransferRef}` : ''} — السبب: ${reason}`,
        { userId: auth.userId ?? null, tenantId, accountId },
      );
    }

    return {
      ok: true,
      saleId,
      docNo,
      oldChannel,
      newChannel,
      amount,
      transferReference: nextTransferRef,
      journalEntryId,
    };
  });
}
