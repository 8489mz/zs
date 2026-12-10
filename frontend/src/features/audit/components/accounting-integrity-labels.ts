export const INTEGRITY_CHECK_LABELS: Record<string, { ar: string; en: string }> = {
  POSTED_JOURNAL_BALANCE: {
    ar: 'توازن قيود اليومية المرحّلة (المدين = الدائن)',
    en: 'Posted Journal Balance (Debit = Credit)',
  },
  JOURNAL_MONEY_VALID: {
    ar: 'صحة القيم المالية في سطور القيود',
    en: 'Journal Line Monetary Validity',
  },
  JOURNAL_TENANT_REFERENCES: {
    ar: 'سلامة مراجع المنشأة لسطور القيود (الحساب والفرع والمخزن ومركز التكلفة)',
    en: 'Journal Line Tenant References',
  },
  USER_BRANCH_TENANT: {
    ar: 'تطابق الفرع الافتراضي للمستخدمين ضمن المنشأة',
    en: 'User Default Branch Tenant Integrity',
  },
  BRANCH_LOCATION_TENANT_REFERENCES: {
    ar: 'سلامة ربط الفروع والمخازن والقيود ضمن المنشأة',
    en: 'Branch, Location & Journal Tenant References',
  },
  ACCOUNTING_SETTINGS_REFERENCES: {
    ar: 'سلامة حسابات الربط في إعدادات المحاسبة',
    en: 'Accounting Settings Account References',
  },
  JOURNAL_PARTNER_REFERENCES: {
    ar: 'سلامة مراجع العملاء والموردين في سطور القيود',
    en: 'Journal Partner References (Customers & Suppliers)',
  },
  CUSTOMER_LEDGER_CACHE: {
    ar: 'تطابق أرصدة العملاء مع دفتر كشف حساب العميل',
    en: 'Customer Balance vs Customer Ledger',
  },
  SUPPLIER_LEDGER_CACHE: {
    ar: 'تطابق أرصدة الموردين مع دفتر كشف حساب المورد',
    en: 'Supplier Balance vs Supplier Ledger',
  },
  CUSTOMER_GL_SUBLEDGER: {
    ar: 'مطابقة أرصدة العملاء مع حساب الأستاذ العام (1130)',
    en: 'Customer Subledger vs GL Control Account (1130)',
  },
  SUPPLIER_GL_SUBLEDGER: {
    ar: 'مطابقة أرصدة الموردين مع حساب الأستاذ العام (2110)',
    en: 'Supplier Subledger vs GL Control Account (2110)',
  },
  STOCK_LOCATION_QUANTITIES: {
    ar: 'تطابق رصيد الأصناف الإجمالي مع مجموع أرصدة المخازن',
    en: 'Product Stock Qty vs Location Stock Totals',
  },
  INVENTORY_GL_VALUATION: {
    ar: 'مطابقة تقييم المخزون الفعلي مع حساب المخزون بالأستاذ العام',
    en: 'Inventory Valuation vs GL Inventory Account',
  },
  UNRESOLVED_POSTINGS: {
    ar: 'خلو النظام من إخفاقات ترحيل محاسبي غير معالجة',
    en: 'Unresolved Accounting Posting Failures',
  },
  DUPLICATE_SOURCE_POSTINGS: {
    ar: 'منع تكرار القيود المرحّلة لنفس المستند المصدر',
    en: 'Duplicate Active Postings per Source Document',
  },
  SALE_EDIT_NET: {
    ar: 'سلامة صافي قيود تعديل فواتير المبيعات',
    en: 'Sale Edit Net Active Journal Integrity',
  },
  SOURCE_DOCUMENT_POSTINGS: {
    ar: 'اكتمال الترحيل المحاسبي لفواتير المبيعات والمشتريات والمرتجعات',
    en: 'Source Documents Posted to GL',
  },
  REVERSAL_LINKS: {
    ar: 'سلامة الروابط التبادلية بين القيود الأصلية والعكسية',
    en: 'Journal Reversal Bidirectional Links',
  },
  PDC_CHEQUE_ACTIVE_DUPLICATES: {
    ar: 'منع تكرار القيود النشطة للشيكات الآجلة',
    en: 'PDC Cheque Active Journal Duplicates',
  },
  PDC_CHEQUE_JOURNAL_LINK: {
    ar: 'سلامة ربط الشيكات الآجلة بأحدث قيد مرحّل نشط',
    en: 'PDC Cheque Latest Journal Link',
  },
  PDC_CHEQUE_ORPHAN_JOURNALS: {
    ar: 'خلو القيود من قيود شيكات آجلة يتيمة',
    en: 'Orphan PDC Cheque Journals',
  },
  STOCK_MOVEMENTS_LEDGER: {
    ar: 'مطابقة أرصدة الأصناف مع دفتر حركات المخزون',
    en: 'Product Stock vs Stock Movements Ledger',
  },
  TREASURY_GL_RECONCILIATION: {
    ar: 'مطابقة حركات الخزينة والتحويلات مع الأستاذ العام',
    en: 'Treasury & Safe Transfers vs GL Reconciliation',
  },
  CASHIER_SHIFTS_RECONCILIATION: {
    ar: 'مطابقة ورديات الكاشير المغلقة (المتوقع والفعلي والانحراف)',
    en: 'Closed Cashier Shifts Reconciliation',
  },
  DOCUMENT_LINES_TOTAL: {
    ar: 'تطابق إجمالي رؤوس فواتير المبيعات مع مجموع سطورها',
    en: 'Sale Document Header vs Lines Totals',
  },
};

export function getIntegrityCheckLabel(code: string, isEn: boolean): string {
  const entry = INTEGRITY_CHECK_LABELS[code];
  if (!entry) return code;
  return isEn ? entry.en : entry.ar;
}
