import type { ReportCell, ReportTableInput } from '@/shared/lib/report-table-export';
import type { VanReportTabKey } from '../../api/van-reports.api';
import {
  PAYMENT_CHANNEL_LABELS,
  PAYMENT_TYPE_LABELS,
  REFUND_METHOD_LABELS,
  RETURN_REASON_LABELS,
  RETURN_STATUS_LABELS,
  TRIP_STATUS_LABELS,
  VISIT_RESULT_LABELS,
  formatDayKey,
  formatDayTime,
  labelOf,
} from './reports-format';

// INV-REPORT-PRINT-EXPORT-PARITY (van): the export endpoint returns
// raw English-keyed tab rows; print and the Excel tab sheet both go
// through this one mapping so the reviewer sees the same Arabic
// columns and labels as the screen tab, for the FULL filtered tab
// (never only the 25-row page the old window.print captured).

type RawRow = Record<string, string | number | boolean | null>;

const num = (row: RawRow, key: string): number => Number(row[key] || 0);
const str = (row: RawRow, key: string): string => String(row[key] ?? '');
const sum = (rows: RawRow[], key: string): number =>
  Math.round(rows.reduce((total, row) => total + num(row, key), 0) * 1000) / 1000;

export function vanReportTabTable(
  tab: VanReportTabKey,
  rows: RawRow[],
  timezone: string,
  isEn = false,
): ReportTableInput {
  switch (tab) {
    case 'items':
      return {
        headers: ['الصنف', 'الوحدة', 'المندوب', 'العربية', 'افتتاحي', 'محمّل', 'مباع', 'مرتجع', 'المتبقي'],
        rows: rows.map((row) => [
          str(row, 'productName'),
          str(row, 'unitName'),
          str(row, 'repName'),
          str(row, 'vehicleName'),
          num(row, 'openingQty'),
          num(row, 'loadedQty'),
          num(row, 'soldQty'),
          num(row, 'returnedQty'),
          num(row, 'remainingQty'),
        ]),
        totalsRow: rows.length
          ? ['الإجمالي', '', '', '', sum(rows, 'openingQty'), sum(rows, 'loadedQty'), sum(rows, 'soldQty'), sum(rows, 'returnedQty'), sum(rows, 'remainingQty')]
          : null,
      };
    case 'sales':
      return {
        headers: ['رقم الفاتورة', 'التاريخ', 'العميل', 'المندوب', 'نوع الدفع', 'الإجمالي', 'نقدي', 'آجل', 'إلكتروني', 'خط السير'],
        rows: rows.map((row) => [
          str(row, 'invoiceNumber'),
          formatDayTime(str(row, 'createdAt'), timezone, isEn),
          str(row, 'customerName'),
          str(row, 'repName'),
          labelOf(PAYMENT_TYPE_LABELS, str(row, 'paymentType')),
          num(row, 'total'),
          num(row, 'cashLeg'),
          num(row, 'creditLeg'),
          num(row, 'electronicLeg'),
          str(row, 'route'),
        ]),
        totalsRow: rows.length
          ? ['الإجمالي', '', '', '', '', sum(rows, 'total'), sum(rows, 'cashLeg'), sum(rows, 'creditLeg'), sum(rows, 'electronicLeg'), '']
          : null,
      };
    case 'collections':
      return {
        headers: ['التاريخ', 'العميل', 'المندوب', 'قناة الدفع', 'المبلغ'],
        rows: rows.map((row) => [
          formatDayTime(str(row, 'createdAt'), timezone, isEn),
          str(row, 'customerName'),
          str(row, 'repName'),
          labelOf(PAYMENT_CHANNEL_LABELS, str(row, 'paymentChannel')),
          num(row, 'amount'),
        ]),
        totalsRow: rows.length ? ['الإجمالي', '', '', '', sum(rows, 'amount')] : null,
      };
    case 'returns':
      return {
        headers: ['التاريخ', 'العميل', 'المندوب', 'الحالة', 'طريقة الرد', 'السبب', 'المبلغ'],
        rows: rows.map((row) => [
          formatDayTime(str(row, 'createdAt'), timezone, isEn),
          str(row, 'customerName'),
          str(row, 'repName'),
          labelOf(RETURN_STATUS_LABELS, str(row, 'status')),
          labelOf(REFUND_METHOD_LABELS, str(row, 'refundMethod')),
          labelOf(RETURN_REASON_LABELS, str(row, 'reason')),
          num(row, 'totalAmount'),
        ]),
        totalsRow: rows.length ? ['الإجمالي', '', '', '', '', '', sum(rows, 'totalAmount')] : null,
      };
    case 'visits':
      return {
        headers: ['اليوم', 'العميل', 'المندوب', 'النتيجة', 'السبب', 'خط السير'],
        rows: rows.map((row) => [
          formatDayKey(str(row, 'day'), isEn),
          str(row, 'customerName'),
          str(row, 'repName'),
          labelOf(VISIT_RESULT_LABELS, str(row, 'result')),
          str(row, 'reason'),
          str(row, 'route'),
        ]),
      };
    case 'trips':
      return {
        headers: ['الرحلة', 'اليوم', 'المندوب', 'الحالة', 'الكاش المحصّل', 'المصروفات', 'الكاش المتوقع تسليمه', 'العجز', 'الزيادة', 'العربية', 'المخزن'],
        rows: rows.map((row) => [
          `#${num(row, 'id')}`,
          formatDayKey(str(row, 'businessDay'), isEn),
          str(row, 'repName'),
          labelOf(TRIP_STATUS_LABELS, str(row, 'status')),
          num(row, 'cashCollected'),
          num(row, 'expenses'),
          num(row, 'expectedCashToHandOver'),
          num(row, 'shortage'),
          num(row, 'overage'),
          str(row, 'vehicleName'),
          str(row, 'warehouseName'),
        ]),
        totalsRow: rows.length
          ? (['الإجمالي', '', '', '', sum(rows, 'cashCollected'), sum(rows, 'expenses'), sum(rows, 'expectedCashToHandOver'), sum(rows, 'shortage'), sum(rows, 'overage'), '', ''] as ReportCell[])
          : null,
      };
  }
}
