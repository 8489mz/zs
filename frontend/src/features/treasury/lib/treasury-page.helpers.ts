import { downloadExcelFile } from '@/lib/browser';
import { SINGLE_STORE_MODE } from '@/config/product-scope';
import { labelInternalCode } from '@/shared/lib/internal-code-labels';
import type { ExpenseRecord, Location } from '@/types/domain';

export type TreasuryTransactionFilter = 'all' | 'in' | 'out' | 'expense' | 'today';

export interface TreasuryTransactionRow {
  txnType?: string;
  type?: string;
  paymentChannel?: string;
  amount?: number | string;
  referenceType?: string;
  note?: string;
  branchName?: string;
  locationName?: string;
  createdByName?: string;
  createdBy?: string;
  createdAt?: string;
  date?: string;
}

export function getLocalDatetimeInputValue(date: Date = new Date()): string {
  const offsetMs = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

export const initialExpenseForm = () => ({
  title: '',
  amount: '0',
  note: '',
  date: getLocalDatetimeInputValue(),
  branchId: '',
  locationId: '',
  costCenterId: '',
  cashSource: '' as '' | 'cash_drawer' | 'main_treasury',
});
export type ExpenseFormState = ReturnType<typeof initialExpenseForm>;

export function validateExpenseForm(form: ExpenseFormState, allLocations: Location[]) {
  const errors: string[] = [];
  if (!form.title.trim()) errors.push('اكتب اسم المصروف.');
  if (!(Number(form.amount || 0) > 0)) errors.push('المبلغ يجب أن يكون أكبر من صفر.');
  if (!form.date || Number.isNaN(new Date(form.date).getTime())) errors.push('أدخل تاريخًا صالحًا للمصروف.');
  if (form.locationId) {
    const location = allLocations.find((row) => row.id === form.locationId);
    if (!location) errors.push('المخزن المختار غير صالح.');
    else if (form.branchId && location.branchId && String(location.branchId) !== String(form.branchId)) errors.push('المخزن المختار لا يتبع الفرع المحدد.');
  }
  return errors;
}

export function formatScopeLabel(row: { branchName?: string; locationName?: string }) {
  return SINGLE_STORE_MODE ? (row.locationName || 'المخزن الأساسي') : `${row.branchName || '—'} / ${row.locationName || '—'}`;
}

export function formatTreasuryType(type?: string) {
  if (!type) return '—';
  const map: Record<string, string> = {
    'cashier_shift': 'وردية كاشير',
    'drawer_transfer_out': 'تحويل بين الأدراج (صادر)',
    'drawer_transfer_in': 'تحويل بين الأدراج (وارد)',
    'safe_drop': 'تحويل للخزنة (إيداع آمن)',
    'safe_replenishment': 'تغذية الدرج من الخزنة',
    'movement_reversal': 'عكس حركة درج نقدية',
    'supplier_payment_schedule': 'دفع مورد (مجدول)',
    'supplier_payment': 'دفع مورد',
    'customer_payment': 'تحصيل عميل',
    'expense': 'مصروف',
    'sale': 'مبيعات',
    'sale_return': 'مرتجع مبيعات',
    'sale_return_refund': 'استرداد مرتجع مبيعات',
    'return': 'مرتجع',
    'return_document': 'مستند مرتجع',
    'purchase': 'مشتريات',
    'purchase_return': 'مرتجع مشتريات',
    'service': 'خدمات',
    'hr_advance': 'سلفة موظف',
    'hr_payroll': 'مرتبات موظفين',
    'rep_cash_remittance': 'توريد نقدية مندوب',
  };
  return map[type] || labelInternalCode(type);
}

export function formatTreasuryChannel(channel?: string) {
  const map: Record<string, string> = {
    cash: 'نقدي',
    card: 'بطاقة',
    wallet: 'محفظة إلكترونية',
    instapay: 'إنستاباي',
    bank_transfer: 'إنستاباي',
    vodafone_cash: 'فودافون كاش',
    bank: 'بنكي',
  };
  return channel ? map[channel] || channel : '—';
}

export function exportTransactionCsv(rows: TreasuryTransactionRow[]) {
  downloadExcelFile(
    'treasury-transactions-results.csv',
    ['txnType', 'amount', 'referenceType', 'note', ...(SINGLE_STORE_MODE ? ['storeLocation'] : ['branch', 'location']), 'createdBy', 'createdAt'],
    rows.map((row) => [
      formatTreasuryType(row.txnType || row.type) || '',
      row.amount,
      row.referenceType || '',
      row.note || '',
      ...(SINGLE_STORE_MODE ? [row.locationName || ''] : [row.branchName || '', row.locationName || '']),
      row.createdByName || '',
      row.createdAt || row.date || ''
    ])
  );
}

export function exportExpenseCsv(rows: ExpenseRecord[]) {
  downloadExcelFile(
    'expenses-register-results.csv',
    ['title', 'amount', 'note', ...(SINGLE_STORE_MODE ? ['storeLocation'] : ['branch', 'location']), 'createdBy', 'date'],
    rows.map((row) => [
      row.title,
      row.amount,
      row.note || '',
      ...(SINGLE_STORE_MODE ? [row.locationName || ''] : [row.branchName || '', row.locationName || '']),
      row.createdBy || '',
      row.date || ''
    ])
  );
}
