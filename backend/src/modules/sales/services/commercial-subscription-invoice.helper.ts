import { Kysely, sql } from 'kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { formatDailyDocumentNumber, getDailyDocumentPrefix } from '../../../common/utils/document-number.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import type { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { currencyMoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import {
  calculateNextBillingDate,
  calculateSubscriptionLineTotals,
  calculateSubscriptionTotals,
  evaluateSubscriptionBillingStatus,
} from '../engines/subscription-billing.engine';
import type { SalesFinanceService } from './sales-finance.service';

export interface SubscriptionInvoiceDeps {
  db: Kysely<Database>;
  finance: SalesFinanceService;
  accountingPosting: AccountingPostingService;
}

/**
 * INV-SUBSCRIPTION-INVOICE-ATOMIC: one contract, one transaction. The
 * contract row is locked and its due state re-read under the lock; the
 * sale, its lines, the receivable and the journal commit together or not
 * at all. Returns the invoice number, or null when nothing is due.
 */
export async function generateSubscriptionInvoice(
  deps: SubscriptionInvoiceDeps,
  auth: AuthContext,
  subscriptionId: string,
  todayKey: string,
  now: Date,
): Promise<string | null> {
  const scope = requireTenantScope(auth);
  const tenantId = scope.tenantId;

  return deps.db.transaction().execute(async (trx: any) => {
    const sub = await trx
      .selectFrom('commercial_subscriptions')
      .selectAll()
      .where('id', '=', subscriptionId)
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .where('next_billing_date', '<=', todayKey)
      .forUpdate()
      .executeTakeFirst();
    if (!sub) return null;

    const evalStatus = evaluateSubscriptionBillingStatus(
      {
        status: sub.status,
        nextBillingDate: sub.next_billing_date,
        startDate: sub.start_date,
        endDate: sub.end_date,
        autoRenew: sub.auto_renew,
      },
      now,
    );
    if (!evalStatus.isDueForBilling) {
      if (evalStatus.isExpired) {
        await trx
          .updateTable('commercial_subscriptions')
          .set({ status: 'expired', updated_at: now })
          .where('id', '=', sub.id)
          .where('tenant_id', '=', tenantId)
          .execute();
      }
      return null;
    }

    const lines = await trx
      .selectFrom('commercial_subscription_lines')
      .selectAll()
      .where('subscription_id', '=', sub.id)
      .where('tenant_id', '=', tenantId)
      .execute();

    const productIds = lines.map((line: any) => Number(line.product_id || 0)).filter((id: number) => id > 0);
    const products = productIds.length
      ? await trx
          .selectFrom('products')
          .select(['id', 'name', 'item_type'])
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', productIds)
          .execute()
      : [];
    const productById = new Map<number, any>(products.map((p: any) => [Number(p.id), p]));
    for (const line of lines as any[]) {
      if (!line.product_id) continue;
      const product = productById.get(Number(line.product_id));
      if (product?.item_type !== 'service') {
        throw new AppError(
          `لا يمكن توليد فاتورة دورية لسطر مرتبط بصنف مخزني (${product?.name || line.description}). اربط السطر بصنف خدمة.`,
          'SUBSCRIPTION_STOCK_LINE_UNSUPPORTED',
          400,
        );
      }
    }

    const digits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));
    // Stored rows carry snake_case columns; the engine takes camelCase inputs.
    const inputs = (lines as any[]).map((line) => ({
      quantity: line.quantity,
      unitPrice: line.unit_price,
      taxRate: Number(line.tax_rate || 0),
    }));
    const totals = calculateSubscriptionTotals(inputs, digits);

    // Collision-proof, tenant+day-scoped SUB-INV sequence under a fail-closed advisory lock.
    const businessTz = await getTenantTimezone(trx, tenantId);
    const dailyPrefix = getDailyDocumentPrefix('SUB-INV', now, businessTz);
    await sql`SELECT pg_advisory_xact_lock(hashtext('daily_seq:sales'), hashtext(${tenantId + ':' + dailyPrefix}))`.execute(
      trx,
    );
    const seqRes = await trx
      .selectFrom('sales')
      .select(
        sql<number>`COALESCE(MAX(
          CASE WHEN doc_no ~ ${'^' + dailyPrefix + '[0-9]{1,8}$'}
               THEN CAST(SUBSTRING(doc_no FROM LENGTH(${dailyPrefix}) + 1) AS INTEGER)
               ELSE 0 END
        ), 0)`.as('last_seq'),
      )
      .where('tenant_id', '=', tenantId)
      .where('doc_no', 'like', `${dailyPrefix}%`)
      .executeTakeFirst();
    const invNumber = formatDailyDocumentNumber('SUB-INV', Number(seqRes?.last_seq || 0) + 1, now, 4, businessTz);

    const saleInsert = await trx
      .insertInto('sales')
      .values({
        tenant_id: tenantId,
        account_id: scope.accountId,
        customer_id: sub.customer_id,
        total: totals.grandTotal,
        subtotal: totals.subtotal,
        tax_amount: totals.taxTotal,
        tax_rate: Math.max(0, ...inputs.map((line) => line.taxRate)),
        prices_include_tax: false,
        paid_amount: 0,
        payment_type: 'credit',
        payment_channel: 'credit',
        status: 'posted',
        doc_no: invNumber,
        order_type: 'retail',
        note: `فاتورة دورية آلية لعقد اشتراك رقم: ${sub.contract_number}`,
        created_by: auth.userId,
        created_at: now,
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const saleId = Number(saleInsert.id);

    for (const [index, line] of (lines as any[]).entries()) {
      const input = inputs[index];
      const lineTotals = calculateSubscriptionLineTotals(input.quantity, input.unitPrice, input.taxRate, digits);
      const product = line.product_id ? productById.get(Number(line.product_id)) : null;
      await trx
        .insertInto('sale_items')
        .values({
          sale_id: saleId,
          product_id: line.product_id || null,
          product_name: product?.name || line.description || '',
          qty: input.quantity,
          unit_price: input.unitPrice,
          line_total: lineTotals.netAmount,
          line_discount: 0,
          net_unit_price: input.unitPrice,
          net_line_total: lineTotals.netAmount,
          allocated_discount: 0,
          allocated_tax: lineTotals.taxAmount,
          unit_name: 'خدمة',
          unit_multiplier: 1,
          cost_price: 0,
          price_type: 'retail',
          notes: line.description || '',
          modifiers: '[]',
          serials: '[]',
          tenant_id: tenantId,
          account_id: scope.accountId,
        })
        .execute();
    }

    await deps.finance.createCustomerLedgerEntry(
      trx,
      Number(sub.customer_id),
      totals.grandTotal,
      `فاتورة دورية ${invNumber} لعقد اشتراك ${sub.contract_number}`,
      saleId,
      auth,
    );

    const posting = await deps.accountingPosting.postSale(trx, saleId, auth);
    if (!posting?.journalEntryId) {
      throw new AppError('تعذر إنشاء القيد المحاسبي للفاتورة الدورية', 'SUBSCRIPTION_POSTING_FAILED', 500);
    }

    await trx
      .updateTable('commercial_subscriptions')
      .set({
        next_billing_date: calculateNextBillingDate(sub.next_billing_date, sub.billing_period),
        last_generated_invoice_id: saleId,
        last_generated_at: now,
        invoices_count: Number(sub.invoices_count || 0) + 1,
        updated_at: now,
      })
      .where('id', '=', sub.id)
      .where('tenant_id', '=', tenantId)
      .execute();

    return invNumber;
  });
}
