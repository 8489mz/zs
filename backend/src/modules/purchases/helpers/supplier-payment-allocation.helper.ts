import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { getTenantTimezone, todayTenantDate } from '../../../common/utils/tenant-timezone.util';

/**
 * Prompt 6 [P3, P12] — supplier payment allocation.
 *
 * A settled supplier payment (or an applied advance) must land on real
 * purchase invoices: payment_allocations rows + purchases.paid_amount
 * move in the SAME transaction as the payment, oldest posted credit
 * invoice first. Remainder that belongs to non-invoice payables
 * (supplier bills, landed costs, opening balance) stays unallocated —
 * it is never forced onto an unrelated invoice.
 *
 * Hand-DDL safe: when payment_allocations does not exist in a test
 * harness the allocation is skipped (paid_amount still moves when the
 * purchases table carries it, read via to_jsonb).
 */

export interface SupplierAllocationResult {
  allocated: number;
  unallocated: number;
  allocations: Array<{ purchaseId: number; amount: number }>;
}

async function allocationsTableExists(trx: Kysely<Database>): Promise<boolean> {
  const reg = await sql<{ reg: string | null }>`SELECT to_regclass('payment_allocations')::text AS reg`.execute(trx);
  return Boolean(reg.rows[0]?.reg);
}

export async function allocateSupplierPaymentToInvoices(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    accountId: string;
    supplierId: number;
    paymentId: number;
    amount: number;
    userId: number | null;
    /** P12: allocate only to this invoice (advance application). */
    onlyPurchaseId?: number;
    /** P12: refuse when amount exceeds the target invoice remainder. */
    requireFullAllocation?: boolean;
  },
): Promise<SupplierAllocationResult> {
  const amount = Number(params.amount || 0);
  const result: SupplierAllocationResult = { allocated: 0, unallocated: amount, allocations: [] };
  if (!(amount > 0)) return result;

  let query = trx
    .selectFrom('purchases')
    .select([
      'id',
      'total',
      sql<number>`COALESCE(NULLIF(to_jsonb(purchases)->>'paid_amount', '')::numeric, 0)`.as('paid_amount'),
    ])
    .where('tenant_id', '=', params.tenantId)
    .where('supplier_id', '=', params.supplierId)
    .where('status', '=', 'posted')
    // Liquidation 2 [P3a]: a cash purchase was settled at receipt and
    // its paid_amount is never stamped by that settlement, so it is
    // never an allocation candidate — allocating a supplier payment
    // onto it would settle the same payable twice.
    .where('payment_type', '=', 'credit')
    .orderBy('id', 'asc')
    .forUpdate();
  if (params.onlyPurchaseId) query = query.where('id', '=', params.onlyPurchaseId);
  const invoices = await query.execute();

  const hasAllocations = await allocationsTableExists(trx);
  // allocation_date is NOT NULL with no default (0329): stamp the
  // tenant business date, exactly like the accounting allocation
  // writer. The settings probe keeps hand-DDL harnesses (no settings
  // table) from poisoning the transaction with a failed lookup.
  let allocationDate = todayTenantDate(process.env.BUSINESS_TIMEZONE || 'Africa/Cairo', new Date());
  if (hasAllocations) {
    const settingsReg = await sql<{ reg: string | null }>`SELECT to_regclass('settings')::text AS reg`.execute(trx);
    if (settingsReg.rows[0]?.reg) {
      allocationDate = todayTenantDate(await getTenantTimezone(trx, params.tenantId), new Date());
    }
  }
  let remaining = amount;
  for (const invoice of invoices) {
    if (remaining <= 0.0005) break;
    const remainder = Number(invoice.total || 0) - Number(invoice.paid_amount || 0);
    if (!(remainder > 0.0005)) continue;
    const allocated = Math.min(remainder, remaining);
    if (hasAllocations) {
      await trx
        .insertInto('payment_allocations')
        .values({
          tenant_id: params.tenantId,
          account_id: params.accountId,
          partner_type: 'supplier',
          partner_id: params.supplierId,
          payment_type: 'supplier_payment',
          payment_id: params.paymentId,
          invoice_type: 'purchase',
          invoice_id: Number(invoice.id),
          allocated_amount: allocated,
          allocation_date: allocationDate,
          notes: 'Prompt 6 supplier payment allocation',
          created_by: params.userId,
        })
        .execute();
    }
    await trx
      .updateTable('purchases')
      .set({ paid_amount: sql<number>`COALESCE(paid_amount, 0) + ${allocated}` })
      .where('id', '=', Number(invoice.id))
      .where('tenant_id', '=', params.tenantId)
      .execute();
    result.allocations.push({ purchaseId: Number(invoice.id), amount: allocated });
    result.allocated += allocated;
    remaining -= allocated;
  }
  result.unallocated = Math.max(0, remaining);
  if (params.requireFullAllocation && result.unallocated > 0.0005) {
    throw new AppError(
      'Advance application exceeds the posted invoice remainder',
      'SUPPLIER_ADVANCE_EXCEEDS_INVOICE_REMAINDER',
      422,
    );
  }
  return result;
}

/** Prompt 6 [P3]: settled allocations block purchase cancellation. */
export async function assertPurchaseHasNoSettledAllocations(
  trx: Kysely<Database>,
  tenantId: string,
  purchaseId: number,
): Promise<void> {
  if (!(await allocationsTableExists(trx))) return;
  const row = await trx
    .selectFrom('payment_allocations')
    .select(sql<number>`COALESCE(SUM(allocated_amount), 0)`.as('settled'))
    .where('tenant_id', '=', tenantId)
    .where('invoice_type', '=', 'purchase')
    .where('invoice_id', '=', purchaseId)
    .executeTakeFirst();
  if (Number(row?.settled || 0) > 0.0005) {
    throw new AppError(
      'Purchase invoice has settled supplier payments and cannot be cancelled',
      'PURCHASE_HAS_SETTLED_PAYMENTS',
      409,
    );
  }
}
