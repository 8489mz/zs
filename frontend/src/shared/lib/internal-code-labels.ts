/*
 * One shared label map for internal codes (Round 9 P2 #3, completed
 * Round 10 A13).
 *
 * Five label maps used to fall through to the raw internal code: the
 * journal entries page and the cash-movement page (journal source
 * types), the treasury type map, the stock-movement register, and
 * the rep financial-ledger badges. Each map kept its own entries and
 * echoed anything unknown, so a new code showed up as raw snake_case
 * on screen — and codes the shared map did not hold rendered as
 * "unknown type" (5 of 20 journal rows on the live trial).
 *
 * This module is the single source for those codes and now holds
 * the full inventory of source_type / txn_type values the backend
 * writers emit (literal and positional treasury writers), plus the
 * dynamic families (cash-drawer movements, cheque cancel/return,
 * container-deposit events). The labels spec scans the backend
 * writers and fails when a written code has no label here, so a new
 * code cannot silently fall through again. A generic reversal of a
 * mapped code (the journal-reversal writer appends the reversal
 * suffix to any source type) derives its label from the base code.
 * Anything still unmapped renders as "unknown type", never raw.
 *
 * The module is pure — no imports — so the backend spec can import
 * it identically to the frontend call sites, and the Arabic labels
 * follow the wording the writers themselves use in the journal
 * descriptions and notes.
 */

export const UNKNOWN_INTERNAL_CODE_LABEL = 'نوع غير معروف';
export const UNKNOWN_INTERNAL_CODE_LABEL_EN = 'Unknown type';

export type InternalCodeLabel = { ar: string; en: string };

export const INTERNAL_CODE_LABELS: Record<string, InternalCodeLabel> = {
  broker_advance: { ar: 'سلفة مخلص', en: 'Broker Advance' },
  cash_drawer_cash_in: { ar: 'إيداع نقدي بالدرج', en: 'Drawer Cash In' },
  cash_drawer_cash_out: { ar: 'صرف نقدي من الدرج', en: 'Drawer Cash Out' },
  cash_drawer_movement_reversal: { ar: 'عكس حركة درج نقدية', en: 'Cash Drawer Movement Reversal' },
  cash_drawer_safe_drop: { ar: 'تحويل للخزنة (إيداع آمن)', en: 'Safe Drop' },
  cash_drawer_safe_replenishment: { ar: 'تغذية الدرج من الخزنة', en: 'Safe Replenishment' },
  cash_in: { ar: 'نقدية واردة', en: 'Cash In' },
  cash_out: { ar: 'نقدية صادرة', en: 'Cash Out' },
  cash_remittance: { ar: 'توريد نقدية مندوب', en: 'Rep Cash Remittance' },
  cash_shortage: { ar: 'عجز نقدية', en: 'Cash Shortage' },
  cashier_shift: { ar: 'وردية كاشير', en: 'Cashier Shift' },
  cashier_shift_safe_sweep: { ar: 'ترحيل نقدية وردية للخزنة', en: 'Shift Safe Sweep' },
  cashier_shift_variance: { ar: 'فرق وردية كاشير', en: 'Cashier Shift Variance' },
  cashier_shift_variance_adj: { ar: 'تسوية فرق وردية كاشير', en: 'Cashier Shift Variance Adjustment' },
  catalog_auto: { ar: 'كتالوج تلقائي', en: 'Auto Catalog' },
  catalog_opening_stock: { ar: 'رصيد افتتاحي أصناف', en: 'Catalog Opening Stock' },
  contracting_guarantee_confiscation: { ar: 'مصادرة خطاب ضمان', en: 'Guarantee Confiscation' },
  contracting_ipc: { ar: 'مستخلص مقاولات', en: 'Contracting IPC' },
  contracting_retention_release: { ar: 'فك ضمان أعمال محتجز', en: 'Retention Release' },
  contracting_subcontract_ipc: { ar: 'مستخلص مقاول باطن', en: 'Subcontractor IPC' },
  contracting_subcontractor_payment: { ar: 'دفع مقاول باطن', en: 'Subcontractor Payment' },
  customer_installment_interest: { ar: 'فائدة تقسيط عميل', en: 'Customer Installment Interest' },
  customer_opening_balance: { ar: 'رصيد افتتاحي عميل', en: 'Customer Opening Balance' },
  customer_opening_store_credit: { ar: 'رصيد افتتاحي دائن عميل', en: 'Customer Opening Store Credit' },
  customer_payment: { ar: 'تحصيل عميل', en: 'Customer Payment' },
  customer_payment_reversal: { ar: 'عكس تحصيل عميل', en: 'Customer Payment Reversal' },
  customer_return: { ar: 'مرتجع مبيعات', en: 'Customer Return' },
  damaged_stock: { ar: 'بضاعة تالفة', en: 'Damaged Stock' },
  delivery_custody_reclassification: { ar: 'إعادة تصنيف عهدة توصيل', en: 'Delivery Custody Reclassification' },
  delivery_rep_settlement: { ar: 'تسوية مندوب توصيل', en: 'Delivery Rep Settlement' },
  depreciation: { ar: 'إهلاك', en: 'Depreciation' },
  document: { ar: 'مستند', en: 'Document' },
  drawer_transfer_in: { ar: 'تحويل بين الأدراج (وارد)', en: 'Drawer Transfer In' },
  drawer_transfer_out: { ar: 'تحويل بين الأدراج (صادر)', en: 'Drawer Transfer Out' },
  expense: { ar: 'مصروف', en: 'Expense' },
  expense_reversal: { ar: 'عكس مصروف', en: 'Expense Reversal' },
  fiscal_year_closing: { ar: 'إقفال سنة مالية', en: 'Fiscal Year Closing' },
  fiscal_year_reopen: { ar: 'إعادة فتح سنة مالية', en: 'Fiscal Year Reopen' },
  food_waste: { ar: 'هالك أغذية', en: 'Food Waste' },
  forex_revaluation: { ar: 'إعادة تقييم عملات', en: 'Forex Revaluation' },
  goods_receipt: { ar: 'استلام بضاعة', en: 'Goods Receipt' },
  hr_advance: { ar: 'سلفة موظف', en: 'Employee Advance' },
  hr_employee_asset: { ar: 'عهدة موظف', en: 'Employee Asset' },
  hr_employee_loan_disbursement: { ar: 'صرف سلفة موظف', en: 'Employee Loan Disbursement' },
  hr_employee_loan_repayment: { ar: 'سداد سلفة موظف', en: 'Employee Loan Repayment' },
  hr_end_of_service_settlement: { ar: 'تسوية نهاية خدمة', en: 'End of Service Settlement' },
  hr_payroll: { ar: 'مرتبات موظفين', en: 'Payroll' },
  hr_payroll_accrual: { ar: 'استحقاق مرتبات', en: 'Payroll Accrual' },
  hr_payroll_item_payment: { ar: 'دفع بند مرتبات', en: 'Payroll Item Payment' },
  hr_payroll_payment: { ar: 'دفع مرتبات', en: 'Payroll Payment' },
  import_broker_advance: { ar: 'سلفة مخلص استيراد', en: 'Import Broker Advance' },
  import_broker_capitalization: { ar: 'رسملة سلفة مخلص استيراد', en: 'Import Broker Capitalization' },
  import_broker_expense: { ar: 'مصروف مخلص استيراد', en: 'Import Broker Expense' },
  import_container_deposit: { ar: 'تأمين حاوية استيراد', en: 'Import Container Deposit' },
  import_container_preorder: { ar: 'طلب مسبق حاوية استيراد', en: 'Import Container Preorder' },
  import_container_refund: { ar: 'استرداد تأمين حاوية استيراد', en: 'Import Container Refund' },
  import_customer_advance: { ar: 'دفعة مقدمة عميل استيراد', en: 'Import Customer Advance' },
  import_customer_advance_refund: { ar: 'استرداد دفعة عميل استيراد', en: 'Import Customer Advance Refund' },
  import_fx_acquisition: { ar: 'شراء عملة استيراد', en: 'Import FX Acquisition' },
  import_inventory_receipt: { ar: 'استلام مخزون استيراد', en: 'Import Inventory Receipt' },
  import_inventory_receipt_reversal: { ar: 'عكس استلام مخزون استيراد', en: 'Import Inventory Receipt Reversal' },
  import_late_expense: { ar: 'مصروف استيراد لاحق', en: 'Import Late Expense' },
  import_opening_stock: { ar: 'رصيد افتتاحي استيراد', en: 'Import Opening Stock' },
  import_partner_capital: { ar: 'رأس مال شريك استيراد', en: 'Import Partner Capital' },
  import_partner_payout: { ar: 'صرف شريك استيراد', en: 'Import Partner Payout' },
  import_preorder_refund: { ar: 'استرداد طلب مسبق استيراد', en: 'Import Preorder Refund' },
  import_sourcing_trip_expense: { ar: 'مصروف رحلة توريد استيراد', en: 'Import Sourcing Trip Expense' },
  installment_interest_accrual: { ar: 'استحقاق فائدة تقسيط', en: 'Installment Interest Accrual' },
  inventory_adjustment: { ar: 'تسوية مخزون', en: 'Inventory Adjustment' },
  inventory_cost_revaluation: { ar: 'إعادة تقييم تكلفة مخزون', en: 'Inventory Cost Revaluation' },
  maintenance_advance: { ar: 'سلفة صيانة', en: 'Maintenance Advance' },
  maintenance_part_return: { ar: 'مرتجع قطعة صيانة', en: 'Maintenance Part Return' },
  manager_comp: { ar: 'ضيافة مدير', en: 'Manager Comp' },
  manual: { ar: 'يدوي', en: 'Manual' },
  manufacturing_unbuild_order: { ar: 'أمر فك تصنيع', en: 'Manufacturing Unbuild Order' },
  manufacturing_work_order: { ar: 'أمر تصنيع', en: 'Manufacturing Work Order' },
  maritime_agent_settlement: { ar: 'تسوية وكيل خارجي', en: 'Maritime Agent Settlement' },
  maritime_carrier_credit_note: { ar: 'إشعار دائن ناقل بحري', en: 'Maritime Carrier Credit Note' },
  maritime_carrier_invoice: { ar: 'فاتورة ناقل بحري', en: 'Maritime Carrier Invoice' },
  maritime_container_deposit_forfeit: { ar: 'مصادرة تأمين حاوية', en: 'Container Deposit Forfeit' },
  maritime_container_deposit_open: { ar: 'دفع تأمين حاوية', en: 'Container Deposit Open' },
  maritime_container_deposit_refund: { ar: 'استرداد تأمين حاوية', en: 'Container Deposit Refund' },
  maritime_customs_declaration: { ar: 'إقرار جمركي بحري', en: 'Maritime Customs Declaration' },
  maritime_job: { ar: 'شحنة بحرية', en: 'Maritime Job' },
  maritime_job_expense: { ar: 'مصروف شحنة بحرية', en: 'Maritime Job Expense' },
  marketplace_settlement: { ar: 'تسوية منصة بيع', en: 'Marketplace Settlement' },
  movement_reversal: { ar: 'عكس حركة درج نقدية', en: 'Movement Reversal' },
  negative_stock_cogs_variance: { ar: 'فرق تكلفة بضاعة مباعة (مخزون سالب)', en: 'Negative Stock COGS Variance' },
  opening_balance: { ar: 'رصيد افتتاحي', en: 'Opening Balance' },
  other: { ar: 'أخرى', en: 'Other' },
  partner_capital_deposit: { ar: 'إيداع رأس مال شريك', en: 'Partner Capital Deposit' },
  partner_capital_withdrawal: { ar: 'سحب رأس مال شريك', en: 'Partner Capital Withdrawal' },
  partner_payout: { ar: 'صرف شريك', en: 'Partner Payout' },
  pdc_cheque_bounce: { ar: 'ارتداد شيك', en: 'Cheque Bounce' },
  pdc_cheque_cancel: { ar: 'إلغاء شيك', en: 'Cheque Cancel' },
  pdc_cheque_clear: { ar: 'تحصيل شيك دفع', en: 'Cheque Clear' },
  pdc_cheque_collect: { ar: 'تحصيل شيك', en: 'Cheque Collect' },
  pdc_cheque_deposit: { ar: 'إيداع شيك', en: 'Cheque Deposit' },
  pdc_cheque_endorse: { ar: 'تظهير شيك', en: 'Cheque Endorse' },
  pdc_cheque_issue: { ar: 'إصدار شيك', en: 'Cheque Issue' },
  pdc_cheque_payable_bounce: { ar: 'ارتداد شيك دفع', en: 'Payable Cheque Bounce' },
  pdc_cheque_receive: { ar: 'استلام شيك', en: 'Cheque Receive' },
  pdc_cheque_restore: { ar: 'استعادة شيك', en: 'Cheque Restore' },
  pdc_cheque_return: { ar: 'رد شيك', en: 'Cheque Return' },
  owner_drawing: { ar: 'مسحوبات مالك', en: 'Owner Drawing' },
  owner_injection: { ar: 'إيداع / رد مسحوبات مالك', en: 'Owner Injection' },
  pharmacy_clinical_service: { ar: 'خدمة صيدلية إكلينيكية', en: 'Pharmacy Clinical Service' },
  pharmacy_prescription_cash: { ar: 'نقدية روشتة صيدلية', en: 'Pharmacy Prescription Cash' },
  purchase: { ar: 'شراء', en: 'Purchase' },
  purchase_cancel: { ar: 'إلغاء شراء', en: 'Purchase Cancel' },
  purchase_edit_apply: { ar: 'تطبيق تعديل شراء', en: 'Purchase Edit Apply' },
  purchase_edit_restore: { ar: 'عكس تعديل شراء', en: 'Purchase Edit Restore' },
  purchase_landed_cost: { ar: 'تكلفة استيراد شراء', en: 'Purchase Landed Cost' },
  purchase_receipt: { ar: 'استلام مشتريات', en: 'Purchase Receipt' },
  purchase_return: { ar: 'مرتجع مشتريات', en: 'Purchase Return' },
  purchase_return_refund: { ar: 'استرداد مرتجع مشتريات', en: 'Purchase Return Refund' },
  purchase_reversal: { ar: 'عكس شراء', en: 'Purchase Reversal' },
  rep_cash_remittance: { ar: 'توريد نقدية مندوب', en: 'Rep Cash Remittance' },
  rep_expense_reimbursement_payout: { ar: 'صرف تعويض مصروفات مندوب', en: 'Rep Expense Reimbursement Payout' },
  rep_shortage_cash_collection: { ar: 'تحصيل عجز مندوب نقداً', en: 'Rep Shortage Cash Collection' },
  rep_shortage_transfer_settlement: { ar: 'تسوية عجز مندوب بتحويل مثبت', en: 'Rep Shortage Verified Transfer' },
  rep_shortage_waiver: { ar: 'إعفاء عجز مندوب', en: 'Rep Shortage Waiver' },
  rep_shortage_waiver_reversal: { ar: 'عكس إعفاء عجز مندوب', en: 'Rep Shortage Waiver Reversal' },
  return: { ar: 'مرتجع', en: 'Return' },
  return_document: { ar: 'مستند مرتجع', en: 'Return Document' },
  revenue: { ar: 'إيراد', en: 'Revenue' },
  safe_drop: { ar: 'تحويل للخزنة (إيداع آمن)', en: 'Safe Drop' },
  safe_replenishment: { ar: 'تغذية الدرج من الخزنة', en: 'Safe Replenishment' },
  sale: { ar: 'بيع', en: 'Sale' },
  sale_cancel: { ar: 'إلغاء بيع', en: 'Sale Cancel' },
  sale_cancel_restore: { ar: 'عكس إلغاء بيع', en: 'Sale Cancel Restore' },
  sale_courier_cash_payout: { ar: 'صرف نقدية مندوب توصيل', en: 'Courier Cash Payout' },
  sale_edit: { ar: 'تعديل بيع', en: 'Sale Edit' },
  sale_edit_reversal: { ar: 'عكس تعديل بيع', en: 'Sale Edit Reversal' },
  sale_return: { ar: 'مرتجع مبيعات', en: 'Sale Return' },
  sale_return_refund: { ar: 'استرداد مرتجع مبيعات', en: 'Sale Return Refund' },
  sale_reversal: { ar: 'عكس بيع', en: 'Sale Reversal' },
  sales_return: { ar: 'مرتجع بيع', en: 'Sales Return' },
  service: { ar: 'خدمة', en: 'Service' },
  service_reversal: { ar: 'عكس خدمة', en: 'Service Reversal' },
  stock_count: { ar: 'جرد مخزون', en: 'Stock Count' },
  stock_count_chunk: { ar: 'جرد مخزون جزئي', en: 'Stock Count Chunk' },
  stock_overage: { ar: 'فائض بضاعة ومخزون', en: 'Stock Overage' },
  supplier_advance_application: { ar: 'تطبيق دفعة مقدمة مورد', en: 'Supplier Advance Application' },
  supplier_bill: { ar: 'فاتورة مورد', en: 'Supplier Bill' },
  supplier_opening_balance: { ar: 'رصيد افتتاحي مورد', en: 'Supplier Opening Balance' },
  supplier_payment: { ar: 'سداد مورد', en: 'Supplier Payment' },
  supplier_payment_reversal: { ar: 'عكس سداد مورد', en: 'Supplier Payment Reversal' },
  supplier_payment_schedule: { ar: 'دفع مورد (مجدول)', en: 'Scheduled Supplier Payment' },
  supplier_payment_schedule_settlement: { ar: 'سداد مورد مجدول', en: 'Supplier Payment Schedule Settlement' },
  supplier_return: { ar: 'مرتجع مشتريات', en: 'Supplier Return' },
  trade_in: { ar: 'استبدال بضاعة', en: 'Trade In' },
  trade_in_exchange: { ar: 'استبدال جهاز مستعمل', en: 'Trade-In Exchange' },
  transfer_final_issue: { ar: 'صرف نهائي', en: 'Final Issue' },
  transfer_final_issue_reversal: { ar: 'عكس صرف نهائي', en: 'Final Issue Reversal' },
  transfer_in: { ar: 'تحويل وارد', en: 'Transfer In' },
  transfer_out: { ar: 'تحويل صادر', en: 'Transfer Out' },
  treasury_count_adjustment: { ar: 'تسوية جرد خزينة', en: 'Treasury Count Adjustment' },
  treasury_expense: { ar: 'مصروف خزنة', en: 'Treasury Expense' },
  treasury_transfer: { ar: 'تحويل خزنة', en: 'Treasury Transfer' },
  van_damaged_swap: { ar: 'استبدال تالف', en: 'Damaged Swap' },
  van_field_collection: { ar: 'تحصيل ميداني', en: 'Field Collection' },
  van_field_collection_reclassification: {
    ar: 'إعادة تصنيف قناة تحصيل ميداني',
    en: 'Field Collection Channel Reclassification',
  },
  van_field_sale_reclassification: {
    ar: 'إعادة تصنيف قناة فاتورة ميدانية',
    en: 'Field Sale Channel Reclassification',
  },
  van_field_return: { ar: 'مرتجع ميداني', en: 'Field Return' },
  van_late_discount: { ar: 'خصم لاحق معتمد', en: 'Approved Late Discount' },
  van_load_transfer: { ar: 'تحميل سيارة توزيع', en: 'Van Load Transfer' },
  van_sales_settlement: { ar: 'تسوية مبيعات توزيع', en: 'Van Sales Settlement' },
  van_trip_settlement: { ar: 'تسوية رحلة', en: 'Trip Settlement' },
  delivery_rep_prepaid_variance: { ar: 'فرق تحصيل مندوب', en: 'Rep Collection Variance' },
  van_unload_transfer: { ar: 'تفريغ سيارة توزيع', en: 'Van Unload Transfer' },
  withholding_tax_remittance: { ar: 'توريد ضريبة خصم', en: 'Withholding Tax Remittance' },
};

/**
 * Label for an internal code. A mapped code returns its label; a
 * reversal of a mapped code derives from the base label; an
 * unmapped non-empty code returns the unknown-type label, never the
 * raw code; an empty code returns '' so call sites keep their own
 * empty display (blank, dash, or the generic fallback).
 */
export function labelInternalCode(code: string | null | undefined, isEn = false): string {
  const key = String(code || '')
    .trim()
    .toLowerCase();
  if (!key) return '';
  const entry = INTERNAL_CODE_LABELS[key];
  if (entry) return isEn ? entry.en : entry.ar;
  if (key.endsWith('_reversal')) {
    const base = INTERNAL_CODE_LABELS[key.slice(0, -'_reversal'.length)];
    if (base) return isEn ? `${base.en} Reversal` : `عكس ${base.ar}`;
  }
  return isEn ? UNKNOWN_INTERNAL_CODE_LABEL_EN : UNKNOWN_INTERNAL_CODE_LABEL;
}
