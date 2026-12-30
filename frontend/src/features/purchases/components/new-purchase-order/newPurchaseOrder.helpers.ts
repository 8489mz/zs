import { getGlobalCurrencySymbol, getGlobalSystemCurrency } from '@/lib/currencies';
import type { SupplierOption, ContactOption, CostCenterOption, ProjectOption } from './newPurchaseOrder.types';

// INV-PURCHASE-CONFIRM-STALE-DRAFT: the requested delivery date the
// backend accepts is [today, today+365]; a draft restored days later
// carries a past requiredDate and confirm was refused with a vague
// out-of-range error that vanished in 3s (live 2026-12-29: draft from
// 21 Oct, required 26 Oct, confirm on 29 Dec saved nothing).
export const isPastDateKey = (value: string, todayKey: string) =>
  /^\d{4}-\d{2}-\d{2}/.test(String(value || '')) && String(value).slice(0, 10) < todayKey;

export const freshRequiredDateKey = (value: string, todayKey: string, fallbackKey: string) =>
  !String(value || '').trim() || isPastDateKey(value, todayKey) ? fallbackKey : String(value).slice(0, 10);

export const formatMoney = (value: number, lang?: string, currency?: string) => {
  const code = currency || getGlobalSystemCurrency();
  const symbol = lang === 'en' ? code : getGlobalCurrencySymbol();
  return `${Number(value || 0).toFixed(2)} ${symbol}`;
};

export const normalizeSearchText = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[٠-٩۰-۹]/g, (digit) => {
      const digits = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
      const latin = '01234567890123456789';
      const index = digits.indexOf(digit);
      return index >= 0 ? latin[index] : digit;
    })
    .replace(/[ً-ٰٟـ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export const includesNormalized = (source: string, query: string) => normalizeSearchText(source).includes(normalizeSearchText(query));

export const normalizeNumericText = (value: string) =>
  value
    .replace(/[٠-٩۰-۹]/g, (digit) => {
      const digits = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
      const latin = '01234567890123456789';
      const index = digits.indexOf(digit);
      return index >= 0 ? latin[index] : digit;
    })
    .replace(/[٫،,]/g, '.')
    .replace(/٬/g, '')
    .trim();

export const parseLocalizedNumber = (value: string) => {
  const normalized = normalizeNumericText(value).replace(/,/g, '');
  if (!normalized) {
    return NaN;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : NaN;
};

export const searchSupplier = (supplier: SupplierOption, query: string) => {
  if (!normalizeSearchText(query)) {
    return true;
  }

  return [supplier.name, supplier.code, supplier.phone, supplier.taxNumber, supplier.company ?? '', supplier.contactName ?? '', supplier.shippingAddress ?? ''].some((value) => includesNormalized(value, query));
};

export const searchContact = (contact: ContactOption, query: string) => {
  if (!normalizeSearchText(query)) {
    return true;
  }

  return [contact.name, contact.phone, contact.supplierName ?? ''].some((value) => includesNormalized(value, query));
};

export const searchWarehouse = (warehouse: any, query: string) => {
  if (!normalizeSearchText(query)) {
    return true;
  }

  return [warehouse.name, warehouse.code].some((value) => includesNormalized(value, query));
};

export const searchCostCenter = (costCenter: CostCenterOption, query: string) => {
  if (!normalizeSearchText(query)) {
    return true;
  }

  return [costCenter.name, costCenter.code].some((value) => includesNormalized(value, query));
};

export const searchProject = (project: ProjectOption, query: string) => {
  if (!normalizeSearchText(query)) {
    return true;
  }

  return [project.name, project.code].some((value) => includesNormalized(value, query));
};

export const createEntityId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * Map a catalog product to the purchase-order line kind
 * (INV-SERVICE-ITEM-QUICK-CREATE). The service axis is `itemType`
 * ('product' | 'raw_material' | 'service') as returned by the catalog
 * API — NOT `itemKind`, which is the fashion axis ('standard' |
 * 'fashion') and is never 'service'. Reading the wrong axis made every
 * service item load as a stocked product, so a service line always
 * demanded a warehouse and quick-created services came back as stock.
 * `productType` is accepted as a legacy alias; unknown/missing reads
 * as stock, the previous behaviour for stocked products.
 */
export const mapPurchaseProductType = (product: {
  itemType?: string | null;
  productType?: string | null;
  itemKind?: string | null;
}): 'stock' | 'service' =>
  product.itemType === 'service' || product.productType === 'service' ? 'service' : 'stock';

/**
 * INV-PURCHASE-SAVE-ERROR-IN-FACE (2026-12-30): server refusals that
 * belong to the supplier-invoice-number field must land ON that field
 * (red highlight + error text + focus), not only in a toast/inline
 * banner the user may be scrolled away from. Returns the field error
 * text for a refusal code, or null when the refusal is not about the
 * supplier invoice number.
 */
export const supplierInvoiceNoFieldError = (errorCode: string, serverMessage?: string): string | null => {
  if (errorCode === 'SUPPLIER_INVOICE_NO_REQUIRED') {
    return 'رقم فاتورة المورد إجباري في الشراء الآجل — أدخل الرقم كما هو على فاتورة المورد.';
  }
  if (errorCode === 'SUPPLIER_INVOICE_NO_CONFIRMATION_REQUIRED') {
    return 'أدخل رقم فاتورة المورد، أو أكد أن هذا الشراء النقدي بدون فاتورة مورد.';
  }
  if (errorCode === 'DUPLICATE_VENDOR_BILL') {
    return serverMessage?.trim() || 'رقم فاتورة المورد مسجل بالفعل لهذا المورد.';
  }
  return null;
};
