import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
import { applyCustomerSubledgerEntry } from '../../../common/utils/partner-ledger-writer';
import { AuditService, AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AccountingPostingService, AccountingTenantFoundationService, roundMoney } from './van-common.util';

/**
 * INV-VAN-LATE-DISCOUNT-ADJUSTMENT: the discount the rep agreed
 * with the customer but could not apply at sale time (the cap
 * blocked it, the invoice issued at full price, less cash was
 * collected) is granted AFTER the sale by the supervisor as its
 * own linked document — a posted invoice is never edited, so the
 * drawer shortage that was really a missed discount closes
 * without opening invoice editing to theft.
 *
 * Supervisor password + mandatory reason, server-enforced. The
 * amount splits over the exact legs the sale debited: cash part
 * relieves rep custody and drops the trip cash_collected counter
 * (expected cash falls to what was actually collected), credit
 * part credits the customer receivable + subledger and drops
 * credit_sales, electronic part becomes money owed back to the
 * customer. sales_amount drops by the whole amount so net sales
 * read true. Cumulative grants never exceed the invoice total,
 * a pending OR approved field return on the invoice refuses (a
 * pending return already reserves its refund and its goods sit
 * provisional in the van — granting a discount under it paid out
 * 140 on a 100 invoice; decide the return first), an office
 * return document (return_documents, generic /returns) on the
 * invoice also refuses — it already moved the money, so a late
 * discount after it double-relieves the same invoice (cash 1000,
 * office return 1000, late 400) — and only an open unsubmitted
 * trip grants: after
 * settlement custody already cleared and any shortage sits in the
 * rep ledger, where the waiver path is the correction. A retry
 * with the same clientTxId returns the first document.
 */
@Injectable()
export class VanLateDiscountService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly injectedAccountingPosting?: AccountingPostingService,
  ) {}

  private accountingPostingInstance?: AccountingPostingService;
  private get accountingPosting(): AccountingPostingService {
    return (this.accountingPostingInstance ??=
      this.injectedAccountingPosting ?? new AccountingPostingService(new AccountingTenantFoundationService()));
  }

  private get anyDb(): any {
    return this.db;
  }

  async grantLateDiscount(
    tenantId: string,
    accountId: string,
    saleId: number,
    payload: { amount: number; supervisorPassword: string; reason: string; clientTxId?: string },
    auth: AuthContext,
  ) {
    const reason = String(payload.reason || '').trim();
    if (reason.length < 3) {
      throw new AppError('سبب الخصم اللاحق إجباري — اكتب سبباً واضحاً قبل التأكيد', 'LATE_DISCOUNT_REASON_REQUIRED', 400);
    }
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError('يرجى إدخال كلمة مرور المشرف لتأكيد الخصم اللاحق', 'SUPERVISOR_PASSWORD_REQUIRED', 400);
    }
    const amount = roundMoney(Number(payload.amount || 0), 3);
    if (!(amount > 0)) {
      throw new AppError('قيمة الخصم اللاحق لازم تكون أكبر من صفر', 'LATE_DISCOUNT_AMOUNT_INVALID', 400);
    }
    const clientTxId = String(payload.clientTxId || '').trim() || null;
    const authorized = await authorizeManagerSecret(this.db, auth, payload.supervisorPassword);

    return await this.db.transaction().execute(async (trx) => {
      const trxAny: Kysely<any> = trx;

      if (clientTxId) {
        const prior = await trxAny
          .selectFrom('van_late_discounts')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('client_tx_id', '=', clientTxId)
          .executeTakeFirst();
        if (prior) return this.resultOf(trxAny, tenantId, prior);
      }

      const sale = await trxAny
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', saleId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!sale || !sale.van_trip_id) {
        throw new AppError('فاتورة الفان غير موجودة', 'SALE_NOT_FOUND', 404);
      }
      if (String(sale.status || '') === 'cancelled') {
        throw new AppError('لا يمكن تطبيق خصم لاحق على فاتورة ملغاة.', 'SALE_CANCELLED', 409);
      }
      const total = Number(sale.total || 0);
      if (!(total > 0)) {
        throw new AppError('قيمة الفاتورة غير صالحة للخصم اللاحق', 'SALE_NOT_DISCOUNTABLE', 409);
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
        trip.settlement_status === 'submitted_by_rep'
      ) {
        throw new AppError(
          'تم إغلاق رحلة الفاتورة أو تقديمها للتصفية — يُعالج الخصم اللاحق بعد التصفية عبر تسوية محاسبية من الإدارة.',
          'TRIP_ALREADY_SETTLED',
          409,
        );
      }

      const blockingReturn = await trxAny
        .selectFrom('van_field_returns')
        .select(['id', 'status', 'doc_no'])
        .where('tenant_id', '=', tenantId)
        .where('sale_id', '=', saleId)
        .where('status', 'in', ['pending_approval', 'approved'])
        .orderBy('id', 'asc')
        .executeTakeFirst();
      if (blockingReturn) {
        const pending = String(blockingReturn.status) === 'pending_approval';
        throw new AppError(
          pending
            ? `يوجد مرتجع بانتظار الاعتماد على هذه الفاتورة (${blockingReturn.doc_no || `#${blockingReturn.id}`}) — يرجى اعتماده أو رفضه أولاً قبل تطبيق الخصم اللاحق.`
            : 'يوجد مرتجع معتمد على هذه الفاتورة — يُعالج الخصم اللاحق عليها عبر تسوية محاسبية من الإدارة.',
          pending ? 'SALE_HAS_PENDING_RETURN' : 'SALE_HAS_APPROVED_RETURN',
          409,
        );
      }

      // INV-VAN-LATE-DISCOUNT-OFFICE-RETURN-BLOCK (Claude PR94
      // remaining item 1): the generic /returns path writes
      // return_documents, not van_field_returns — checking only
      // field returns let an office-returned invoice take a late
      // discount on money already refunded. Same tenant + same
      // invoice, sale returns only; correction is an accounting
      // settlement, exactly like an approved field return.
      const officeReturn = await trxAny
        .selectFrom('return_documents')
        .select(['id', 'doc_no', 'total'])
        .where('tenant_id', '=', tenantId)
        .where('return_type', '=', 'sale')
        .where('invoice_id', '=', saleId)
        .orderBy('id', 'asc')
        .executeTakeFirst();
      if (officeReturn) {
        throw new AppError(
          `ترتبط هذه الفاتورة بمرتجع مسجل من الإدارة (${officeReturn.doc_no || `#${officeReturn.id}`} بقيمة ${Number(officeReturn.total || 0)})؛ يتم تنفيذ أي خصم لاحق عليها عبر تسوية محاسبية من الإدارة.`,
          'SALE_HAS_OFFICE_RETURN',
          409,
        );
      }

      const priorRows = await trxAny
        .selectFrom('van_late_discounts')
        .select([
          sql<number>`COALESCE(SUM(amount), 0)`.as('amount'),
          sql<number>`COALESCE(SUM(cash_amount), 0)`.as('cashAmount'),
          sql<number>`COALESCE(SUM(credit_amount), 0)`.as('creditAmount'),
          sql<number>`COALESCE(SUM(electronic_amount), 0)`.as('electronicAmount'),
        ])
        .where('tenant_id', '=', tenantId)
        .where('sale_id', '=', saleId)
        .executeTakeFirst();
      const priorAmount = Number(priorRows?.amount || 0);
      const remaining = roundMoney(total - priorAmount, 3);
      if (amount > remaining + 0.0005) {
        throw new AppError(
          `الخصم المطلوب (${amount}) يتجاوز المتبقي القابل للخصم على الفاتورة (${remaining} من إجمالي ${total})؛ يرجى تخفيض قيمة الخصم.`,
          'LATE_DISCOUNT_EXCEEDS_INVOICE',
          409,
        );
      }

      // Split over the legs the sale actually debited. A split
      // sale's credit portion is the sale_credit subledger row
      // (postSale reads the same source); the rest was cash in
      // rep custody.
      const paymentType = String(sale.payment_type || 'cash').toLowerCase();
      let cashPortion = 0;
      let creditPortion = 0;
      let electronicPortion = 0;
      if (paymentType === 'cash') {
        cashPortion = total;
      } else if (paymentType === 'credit') {
        creditPortion = total;
      } else if (paymentType === 'split') {
        const creditRow = await trxAny
          .selectFrom('customer_ledger')
          .select(sql<number>`COALESCE(SUM(amount), 0)`.as('amount'))
          .where('tenant_id', '=', tenantId)
          .where('reference_type', '=', 'sale')
          .where('reference_id', '=', saleId)
          .where('entry_type', '=', 'sale_credit')
          .executeTakeFirst();
        creditPortion = Math.min(total, Math.max(0, Number(creditRow?.amount || 0)));
        cashPortion = Math.max(0, total - creditPortion);
      } else {
        electronicPortion = total;
      }

      const cashRoom = Math.max(0, cashPortion - Number(priorRows?.cashAmount || 0));
      const creditRoom = Math.max(0, creditPortion - Number(priorRows?.creditAmount || 0));
      const electronicRoom = Math.max(0, electronicPortion - Number(priorRows?.electronicAmount || 0));
      // Cash first: the missed discount is the cash the rep did
      // not collect; only the overflow relieves customer debt.
      const cashAmount = Math.min(amount, cashRoom);
      const creditAmount = Math.min(amount - cashAmount, creditRoom);
      const electronicAmount = Math.min(amount - cashAmount - creditAmount, electronicRoom);
      if (Math.abs(cashAmount + creditAmount + electronicAmount - amount) > 0.0005) {
        throw new AppError(
          'الخصم المطلوب يتجاوز القيمة القابلة للخصم على الفاتورة؛ يرجى مراجعة الفاتورة وتخفيض الخصم.',
          'LATE_DISCOUNT_EXCEEDS_INVOICE',
          409,
        );
      }

      const customerId = sale.customer_id ? Number(sale.customer_id) : null;
      if ((creditAmount > 0 || electronicAmount > 0) && !customerId) {
        throw new AppError(
          'لا تحتوي هذه الفاتورة على عميل مسجل، ويتطلب الخصم على الجزء الآجل أو الإلكتروني ربطها بحساب عميل؛ يرجى تحديد العميل أولاً.',
          'LATE_DISCOUNT_CUSTOMER_REQUIRED',
          409,
        );
      }

      const rep = trip.rep_id
        ? await trxAny
            .selectFrom('delivery_representatives')
            .select(['id', 'name'])
            .where('id', '=', Number(trip.rep_id))
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()
        : null;
      const docNo = String(sale.doc_no || `#${saleId}`);

      const inserted = await trxAny
        .insertInto('van_late_discounts')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          sale_id: saleId,
          van_trip_id: Number(sale.van_trip_id),
          rep_id: trip.rep_id ? Number(trip.rep_id) : null,
          customer_id: customerId,
          amount,
          cash_amount: cashAmount,
          credit_amount: creditAmount,
          electronic_amount: electronicAmount,
          reason,
          approved_by: auth.userId ?? null,
          client_tx_id: clientTxId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const lateDiscountId = Number(inserted.id);

      const journal = await this.accountingPosting.postVanLateDiscount(
        trx,
        lateDiscountId,
        {
          saleDocNo: docNo,
          cashAmount,
          creditAmount,
          electronicAmount,
          customerId,
          branchId: sale.branch_id ? Number(sale.branch_id) : null,
          locationId: sale.location_id ? Number(sale.location_id) : null,
          reason,
          repId: trip.rep_id ? Number(trip.rep_id) : null,
          repName: rep?.name || null,
        },
        auth,
      );
      if (journal.journalEntryId) {
        await trxAny
          .updateTable('van_late_discounts')
          .set({ journal_entry_id: journal.journalEntryId })
          .where('id', '=', lateDiscountId)
          .where('tenant_id', '=', tenantId)
          .execute();
      }

      let newBalance: number | null = null;
      const customerPart = creditAmount + electronicAmount;
      if (customerPart > 0 && customerId) {
        const applied = await applyCustomerSubledgerEntry(
          trx as unknown as Parameters<typeof applyCustomerSubledgerEntry>[0],
          {
            customerId,
            entryType: 'van_late_discount',
            amount: -customerPart,
            note: `خصم لاحق معتمد من المشرف على فاتورة ${docNo} — السبب: ${reason}`,
            referenceType: 'van_late_discount',
            referenceId: lateDiscountId,
            vanTripId: Number(sale.van_trip_id),
            tenantId,
            accountId,
          },
        );
        newBalance = applied.balanceAfter;
      }

      const isInstapay = paymentType === 'instapay' || paymentType === 'vodafone_cash';
      await trxAny
        .updateTable('van_sales_trips')
        .set({
          sales_amount: sql`COALESCE(sales_amount, 0) - ${amount}`,
          cash_collected: sql`COALESCE(cash_collected, 0) - ${cashAmount}`,
          credit_sales: sql`COALESCE(credit_sales, 0) - ${creditAmount}`,
          ...(isInstapay ? { total_instapay_sales: sql`COALESCE(total_instapay_sales, 0) - ${electronicAmount}` } : {}),
          updated_at: sql`NOW()`,
        })
        .where('id', '=', Number(trip.id))
        .where('tenant_id', '=', tenantId)
        .execute();

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'خصم لاحق معتمد على فاتورة فان',
          `اعتمد المشرف ${authorized.authorizedByName} خصماً لاحقاً بقيمة ${amount} على الفاتورة ${docNo} للعميل ${sale.customer_name || customerId || 'نقدي'} سجّلها المندوب ${rep?.name || trip.rep_id} (#${Number(trip.rep_id || 0)}) على الرحلة #${Number(sale.van_trip_id)} — نقدي ${cashAmount}، آجل ${creditAmount}، إلكتروني ${electronicAmount}، السبب: ${reason}. الفاتورة الأصلية لم تُعدّل.`,
          { userId: auth.userId ?? null, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_LATE_DISCOUNT_GRANTED },
        );
      }

      return {
        ok: true,
        id: lateDiscountId,
        saleId,
        docNo,
        amount,
        cashAmount,
        creditAmount,
        electronicAmount,
        remaining: roundMoney(remaining - amount, 3),
        newBalance,
        journalEntryId: journal.journalEntryId,
      };
    });
  }

  private async resultOf(trxAny: Kysely<any>, tenantId: string, row: any) {
    const sale = await trxAny
      .selectFrom('sales')
      .select(['doc_no', 'total'])
      .where('id', '=', Number(row.sale_id))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    const priorRows = await trxAny
      .selectFrom('van_late_discounts')
      .select(sql<number>`COALESCE(SUM(amount), 0)`.as('amount'))
      .where('tenant_id', '=', tenantId)
      .where('sale_id', '=', Number(row.sale_id))
      .executeTakeFirst();
    return {
      ok: true,
      id: Number(row.id),
      saleId: Number(row.sale_id),
      docNo: String(sale?.doc_no || `#${row.sale_id}`),
      amount: Number(row.amount || 0),
      cashAmount: Number(row.cash_amount || 0),
      creditAmount: Number(row.credit_amount || 0),
      electronicAmount: Number(row.electronic_amount || 0),
      remaining: roundMoney(Number(sale?.total || 0) - Number(priorRows?.amount || 0), 3),
      newBalance: null,
      journalEntryId: row.journal_entry_id ? Number(row.journal_entry_id) : null,
    };
  }

  /** Open-trip van invoices a supervisor may still grant a late discount on. */
  async listDiscountableInvoices(tenantId: string) {
    const rows = await this.anyDb
      .selectFrom('sales as s')
      .innerJoin('van_sales_trips as vt', (join: any) =>
        join.onRef('vt.id', '=', 's.van_trip_id').onRef('vt.tenant_id', '=', 's.tenant_id'),
      )
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .leftJoin('delivery_representatives as r', (join: any) =>
        join.onRef('r.id', '=', 'vt.rep_id').onRef('r.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id as id',
        's.doc_no as docNo',
        's.total as total',
        's.payment_type as paymentType',
        's.payment_channel as paymentChannel',
        's.created_at as createdAt',
        's.van_trip_id as tripId',
        'c.name as customerName',
        's.customer_name as saleCustomerName',
        'r.name as repName',
        sql<number>`COALESCE((SELECT SUM(ld.amount) FROM van_late_discounts ld WHERE ld.tenant_id = s.tenant_id AND ld.sale_id = s.id), 0)`.as(
          'granted',
        ),
      ])
      .where('s.tenant_id', '=', tenantId)
      .where('s.van_trip_id', 'is not', null)
      .where('s.status', '<>', 'cancelled')
      .where('vt.status', '=', 'open')
      .where(sql<boolean>`COALESCE(vt.settlement_status, '') NOT IN ('settled', 'submitted_by_rep')`)
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM van_field_returns fr WHERE fr.tenant_id = s.tenant_id AND fr.sale_id = s.id AND fr.status IN ('pending_approval', 'approved'))`,
      )
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM return_documents rd WHERE rd.tenant_id = s.tenant_id AND rd.return_type = 'sale' AND rd.invoice_id = s.id)`,
      )
      .orderBy('s.created_at', 'desc')
      .limit(50)
      .execute();
    return (rows || [])
      .map((row: any) => ({
        id: Number(row.id),
        docNo: row.docNo || `#${row.id}`,
        total: Number(row.total || 0),
        granted: Number(row.granted || 0),
        remaining: roundMoney(Number(row.total || 0) - Number(row.granted || 0), 3),
        paymentType: row.paymentType || 'cash',
        paymentChannel: row.paymentChannel || row.paymentType || 'cash',
        createdAt: row.createdAt,
        tripId: Number(row.tripId),
        customerName: row.customerName || row.saleCustomerName || '',
        repName: row.repName || '',
      }))
      .filter((row: any) => row.remaining > 0);
  }
}
