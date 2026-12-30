import { AppError } from '../../../common/errors/app-error';
import { normalizeBillNumber } from '../engines/duplicate-bill-detector.engine';

/**
 * INV-PURCHASE-SUPPLIER-INVOICE-NUMBER-GATE (2026-12-30, refined per
 * owner "simple yet governed" rule): the exact supplier-invoice-number
 * duplicate check is blind to a document recorded without a number, so
 * a posted purchase must either carry the supplier's invoice number or
 * carry the explicit confirmedNoSupplierInvoiceNo confirmation (which
 * the caller records in the audit log for owner review).
 *
 * - Both credit (آجل) and cash posted purchases accept an explicit
 *   no-invoice confirmation when the supplier genuinely delivered
 *   without a numbered bill (common in wholesale/local markets); an
 *   unconfirmed blank number still stops cleanly (422) so accidental
 *   omissions are caught immediately.
 * - purchase_order drafts are not posted yet: no gate here; the
 *   receive-goods transition to posted applies the same rule.
 */
export function assertSupplierInvoiceNumberGate(params: {
  paymentType?: string | null;
  lifecycleStatus?: string | null;
  supplierInvoiceNo?: string | null;
  confirmedNoSupplierInvoiceNo?: boolean;
}): { normalizedInvoiceNo: string; cashNoNumberConfirmed: boolean } {
  const normalizedInvoiceNo = normalizeBillNumber(params.supplierInvoiceNo);
  const isPosted = String(params.lifecycleStatus || '').trim() !== 'purchase_order';
  if (!isPosted || normalizedInvoiceNo) {
    return { normalizedInvoiceNo, cashNoNumberConfirmed: false };
  }
  if (params.confirmedNoSupplierInvoiceNo === true) {
    return { normalizedInvoiceNo, cashNoNumberConfirmed: true };
  }
  if (params.paymentType === 'credit') {
    throw new AppError(
      'أدخل رقم فاتورة المورد كما هو مكتوب عليها، أو أكّد صراحة أن هذا الشراء الآجل بدون فاتورة مورد (سيُوثّق في المراجعة)',
      'SUPPLIER_INVOICE_NO_REQUIRED',
      422,
    );
  }
  throw new AppError(
    'أدخل رقم فاتورة المورد، أو أكّد صراحة أن هذا الشراء النقدي بدون فاتورة مورد',
    'SUPPLIER_INVOICE_NO_CONFIRMATION_REQUIRED',
    422,
  );
}
