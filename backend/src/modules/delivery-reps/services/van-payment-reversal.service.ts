import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
import { applyCustomerSubledgerEntry } from '../../../common/utils/partner-ledger-writer';
import {
  recordTreasuryTransaction,
  type TreasuryPaymentChannel,
  type TreasuryTransactionExecutor,
} from '../../../common/utils/treasury-transaction-writer';
import { AuditService, AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AccountingPostingService, AccountingTenantFoundationService } from './van-common.util';
import { reclassifyFieldSaleChannelImpl, type ReclassifyFieldSalePayload } from './van-sale-channel-reclassify.helper';

/**
 * INV-VAN-PAYMENT-REVERSAL-AUDIT: a field collection is a posted
 * money document — it is never deleted or edited to fix a
 * duplicate/wrong entry. The supervisor reverses it from the
 * reversals page with supervisor password + a MANDATORY reason;
 * the server posts a mirror journal keyed on the original payment
 * (source_type van_field_collection_reversal, reversal_of the
 * collection journal), restores the customer debt through the
 * canonical subledger writer, drops the trip cash/transfer counter
 * the collection raised, and writes an audit row naming the actor.
 * The original customer_payments row stays byte-identical; a
 * second reversal of the same payment is refused. Only an OPEN,
 * unsubmitted trip can be reversed — after settlement the cash
 * already cleared custody, so correction is an accounting
 * settlement, never a silent counter edit.
 *
 * The same service serves the one reversals page: cancelled
 * invoices, approved field returns and reversed collections in
 * one list with date/time, rep, customer, actor and reason.
 */
@Injectable()
export class VanPaymentReversalService {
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

  async reverseFieldCollection(
    tenantId: string,
    accountId: string,
    paymentId: number,
    payload: { supervisorPassword: string; reason: string },
    auth: AuthContext,
  ) {
    const reason = String(payload.reason || '').trim();
    if (reason.length < 3) {
      throw new AppError('سبب عكس الدفعة إجباري — اكتب سبباً واضحاً قبل التأكيد', 'REVERSAL_REASON_REQUIRED', 400);
    }
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError('يرجى إدخال كلمة مرور المشرف لتأكيد عكس الدفعة', 'SUPERVISOR_PASSWORD_REQUIRED', 400);
    }
    const authorized = await authorizeManagerSecret(this.db, auth, payload.supervisorPassword);

    return await this.db.transaction().execute(async (trx) => {
      const trxAny: Kysely<any> = trx;
      const payment = await trxAny
        .selectFrom('customer_payments')
        .selectAll()
        .where('id', '=', paymentId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!payment || !payment.van_trip_id || !payment.rep_id) {
        throw new AppError('دفعة التحصيل الميداني غير موجودة', 'PAYMENT_NOT_FOUND', 404);
      }
      const amount = Number(payment.amount || 0);
      if (!(amount > 0)) {
        throw new AppError('قيمة الدفعة غير صالحة للعكس', 'PAYMENT_NOT_REVERSIBLE', 409);
      }

      const priorReversal = await trxAny
        .selectFrom('journal_entries')
        .select(['id'])
        .where('source_type', '=', 'van_field_collection_reversal')
        .where('source_id', '=', paymentId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (priorReversal) {
        throw new AppError('تم عكس هذه الدفعة مسبقاً ولا يمكن تكرار العكس.', 'PAYMENT_ALREADY_REVERSED', 409);
      }

      const trip = await trxAny
        .selectFrom('van_sales_trips')
        .selectAll()
        .where('id', '=', Number(payment.van_trip_id))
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
          'تم إغلاق رحلة الدفعة أو تقديمها للتصفية — يتم عكس الدفعة بعد التصفية عبر تسوية محاسبية من الإدارة.',
          'TRIP_ALREADY_SETTLED',
          409,
        );
      }

      const customer = await trxAny
        .selectFrom('customers')
        .select(['id', 'name'])
        .where('id', '=', Number(payment.customer_id))
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!customer) throw new AppError('العميل غير موجود', 'CUSTOMER_NOT_FOUND', 404);

      const rep = await trxAny
        .selectFrom('delivery_representatives')
        .select(['id', 'name'])
        .where('id', '=', Number(payment.rep_id))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();

      const channel = String(payment.payment_channel || 'cash');
      const electronic = channel !== 'cash';
      const receiptNo = String(payment.note || '').match(/#([A-Z0-9-]+)/)?.[1] || `#${paymentId}`;

      const applied = await applyCustomerSubledgerEntry(
        trx as unknown as Parameters<typeof applyCustomerSubledgerEntry>[0],
        {
          customerId: Number(payment.customer_id),
          entryType: 'customer_collection_reversal',
          amount,
          note: `عكس تحصيل ميداني ${receiptNo} — السبب: ${reason}`,
          referenceType: 'van_collection_reversal',
          referenceId: paymentId,
          vanTripId: Number(payment.van_trip_id),
          tenantId,
          accountId,
        },
      );

      await trxAny
        .updateTable('van_sales_trips')
        .set(
          electronic
            ? {
                total_instapay_collections: sql`COALESCE(total_instapay_collections, 0) - ${amount}`,
                updated_at: sql`NOW()`,
              }
            : { cash_collected: sql`COALESCE(cash_collected, 0) - ${amount}`, updated_at: sql`NOW()` },
        )
        .where('id', '=', Number(trip.id))
        .where('tenant_id', '=', tenantId)
        .execute();

      const vanLoc = trip.van_location_id
        ? await trxAny
            .selectFrom('stock_locations')
            .select(['branch_id'])
            .where('id', '=', Number(trip.van_location_id))
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()
        : null;

      const journal = await this.accountingPosting.postVanFieldCollection(
        trx,
        paymentId,
        {
          amount,
          customerId: Number(payment.customer_id),
          branchId: vanLoc?.branch_id ? Number(vanLoc.branch_id) : null,
          locationId: trip.van_location_id ? Number(trip.van_location_id) : null,
          paymentMethod: electronic ? 'instapay' : 'cash',
          repId: Number(payment.rep_id),
          repName: rep?.name || null,
          reversalReason: reason,
        },
        auth,
      );
      if (!journal.posted) {
        throw new AppError('تم عكس هذه الدفعة مسبقاً ولا يمكن تكرار العكس.', 'PAYMENT_ALREADY_REVERSED', 409);
      }

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'عكس تحصيل ميداني',
          `عكس المشرف ${authorized.authorizedByName} تحصيلاً بقيمة ${amount} (${channel}) من العميل ${customer.name} (#${Number(payment.customer_id)}) سجّله المندوب ${rep?.name || payment.rep_id} (#${Number(payment.rep_id)}) على الرحلة #${Number(payment.van_trip_id)} — إيصال ${receiptNo}، السبب: ${reason}. الدفعة الأصلية لم تُحذف.`,
          { userId: auth.userId ?? null, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_COLLECTION_REVERSED },
        );
      }

      return {
        ok: true,
        paymentId,
        receiptNo,
        amount,
        customerName: customer.name,
        repName: rep?.name || null,
        newBalance: applied.balanceAfter,
        journalEntryId: journal.journalEntryId,
      };
    });
  }

  /** Collections the supervisor may still reverse (open trips, not yet reversed). */
  async listReversibleCollections(tenantId: string) {
    const rows = await this.anyDb
      .selectFrom('customer_payments as cp')
      .innerJoin('van_sales_trips as vt', (join: any) =>
        join.onRef('vt.id', '=', 'cp.van_trip_id').onRef('vt.tenant_id', '=', 'cp.tenant_id'),
      )
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'cp.customer_id').onRef('c.tenant_id', '=', 'cp.tenant_id'),
      )
      .leftJoin('delivery_representatives as r', (join: any) =>
        join.onRef('r.id', '=', 'cp.rep_id').onRef('r.tenant_id', '=', 'cp.tenant_id'),
      )
      .select([
        'cp.id as id',
        'cp.amount as amount',
        'cp.payment_channel as channel',
        'cp.note as note',
        'cp.created_at as originalAt',
        'cp.created_at as createdAt',
        'cp.van_trip_id as tripId',
        'c.name as customerName',
        'r.name as repName',
      ])
      .where('cp.tenant_id', '=', tenantId)
      .where('cp.van_trip_id', 'is not', null)
      .where('vt.status', '=', 'open')
      .where(sql<boolean>`COALESCE(vt.settlement_status, '') NOT IN ('settled', 'submitted_by_rep')`)
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM journal_entries je WHERE je.tenant_id = cp.tenant_id AND je.source_type = 'van_field_collection_reversal' AND je.source_id = cp.id)`,
      )
      .orderBy('cp.created_at', 'desc')
      .limit(50)
      .execute();
    return (rows || []).map((row: any) => ({
      id: Number(row.id),
      amount: Number(row.amount || 0),
      channel: row.channel || 'cash',
      receiptNo: String(row.note || '').match(/#([A-Z0-9-]+)/)?.[1] || `#${row.id}`,
      createdAt: row.createdAt,
      tripId: Number(row.tripId),
      customerName: row.customerName || '',
      repName: row.repName || '',
    }));
  }

  /**
   * One reversals list: cancelled van invoices, approved field
   * returns, reversed collections. Filters: type, from/to date,
   * rep name, customer name, actor name (all substring, Arabic-safe
   * via ILIKE on the stored names).
   */
  async listReversals(
    tenantId: string,
    filters: { type?: string; from?: string; to?: string; rep?: string; customer?: string; actor?: string },
  ) {
    const type = String(filters.type || 'all');
    const items: any[] = [];

    if (type === 'all' || type === 'invoice_cancel') {
      const rows = await this.anyDb
        .selectFrom('sales as s')
        .leftJoin('van_sales_trips as vt', (join: any) =>
          join.onRef('vt.id', '=', 's.van_trip_id').onRef('vt.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('delivery_representatives as r', (join: any) =>
          join.onRef('r.id', '=', 'vt.rep_id').onRef('r.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
        )
        .leftJoin('users as u', (join: any) =>
          join.onRef('u.id', '=', 's.cancelled_by').onRef('u.tenant_id', '=', 's.tenant_id'),
        )
        .select([
          's.id as id',
          's.doc_no as docNo',
          's.total as amount',
          's.cancelled_at as at',
          's.created_at as originalAt',
          's.cancel_reason as reason',
          'r.name as repName',
          'c.name as customerName',
          's.customer_name as saleCustomerName',
          'u.display_name as actorName',
          'u.username as actorUsername',
        ])
        .where('s.tenant_id', '=', tenantId)
        .where('s.status', '=', 'cancelled')
        .where('s.van_trip_id', 'is not', null)
        .orderBy('s.cancelled_at', 'desc')
        .limit(200)
        .execute();
      for (const row of rows || []) {
        items.push({
          kind: 'invoice_cancel',
          id: Number(row.id),
          docNo: row.docNo || `#${row.id}`,
          amount: Number(row.amount || 0),
          at: row.at,
          originalAt: row.originalAt || null,
          reason: row.reason || '',
          repName: row.repName || '',
          customerName: row.customerName || row.saleCustomerName || '',
          actorName: row.actorName || row.actorUsername || '',
        });
      }
    }

    if (type === 'all' || type === 'field_return') {
      const rows = await this.anyDb
        .selectFrom('van_field_returns as fr')
        .leftJoin('delivery_representatives as r', (join: any) =>
          join.onRef('r.id', '=', 'fr.rep_id').onRef('r.tenant_id', '=', 'fr.tenant_id'),
        )
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 'fr.customer_id').onRef('c.tenant_id', '=', 'fr.tenant_id'),
        )
        .leftJoin('users as u', (join: any) =>
          join.onRef('u.id', '=', 'fr.approved_by').onRef('u.tenant_id', '=', 'fr.tenant_id'),
        )
        .select([
          'fr.id as id',
          'fr.doc_no as docNo',
          'fr.total_amount as amount',
          'fr.approved_at as at',
          'fr.created_at as createdAt',
          'fr.return_reason as reason',
          'fr.notes as notes',
          'r.name as repName',
          'c.name as customerName',
          'u.display_name as actorName',
          'u.username as actorUsername',
        ])
        .where('fr.tenant_id', '=', tenantId)
        .where('fr.status', '=', 'approved')
        .orderBy('fr.approved_at', 'desc')
        .limit(200)
        .execute();
      for (const row of rows || []) {
        items.push({
          kind: 'field_return',
          id: Number(row.id),
          docNo: row.docNo || `#${row.id}`,
          amount: Number(row.amount || 0),
          at: row.at || row.createdAt,
          originalAt: row.createdAt || null,
          reason: row.reason || row.notes || '',
          repName: row.repName || '',
          customerName: row.customerName || '',
          actorName: row.actorName || row.actorUsername || '',
        });
      }
    }

    if (type === 'all' || type === 'payment_reversal') {
      const rows = await this.anyDb
        .selectFrom('journal_entries as je')
        .innerJoin('customer_payments as cp', (join: any) =>
          join.onRef('cp.id', '=', 'je.source_id').onRef('cp.tenant_id', '=', 'je.tenant_id'),
        )
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 'cp.customer_id').onRef('c.tenant_id', '=', 'je.tenant_id'),
        )
        .leftJoin('delivery_representatives as r', (join: any) =>
          join.onRef('r.id', '=', 'cp.rep_id').onRef('r.tenant_id', '=', 'je.tenant_id'),
        )
        .leftJoin('users as u', (join: any) =>
          join.onRef('u.id', '=', 'je.created_by').onRef('u.tenant_id', '=', 'je.tenant_id'),
        )
        .select([
          'je.id as id',
          'je.description as description',
          'je.created_at as at',
          'cp.amount as amount',
          'cp.note as note',
          'cp.created_at as originalAt',
          'r.name as repName',
          'c.name as customerName',
          'u.display_name as actorName',
          'u.username as actorUsername',
        ])
        .where('je.tenant_id', '=', tenantId)
        .where('je.source_type', '=', 'van_field_collection_reversal')
        .orderBy('je.created_at', 'desc')
        .limit(200)
        .execute();
      for (const row of rows || []) {
        const reasonMatch = String(row.description || '').match(/السبب:\s*(.+?)(?:\s*-\s*المندوب\s|\s*\(المندوب|\s*$)/);
        items.push({
          kind: 'payment_reversal',
          id: Number(row.id),
          docNo: String(row.note || '').match(/#([A-Z0-9-]+)/)?.[1] || `#${row.id}`,
          amount: Number(row.amount || 0),
          at: row.at,
          originalAt: row.originalAt || null,
          reason: reasonMatch?.[1]?.trim() || '',
          repName: row.repName || '',
          customerName: row.customerName || '',
          actorName: row.actorName || row.actorUsername || '',
        });
      }
    }

    if (type === 'all' || type === 'late_discount') {
      const rows = await this.anyDb
        .selectFrom('van_late_discounts as ld')
        .leftJoin('sales as s', (join: any) =>
          join.onRef('s.id', '=', 'ld.sale_id').onRef('s.tenant_id', '=', 'ld.tenant_id'),
        )
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 'ld.customer_id').onRef('c.tenant_id', '=', 'ld.tenant_id'),
        )
        .leftJoin('delivery_representatives as r', (join: any) =>
          join.onRef('r.id', '=', 'ld.rep_id').onRef('r.tenant_id', '=', 'ld.tenant_id'),
        )
        .leftJoin('users as u', (join: any) =>
          join.onRef('u.id', '=', 'ld.approved_by').onRef('u.tenant_id', '=', 'ld.tenant_id'),
        )
        .select([
          'ld.id as id',
          'ld.amount as amount',
          'ld.created_at as at',
          'ld.reason as reason',
          's.doc_no as docNo',
          's.created_at as originalAt',
          's.customer_name as saleCustomerName',
          'r.name as repName',
          'c.name as customerName',
          'u.display_name as actorName',
          'u.username as actorUsername',
        ])
        .where('ld.tenant_id', '=', tenantId)
        .orderBy('ld.created_at', 'desc')
        .limit(200)
        .execute();
      for (const row of rows || []) {
        items.push({
          kind: 'late_discount',
          id: Number(row.id),
          docNo: row.docNo || `#${row.id}`,
          amount: Number(row.amount || 0),
          at: row.at,
          originalAt: row.originalAt || null,
          reason: row.reason || '',
          repName: row.repName || '',
          customerName: row.customerName || row.saleCustomerName || '',
          actorName: row.actorName || row.actorUsername || '',
        });
      }
    }

    const from = filters.from ? new Date(filters.from).getTime() : null;
    const to = filters.to ? new Date(filters.to).getTime() + 24 * 60 * 60 * 1000 - 1 : null;
    const includes = (value: string, needle?: string) =>
      !needle ||
      String(value || '')
        .toLowerCase()
        .includes(String(needle).trim().toLowerCase());
    return items
      .filter((item) => {
        const at = item.at ? new Date(item.at).getTime() : 0;
        if (from !== null && at < from) return false;
        if (to !== null && at > to) return false;
        return (
          includes(item.repName, filters.rep) &&
          includes(item.customerName, filters.customer) &&
          includes(item.actorName, filters.actor)
        );
      })
      .sort((a, b) => new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime())
      .slice(0, 200)
      .map((item) => ({
        ...item,
        // Time gap original -> reversal: a cancel minutes after
        // the sale reads differently from one hours later.
        gapMinutes:
          item.at && item.originalAt
            ? Math.max(0, Math.round((new Date(item.at).getTime() - new Date(item.originalAt).getTime()) / 60000))
            : null,
      }));
  }

  /** Reversals this calendar month per rep — a pattern counter, not a verdict. */
  async monthlyReversalCounts(tenantId: string) {
    const items = await this.listReversals(tenantId, { type: 'all' });
    const now = new Date();
    const counts = new Map<string, number>();
    for (const item of items) {
      const at = item.at ? new Date(item.at) : null;
      if (!at || at.getFullYear() !== now.getFullYear() || at.getMonth() !== now.getMonth()) continue;
      const rep = item.repName || 'بدون مندوب';
      counts.set(rep, (counts.get(rep) || 0) + 1);
    }
    return [...counts.entries()].map(([repName, count]) => ({ repName, count })).sort((a, b) => b.count - a.count);
  }

  /**
   * Reclassifies the payment channel of an open-trip field collection (e.g. cash <-> instapay/wallet/bank)
   * in ONE atomic step without polluting the customer's subledger statement.
   *
   * - Refuses settled or submitted trips and already-reversed collections.
   * - Leaves customer balance and customer_ledger untouched (the customer paid the same amount).
   * - When crossing cash <-> electronic, updates van_sales_trips counters, posts an immutable
   *   GL reclassification journal (Dr Bank 1120 / Cr Rep Custody 1130 or mirror), and writes
   *   the matching bank treasury_transactions row so TREASURY_GL_RECONCILIATION stays zero-drift.
   * - Admin/super_admin may execute directly; other supervisors confirm via supervisorPassword.
   */
  async reclassifyFieldCollectionChannel(
    tenantId: string,
    accountId: string,
    paymentId: number,
    payload: {
      newChannel: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';
      reason: string;
      transferReference?: string;
      supervisorPassword?: string;
    },
    auth: AuthContext,
  ) {
    const reason = String(payload.reason || '').trim();
    if (reason.length < 3) {
      throw new AppError('سبب تغيير قناة التحصيل إجباري — اكتب سبباً واضحاً', 'RECLASSIFY_REASON_REQUIRED', 400);
    }
    let actorLabel = auth.username || String(auth.userId || '');
    const isAdmin = auth.role === 'admin' || auth.role === 'super_admin';
    if (!isAdmin || String(payload.supervisorPassword || '').trim()) {
      if (!String(payload.supervisorPassword || '').trim()) {
        throw new AppError(
          'يرجى إدخال كلمة مرور المشرف لتأكيد تغيير قناة التحصيل',
          'SUPERVISOR_PASSWORD_REQUIRED',
          400,
        );
      }
      const authorized = await authorizeManagerSecret(this.db, auth, payload.supervisorPassword!);
      actorLabel = authorized.authorizedByName;
    }

    const toTreasuryChannel = (ch: string): TreasuryPaymentChannel =>
      ch === 'instapay' ? 'instapay' : ch === 'vodafone_cash' || ch === 'wallet' ? 'wallet' : 'bank';

    const channelLabelAr = (ch: string): string =>
      ch === 'cash'
        ? 'نقدي (كاش)'
        : ch === 'instapay'
          ? 'إنستاباي'
          : ch === 'vodafone_cash' || ch === 'wallet'
            ? 'محفظة إلكترونية'
            : 'تحويل بنكي';

    return await this.db.transaction().execute(async (trx) => {
      const trxAny: Kysely<any> = trx;
      const payment = await trxAny
        .selectFrom('customer_payments')
        .selectAll()
        .where('id', '=', paymentId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!payment || !payment.van_trip_id || !payment.rep_id) {
        throw new AppError('دفعة التحصيل الميداني غير موجودة', 'PAYMENT_NOT_FOUND', 404);
      }
      const amount = Number(payment.amount || 0);
      if (!(amount > 0)) {
        throw new AppError('قيمة الدفعة غير صالحة لإعادة التصنيف', 'PAYMENT_NOT_REVERSIBLE', 409);
      }

      const priorReversal = await trxAny
        .selectFrom('journal_entries')
        .select(['id'])
        .where('source_type', '=', 'van_field_collection_reversal')
        .where('source_id', '=', paymentId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (priorReversal) {
        throw new AppError('لا يمكن تغيير قناة دفعة تم عكسها مسبقاً', 'PAYMENT_ALREADY_REVERSED', 409);
      }

      const trip = await trxAny
        .selectFrom('van_sales_trips')
        .selectAll()
        .where('id', '=', Number(payment.van_trip_id))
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
          'تم إغلاق رحلة الدفعة أو تقديمها للتصفية — لا يمكن تعديل قناة التحصيل بعد التصفية',
          'TRIP_ALREADY_SETTLED',
          409,
        );
      }

      const oldChannel = String(payment.payment_channel || 'cash')
        .trim()
        .toLowerCase();
      const newChannel = String(payload.newChannel || '')
        .trim()
        .toLowerCase();
      if (oldChannel === newChannel) {
        throw new AppError('القناة الجديدة مطابقة للقناة المسجلة حالياً', 'SAME_PAYMENT_CHANNEL', 400);
      }

      const wasElectronic = oldChannel !== 'cash';
      const nowElectronic = newChannel !== 'cash';
      const nextTransferRef = nowElectronic
        ? String(payload.transferReference || '').trim() || payment.transfer_reference || null
        : null;

      await trxAny
        .updateTable('customer_payments')
        .set({
          payment_channel: newChannel,
          transfer_reference: nextTransferRef,
          transfer_review_status: nowElectronic ? 'pending_review' : null,
          transfer_reviewed_by: null,
          transfer_reviewed_at: null,
        })
        .where('id', '=', paymentId)
        .where('tenant_id', '=', tenantId)
        .execute();

      let journalEntryId: number | null = null;
      if (wasElectronic !== nowElectronic) {
        await trxAny
          .updateTable('van_sales_trips')
          .set(
            nowElectronic
              ? {
                  cash_collected: sql`COALESCE(cash_collected, 0) - ${amount}`,
                  total_instapay_collections: sql`COALESCE(total_instapay_collections, 0) + ${amount}`,
                  updated_at: sql`NOW()`,
                }
              : {
                  cash_collected: sql`COALESCE(cash_collected, 0) + ${amount}`,
                  total_instapay_collections: sql`COALESCE(total_instapay_collections, 0) - ${amount}`,
                  updated_at: sql`NOW()`,
                },
          )
          .where('id', '=', Number(trip.id))
          .where('tenant_id', '=', tenantId)
          .execute();

        await this.accountingPosting.ensureTenantFoundationForScope(trx, { tenantId, accountId });
        const settings = await trxAny
          .selectFrom('accounting_settings')
          .select(['bank_account_id', 'customer_receivable_account_id'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', 1)
          .executeTakeFirst();
        const bankAccountId =
          Number(settings?.bank_account_id || 0) ||
          (await this.accountingPosting.resolveSystemAccountByCode(trx, tenantId, '1120'));
        const receivableAccountId =
          Number(settings?.customer_receivable_account_id || 0) ||
          (await this.accountingPosting.resolveSystemAccountByCode(trx, tenantId, '1130'));

        const vanLoc = trip.van_location_id
          ? await trxAny
              .selectFrom('stock_locations')
              .select(['branch_id'])
              .where('id', '=', Number(trip.van_location_id))
              .where('tenant_id', '=', tenantId)
              .executeTakeFirst()
          : null;
        const branchId = vanLoc?.branch_id ? Number(vanLoc.branch_id) : null;
        const locationId = trip.van_location_id ? Number(trip.van_location_id) : null;

        const desc = `إعادة تصنيف قناة تحصيل ميداني #${paymentId} (${channelLabelAr(oldChannel)} ← ${channelLabelAr(newChannel)}) — السبب: ${reason}`;
        journalEntryId = await this.accountingPosting.postDomainJournal(trx, {
          sourceType: 'van_field_collection_reclassification',
          sourceId: paymentId,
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
                  description: `تحويل عهدة نقدية مندوب إلى تحصيل إلكتروني — دفعة #${paymentId}`,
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
                  description: `إعادة تصنيف تحصيل إلكتروني إلى عهدة نقدية مندوب — دفعة #${paymentId}`,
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

        await recordTreasuryTransaction(trx as unknown as TreasuryTransactionExecutor, {
          tenantId,
          accountId,
          txnType: 'van_field_collection_reclassification',
          amount: nowElectronic ? amount : -amount,
          note: desc,
          referenceType: 'van_field_collection_reclassification',
          referenceId: paymentId,
          branchId,
          locationId,
          createdBy: auth.userId ?? null,
          paymentChannel: toTreasuryChannel(nowElectronic ? newChannel : oldChannel),
          chartAccountId: bankAccountId,
          requestKey: `van-col-reclass:${paymentId}:${journalEntryId}`,
        });
      }

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'إعادة تصنيف قناة تحصيل ميداني',
          `عدّل ${actorLabel} قناة التحصيل الميداني #${paymentId} بمبلغ ${amount} على الرحلة #${Number(payment.van_trip_id)} من (${channelLabelAr(oldChannel)}) إلى (${channelLabelAr(newChannel)})${nextTransferRef ? ` — مرجع ${nextTransferRef}` : ''} — السبب: ${reason}`,
          { userId: auth.userId ?? null, tenantId, accountId },
        );
      }

      return {
        ok: true,
        paymentId,
        oldChannel,
        newChannel,
        amount,
        transferReference: nextTransferRef,
        journalEntryId,
      };
    });
  }

  async reclassifyFieldSaleChannel(
    tenantId: string,
    accountId: string,
    saleId: number,
    payload: ReclassifyFieldSalePayload,
    auth: AuthContext,
  ) {
    return reclassifyFieldSaleChannelImpl(
      { db: this.db, accountingPosting: this.accountingPosting, audit: this.audit },
      tenantId,
      accountId,
      saleId,
      payload,
      auth,
    );
  }
}
