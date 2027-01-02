import type { VanReportExport, VanReportRepRow, VanReportTabKey } from '../../api/van-reports.api';
import { vanReportTabTable } from './reports-tab-table';

// Excel export for van reports: sheet 1 is the per-rep summary,
// sheet 2 is the currently open tab exactly as the backend returned
// it. xlsx loads dynamically so the reports page chunk stays light
// for everyone who never exports.

function summaryRows(summary: VanReportRepRow[]): Array<Record<string, string | number>> {
  return summary.map((row) => ({
    'المندوب': row.repName,
    'عدد الرحلات': row.tripCount,
    'صافي البيع شامل الضريبة': row.netSalesInclTax,
    'إجمالي البيع': row.grossSales,
    'قبل الضريبة': row.netBeforeTax,
    'الضريبة': row.taxAmount,
    'بيع نقدي': row.cashSales,
    'بيع آجل': row.creditSales,
    'بيع إلكتروني': row.electronicSales,
    'تقسيمة دفع غير مثبتة': row.unverifiedSplitAmount,
    'عدد الفواتير': row.invoiceCount,
    'مرتجع معتمد': row.approvedReturns,
    'نسبة المرتجع %': row.returnsPct,
    'مرتجعات قيد الاعتماد': row.pendingReturnsCount,
    'تحصيل آجل': row.creditCollections,
    'تحصيل آجل نقدي': row.creditCollectionsCash,
    'تحصيل آجل إلكتروني': row.creditCollectionsElectronic,
    'صافي حركة الآجل': row.netCreditMovement,
    'فرق سعر الاستبدال': row.swapPriceDiff,
    'المصروفات': row.expenses,
    'الكاش المتوقع تسليمه': row.expectedCashToHandOver,
    'مستحق للمندوب': row.expenseReimbursementDue,
    'العجز': row.shortage,
    'الزيادة': row.overage,
    'زيارات بيع': row.visits.sale,
    'زيارات تحصيل فقط': row.visits.collectionOnly,
    'زيارات سلبية': row.visits.negative,
    'إجمالي الزيارات': row.visits.total,
  }));
}

export async function downloadVanReportsExcel(
  data: VanReportExport,
  tabLabel: string,
  tab?: VanReportTabKey,
  timezone = 'Africa/Cairo',
): Promise<void> {
  const XLSX = await import('xlsx');
  const workbook = XLSX.utils.book_new();

  const summaryWithTotals = data.totals ? [...data.summary, { ...data.totals, repName: 'الإجمالي' }] : data.summary;
  const summarySheet = XLSX.utils.json_to_sheet(summaryRows(summaryWithTotals));
  XLSX.utils.book_append_sheet(workbook, summarySheet, 'ملخص المناديب');

  // Arabic headers/labels + totals, same mapping as print — the raw
  // English-keyed rows never reach the reviewer's sheet.
  const tabTable = tab ? vanReportTabTable(tab, data.tabRows, timezone) : null;
  const tabSheetRows = tabTable
    ? [...tabTable.rows, ...(tabTable.totalsRow ? [tabTable.totalsRow] : [])].map((row) =>
        Object.fromEntries(tabTable.headers.map((header, index) => [header, row[index] ?? ''])),
      )
    : data.tabRows;
  const tabSheet = XLSX.utils.json_to_sheet(
    tabSheetRows.length > 0 ? tabSheetRows : [{ 'لا توجد بيانات': '' }],
    tabTable ? { header: tabTable.headers } : undefined,
  );
  // Excel sheet names cap at 31 chars and ban []:*?/\ characters.
  const safeTabName = (data.tabName || tabLabel).replace(/[\[\]:*?/\\]/g, ' ').slice(0, 31) || 'التبويب';
  XLSX.utils.book_append_sheet(workbook, tabSheet, safeTabName);

  if (data.custody && data.custody.length > 0) {
    const custodySheet = XLSX.utils.json_to_sheet(
      data.custody.map((row) => ({
        'العربية': row.vehicleName,
        'افتتاحي': row.openingQty,
        'محمّل': row.loadedQty,
        'مباع': row.soldQty,
        'مرتجع': row.returnedQty,
        'استبدال خارج': row.swapOutQty,
        'مفرّغ': row.unloadedQty,
        'تسويات': row.adjustmentQty,
        'المتوقع': row.expectedQty,
        'الفعلي': row.actualQty,
        'الفرق': row.varianceQty,
        'تالف لموقع الحجر': row.damagedToQuarantineQty,
      })),
    );
    XLSX.utils.book_append_sheet(workbook, custodySheet, 'عهدة البضاعة');
  }

  const rangeSuffix = data.range?.fromDate && data.range?.toDate ? `_${data.range.fromDate}_${data.range.toDate}` : '';
  XLSX.writeFile(workbook, `تقارير_التوزيع_والفان${rangeSuffix}.xlsx`);
}
