import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { normalizeBillNumber } from '../engines/duplicate-bill-detector.engine';
import { AppError } from '../../../common/errors/app-error';

/**
 * Van-critical P1 item 5 — ONE supplier-invoice-number uniqueness check
 * across BOTH supplier documents: the stocked purchase invoice
 * (`purchases`) and the non-stock supplier bill (`supplier_bills`).
 * Before this, each path checked only its own table, so the same
 * supplier invoice could be recorded once as a purchase and again as a
 * non-stock bill (double payable for one supplier document).
 *
 * Normalization is the EXISTING one (`normalizeBillNumber`: trim,
 * uppercase, collapse internal whitespace) — deliberately no
 * leading-zero stripping, so legitimately distinct numbers such as
 * `001` and `01` stay distinct.
 *
 * Exclusion rules are each path's EXISTING rules, unchanged:
 * - `purchases`: rows with status 'cancelled' are excluded (same as
 *   the create-path historical scan and the partial unique index of
 *   migration 0183). There is no deleted_at on purchases.
 * - `supplier_bills`: no status exclusion (same as the bill path's
 *   previous inline check and the unique constraint of migration
 *   0381; bills are only ever created 'posted' and have no cancel or
 *   delete path). There is no deleted_at on supplier_bills.
 *
 * Callers MUST hold the supplier row lock (both create paths already
 * `forUpdate` the supplier before checking), which serializes the two
 * paths against each other for the same supplier; the per-table
 * unique indexes remain the race backstop inside each table.
 *
 * `to_jsonb(...)->>` reads keep hand-DDL test schemas that predate the
 * invoice-number columns from erroring (same trick the bill path
 * already used for `normalized_invoice_number`).
 */
export interface SupplierInvoiceDuplicate {
  source: 'purchase' | 'supplier_bill';
  id: number;
  docNo: string | null;
}

export async function findSupplierInvoiceDuplicate(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    supplierId: number;
    /** Raw or normalized; normalized here with the shared rule. */
    supplierInvoiceNo: string | null | undefined;
    /** Edit paths exclude the document being edited. */
    excludePurchaseId?: number | null;
    excludeSupplierBillId?: number | null;
  },
): Promise<SupplierInvoiceDuplicate | null> {
  const normalized = normalizeBillNumber(params.supplierInvoiceNo);
  if (!normalized) return null;

  let purchaseQuery = trx
    .selectFrom('purchases')
    .select(['id', 'doc_no'])
    .where('tenant_id', '=', params.tenantId)
    .where('supplier_id', '=', params.supplierId)
    .where('status', '!=', 'cancelled')
    .where(
      sql<boolean>`UPPER(REGEXP_REPLACE(TRIM(COALESCE(to_jsonb(purchases)->>'supplier_invoice_no', '')), '\\s+', ' ', 'g')) = ${normalized}`,
    );
  if (params.excludePurchaseId != null) {
    purchaseQuery = purchaseQuery.where('id', '!=', params.excludePurchaseId);
  }
  const purchase = await purchaseQuery.executeTakeFirst();
  if (purchase) return { source: 'purchase', id: Number(purchase.id), docNo: purchase.doc_no ?? null };

  let billQuery = trx
    .selectFrom('supplier_bills')
    .select(['id', 'doc_no'])
    .where('tenant_id', '=', params.tenantId)
    .where('supplier_id', '=', params.supplierId)
    .where(
      sql<boolean>`(
        to_jsonb(supplier_bills)->>'normalized_invoice_number' = ${normalized}
        OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(to_jsonb(supplier_bills)->>'supplier_invoice_no', '')), '\\s+', ' ', 'g')) = ${normalized}
      )`,
    );
  if (params.excludeSupplierBillId != null) {
    billQuery = billQuery.where('id', '!=', params.excludeSupplierBillId);
  }
  const bill = await billQuery.executeTakeFirst();
  if (bill) return { source: 'supplier_bill', id: Number(bill.id), docNo: bill.doc_no ?? null };

  return null;
}

/**
 * Throwing form for the purchase create path: exact duplicates are
 * never overridable (the fuzzy/amount warnings keep their own flow).
 */
export async function assertSupplierInvoiceUnique(
  trx: Kysely<Database>,
  params: {
    tenantId: string;
    supplierId: number;
    supplierInvoiceNo: string | null | undefined;
    excludePurchaseId?: number | null;
    excludeSupplierBillId?: number | null;
  },
): Promise<void> {
  const duplicate = await findSupplierInvoiceDuplicate(trx, params);
  if (duplicate) {
    throw new AppError(
      `رقم فاتورة المورد مسجل بالفعل لهذا المورد${duplicate.docNo ? ` (${duplicate.docNo})` : ''}`,
      'DUPLICATE_VENDOR_BILL',
      409,
    );
  }
}
