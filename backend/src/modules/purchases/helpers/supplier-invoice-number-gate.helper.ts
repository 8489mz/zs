import { AppError } from '../../../common/errors/app-error';
import { normalizeBillNumber } from '../engines/duplicate-bill-detector.engine';

/**
 * INV-PURCHASE-SUPPLIER-INVOICE-NUMBER-GATE (2026-12-30): the exact
 * supplier-invoice-number duplicate check is blind to a document
 * recorded without a number, so a posted purchase must either carry
 * the supplier's invoice number or be an explicitly confirmed
 * cash purchase with no supplier document.
 *
 * - Credit (آجل) posted purchase: number is mandatory. A payable
 *   without the supplier document number can be recorded twice and
 *   paid twice; there is no confirmation override.
 * - Cash posted purchase: number optional ONLY with the explicit
 *   confirmedNoSupplierInvoiceNo confirmation (market purchases may
 *   genuinely have no invoice); the caller audit-logs it.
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
  if (params.paymentType === 'credit') {
    throw new AppError(
      'رقم فاتورة المورد إجباري في الشراء الآجل المرحّل حتى لا تتسجل الفاتورة مرتين وتتدفع مرتين؛ أدخل رقم فاتورة المورد كما هو مكتوب عليها',
      'SUPPLIER_INVOICE_NO_REQUIRED',
      422,
    );
  }
  if (params.confirmedNoSupplierInvoiceNo !== true) {
    throw new AppError(
      'أدخل رقم فاتورة المورد، أو أكّد صراحة أن هذا الشراء النقدي بدون فاتورة مورد',
      'SUPPLIER_INVOICE_NO_CONFIRMATION_REQUIRED',
      422,
    );
  }
  return { normalizedInvoiceNo, cashNoNumberConfirmed: true };
}
