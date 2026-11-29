import { escapeHtml, printHtmlDocument } from '@/lib/browser';
import { formatCurrency, formatDate } from '@/lib/format';
import { cashDrawerApi, type ShiftSoldItemsResponse } from '@/lib/api/cash-drawer';
import { toast } from '@/shared/components/system-alert';

export type SoldItemsSortBy = 'revenue' | 'qty';

export interface ShiftSoldItemsReceiptOptions {
  sortBy?: SoldItemsSortBy;
  pageSize?: 'receipt' | 'A4';
  printedAt?: Date;
}

function formatQty(value: number): string {
  const num = Number(value || 0);
  if (Number.isInteger(num)) {
    return new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 0 }).format(num);
  }
  return new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 3 }).format(num);
}

export function sortShiftSoldItems<T extends { name: string; qty: number; revenue: number }>(
  items: T[],
  sortBy: SoldItemsSortBy = 'revenue',
): T[] {
  return [...items].sort((a, b) => {
    if (sortBy === 'qty') {
      return (b.qty || 0) - (a.qty || 0) || (b.revenue || 0) - (a.revenue || 0) || a.name.localeCompare(b.name, 'ar');
    }
    return (b.revenue || 0) - (a.revenue || 0) || (b.qty || 0) - (a.qty || 0) || a.name.localeCompare(b.name, 'ar');
  });
}

export function generateShiftSoldItemsReceiptHtml(
  payload: ShiftSoldItemsResponse,
  storeName?: string,
  options?: ShiftSoldItemsReceiptOptions,
): string {
  const sortBy = options?.sortBy || 'revenue';
  const printedAt = options?.printedAt || new Date();
  const isClosed = Boolean(payload.shift.closedAt || payload.shift.status === 'closed');
  const sortedItems = sortShiftSoldItems(payload.items || [], sortBy);
  const locationLabel = [payload.shift.branchName, payload.shift.locationName].filter(Boolean).join(' - ') || 'الفرع الرئيسي';
  const sortLabel = sortBy === 'qty' ? 'مرتب حسب الأكثر كمية' : 'مرتب حسب الأعلى مبيعاً';

  return `
    <div style="font-family: system-ui, -apple-system, sans-serif; font-size: 10px; line-height: 1.35; color: #000; direction: rtl; text-align: right; width: 100%;">
      <div style="text-align: center; border-bottom: 1.5px solid #000; padding-bottom: 4px; margin-bottom: 5px;">
        <h2 style="margin: 0 0 2px; font-size: 14px; font-weight: 800;">${escapeHtml(storeName || 'مبيعات أصناف الوردية')}</h2>
        <div style="font-size: 10.5px; font-weight: 700;">تقرير مبيعات أصناف الوردية (${escapeHtml(sortLabel)})</div>
        <div style="margin-top: 2px;">
          ${isClosed
            ? '<span style="display: inline-block; padding: 2px 8px; border: 1.5px solid #000; font-weight: 800; font-size: 10.5px; background: #f1f5f9;">مبيعات الوردية النهائية (Z-Items)</span>'
            : '<span style="display: inline-block; padding: 2px 8px; border: 1.5px dashed #000; font-weight: 800; font-size: 10.5px; background: #fff;">مبيعات الوردية اللحظية (X-Items)</span>'
          }
        </div>
      </div>

      <div style="border-bottom: 1px dashed #000; padding-bottom: 4px; margin-bottom: 5px; font-size: 9.5px;">
        <div style="display: flex; justify-content: space-between; font-weight: 800; font-size: 10px;">
          <span>الوردية: <strong>#${escapeHtml(payload.shift.docNo || payload.shift.id)}</strong> (${escapeHtml(payload.shift.openedByName || 'كاشير')})</span>
          <span>${escapeHtml(locationLabel)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; margin-top: 1px;">
          <span>بداية الوردية: ${escapeHtml(payload.shift.openedAt ? formatDate(payload.shift.openedAt) : '—')}</span>
        </div>
        <div style="display: flex; justify-content: space-between; margin-top: 1px;">
          <span>نهاية الوردية: ${escapeHtml(payload.shift.closedAt ? formatDate(payload.shift.closedAt) : 'مفتوحة حتى الآن')}</span>
        </div>
        <div style="display: flex; justify-content: space-between; margin-top: 1px;">
          <span>وقت الطباعة: ${escapeHtml(formatDate(printedAt.toISOString()))}</span>
          <span>الفواتير: <strong>${payload.summary.invoiceCount}</strong></span>
        </div>
      </div>

      <table style="width: 100%; border-collapse: collapse; font-size: 9.5px; margin-bottom: 5px;">
        <thead>
          <tr style="border-bottom: 1.5px solid #000; background: #f1f5f9;">
            <th style="text-align: right; padding: 3px 2px;">الصنف</th>
            <th style="text-align: center; padding: 3px 2px; width: 48px;">الكمية</th>
            <th style="text-align: left; padding: 3px 2px; width: 70px;">الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          ${sortedItems.map((item, idx) => `
            <tr style="border-bottom: 1px dashed #cbd5e1;">
              <td style="padding: 3px 2px; font-weight: 600;">${idx + 1}. ${escapeHtml(item.name)}</td>
              <td style="text-align: center; padding: 3px 2px; font-weight: 700;">${formatQty(item.qty)}</td>
              <td style="text-align: left; padding: 3px 2px; font-weight: 700;">${formatCurrency(item.revenue)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <div style="border: 1.5px solid #000; border-radius: 4px; padding: 4px 6px; background: #fafafa; font-size: 9.5px;">
        <div style="display: flex; justify-content: space-between; margin-bottom: 1px;">
          <span>عدد الأصناف المباعة:</span>
          <strong>${payload.summary.itemsCount} صنف</strong>
        </div>
        <div style="display: flex; justify-content: space-between; margin-bottom: 1px;">
          <span>إجمالي الكميات:</span>
          <strong>${formatQty(payload.summary.totalQty)}</strong>
        </div>
        <div style="display: flex; justify-content: space-between; margin-bottom: 1px;">
          <span>إجمالي المبيعات (${payload.summary.invoiceCount} فاتورة):</span>
          <strong>${formatCurrency(payload.summary.salesTotal)}</strong>
        </div>
        ${payload.summary.discountsTotal > 0 ? `
        <div style="display: flex; justify-content: space-between; margin-bottom: 1px;">
          <span>الخصومات الممنوحة:</span>
          <strong>${formatCurrency(payload.summary.discountsTotal)}</strong>
        </div>` : ''}
        ${payload.summary.returnsTotal > 0 ? `
        <div style="display: flex; justify-content: space-between; margin-bottom: 1px;">
          <span>المرتجعات:</span>
          <strong>-${formatCurrency(payload.summary.returnsTotal)}</strong>
        </div>` : ''}
        <div style="display: flex; justify-content: space-between; font-weight: 800; font-size: 11px; border-top: 1.5px solid #000; padding-top: 2px; margin-top: 2px;">
          <span>صافي مبيعات الوردية:</span>
          <span>${formatCurrency(payload.summary.netSales)}</span>
        </div>
      </div>
    </div>
  `;
}

export function printShiftSoldItemsReceipt(
  payload: ShiftSoldItemsResponse,
  storeName?: string,
  options?: ShiftSoldItemsReceiptOptions,
): void {
  const html = generateShiftSoldItemsReceiptHtml(payload, storeName, options);
  const title = `مبيعات أصناف الوردية #${payload.shift.docNo || payload.shift.id}`;
  printHtmlDocument(title, html, {
    pageSize: options?.pageSize || 'receipt',
    layout: 'centered',
  });
}

export async function fetchAndPrintShiftSoldItems(
  shiftId: string,
  storeName?: string,
  options?: ShiftSoldItemsReceiptOptions,
): Promise<boolean> {
  try {
    const payload = await cashDrawerApi.getSoldItems(shiftId);
    if (!payload.items || payload.items.length === 0) {
      toast.info('لا توجد أصناف مباعة مسجلة في هذه الوردية بعد.');
      return false;
    }
    printShiftSoldItemsReceipt(payload, storeName, options);
    return true;
  } catch (err: any) {
    const message = err?.message || 'تعذر تحميل مبيعات أصناف الوردية للطباعة.';
    toast.error(message);
    return false;
  }
}
