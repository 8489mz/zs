import { formatCurrency } from '@/lib/format';
import type { VanReportPreset, VanReportTabKey } from '../../api/van-reports.api';

// Shared labels + number/date formatting for the van reports page.
// Dates render in the tenant timezone returned by the backend — the
// browser clock never decides which day a document belongs to.

export const PRESET_OPTIONS: Array<{ value: VanReportPreset; label: string }> = [
  { value: 'today', label: 'اليوم' },
  { value: 'yesterday', label: 'أمس' },
  { value: 'current_week', label: 'الأسبوع الحالي' },
  { value: 'last_7_days', label: 'آخر 7 أيام' },
  { value: 'current_month', label: 'الشهر الحالي' },
  { value: 'last_30_days', label: 'آخر 30 يوم' },
  { value: 'custom', label: 'فترة مخصصة' },
];

export const TAB_OPTIONS: Array<{ value: VanReportTabKey; label: string }> = [
  { value: 'sales', label: 'البيع' },
  { value: 'items', label: 'المبيع بالصنف' },
  { value: 'collections', label: 'تحصيل الآجل' },
  { value: 'returns', label: 'المرتجعات' },
  { value: 'visits', label: 'الزيارات' },
  { value: 'trips', label: 'الرحلات والتسوية' },
];

export const PAYMENT_TYPE_LABELS: Record<string, string> = {
  cash: 'نقدي',
  credit: 'آجل',
  electronic: 'إلكتروني',
  card: 'إلكتروني',
  mixed: 'مختلط',
  split: 'مختلط',
};

export const PAYMENT_CHANNEL_LABELS: Record<string, string> = {
  cash: 'نقدي',
  electronic: 'إلكتروني',
  card: 'إلكتروني',
  bank: 'تحويل بنكي',
  wallet: 'محفظة',
};

export const RETURN_STATUS_LABELS: Record<string, string> = {
  pending_approval: 'قيد الاعتماد',
  pending: 'قيد الاعتماد',
  approved: 'معتمد',
  rejected: 'مرفوض',
};

export const REFUND_METHOD_LABELS: Record<string, string> = {
  cash: 'رد نقدي',
  credit: 'خصم من حساب العميل',
  electronic: 'رد إلكتروني',
  store_credit: 'رصيد متجر',
  mixed: 'رد مختلط',
};

export const RETURN_REASON_LABELS: Record<string, string> = {
  damaged: 'بضاعة تالفة / كسر',
  expired: 'منتهية الصلاحية',
  manufacturing_defect: 'عيب صناعة / تعبئة',
  stagnant: 'بضاعة راكدة',
  order_mismatch: 'خطأ في التوريد',
  customer_request: 'رغبة العميل / رفض',
};

export const VISIT_RESULT_LABELS: Record<string, string> = {
  sale: 'بيع',
  collection_only: 'تحصيل فقط',
  collection: 'تحصيل فقط',
  negative: 'سلبية',
  no_sale: 'سلبية',
};

export const TRIP_STATUS_LABELS: Record<string, string> = {
  open: 'مفتوحة',
  running: 'جارية',
  submitted: 'قيد التسوية',
  settled: 'تمت التسوية',
  closed: 'مغلقة',
  cancelled: 'ملغاة',
};

export function labelOf(map: Record<string, string>, value: string | null | undefined): string {
  if (!value) return '—';
  return map[value] || value;
}

export function money(value: number | null | undefined): string {
  return formatCurrency(Number(value || 0));
}

export function qty(value: number | null | undefined): string {
  return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

export function pct(part: number, whole: number): string {
  if (!whole) return '0%';
  return `${((part / whole) * 100).toFixed(1)}%`;
}

// Backend rates are already percents (42.5 means 42.5%).
export function ratePct(rate: number | null | undefined): string {
  return `${Number(rate || 0).toFixed(1)}%`;
}

export function formatDayTime(value: string | null | undefined, timezone: string, isEn: boolean): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(isEn ? 'en-US' : 'ar-EG', {
      timeZone: timezone || undefined,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return value;
  }
}

export function formatDayKey(value: string | null | undefined, isEn: boolean): string {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return value;
  return isEn ? `${match[2]}/${match[3]}/${match[1]}` : `${match[3]}/${match[2]}/${match[1]}`;
}
