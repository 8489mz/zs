import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { QueryCard } from '@/shared/components/query-card';
import { ReportMetricCard } from '@/features/reports/components/ReportMetricCard';
import { formatCurrency } from '@/lib/format';
import { getCurrencyDecimals } from '@/lib/currencies';
import type { ReportsSectionContentProps } from '@/features/reports/components/reports-section.types';
import { relativePercent } from '@/features/reports/lib/reports-format';
import { treasuryFlowScopeLabel } from '@/shared/lib/treasury-scope-label';
import { Button } from '@/shared/ui/button';
import { ReportPrintMenu } from '@/shared/components/ReportPrintMenu';
import { buildReportTableExcelRows, buildReportTablePrintHtml, type ReportTableInput } from '@/shared/lib/report-table-export';
import { downloadExcelFile, printHtmlDocument } from '@/lib/browser';
import { toast } from '@/shared/components/system-alert';

export function TreasuryReportSection({
  report,
  reportQuery,
  accountingFinancialSummary,
  accountingFinancialSummaryLoading,
  accountingCashMovement,
  accountingCashMovementLoading,
  operatingSignalRows,
  formatPercent,
  rangeDays
}: Pick<ReportsSectionContentProps, 'report' | 'reportQuery' | 'accountingFinancialSummary' | 'accountingFinancialSummaryLoading' | 'accountingCashMovement' | 'accountingCashMovementLoading' | 'operatingSignalRows' | 'formatPercent' | 'rangeDays'>) {
  const { t } = useTranslation();
  const financial = accountingFinancialSummary?.cards;
  const cash = accountingCashMovement?.totals;
  /* INV-REPORTS-PARTIAL-TOTALS: every card below reads from the report
  summary AND the accounting sources (cash movement / financial summary)
  through `??` fallback chains, so a card is ready only when all three
  have loaded. Showing the first source's number while the others are
  still loading displayed partial totals as if final (live: "إجمالي
  الداخل" swept 266.00 … 508.00 before settling on 851.00). */
  const cardsLoading = reportQuery.isLoading || accountingCashMovementLoading || accountingFinancialSummaryLoading;
  const cashIn = report?.treasury.cashIn ?? cash?.totalIn ?? 0;
  const cashOut = report?.treasury.cashOut ?? cash?.totalOut ?? 0;
  const netCash = report?.treasury.net ?? cash?.netMovement ?? financial?.netCashMovement ?? 0;
  const grossProfit = report?.commercial.grossProfit ?? financial?.grossProfit ?? 0;
  const expenses = report?.expenses.total ?? financial?.operatingExpenses ?? 0;
  /* INV-REPORTS-OPERATING-MATERIALS-6900: the expenses total is the
  recorded expenses-table figure PLUS the final-issue 6900 amount,
  which has no expenses row. The split below breaks it out so the
  760.00-style figure is visible on its own; recordedTotal is derived
  (total − materials) on old payloads that predate the split fields. */
  const operatingMaterialsTotal = report?.expenses.operatingMaterialsTotal ?? 0;
  const recordedExpensesTotal = report?.expenses.recordedTotal ?? expenses - operatingMaterialsTotal;
  const operatingMaterialsLabel = report?.expenses.operatingMaterialsLabel ?? 'مواد تشغيل مصروفة (6900)';
  const netProfit = report?.commercial.netOperatingProfit ?? financial?.netProfit ?? 0;
  const grossMarginPercent = report?.commercial.grossMarginPercent ?? (financial?.netSales ? (grossProfit / Math.max(1, financial.netSales)) * 100 : 0);
  const values = [cashIn, cashOut, netCash, grossProfit, expenses, netProfit];
  const treasuryScope = treasuryFlowScopeLabel(report?.treasury ? 'treasury_transactions' : 'general_ledger', rangeDays);

  // INV-REPORT-PRINT-EXPORT-PARITY: the displayed metrics, as shown.
  const treasuryTable = (): ReportTableInput => ({
    headers: ['المؤشر', 'القيمة'],
    rows: [
      ['إجمالي الداخل', cashIn],
      ['إجمالي الخارج', cashOut],
      ['صافي حركة النقدية', netCash],
      ['مجمل الربح', grossProfit],
      ['المصروفات', expenses],
      ['منها: المصروفات المسجلة', recordedExpensesTotal],
      [`منها: ${operatingMaterialsLabel}`, operatingMaterialsTotal],
      ['صافي الربح', netProfit],
      ['هامش الربح', formatPercent(grossMarginPercent)],
      ...operatingSignalRows.map((row) => [row.label, row.value] as [string, string]),
    ],
    metaLines: [treasuryScope, report?.range ? `الفترة: ${report.range.from} إلى ${report.range.to}` : ''],
  });
  const handlePrint = () => {
    try {
      printHtmlDocument('الخزنة والربحية', buildReportTablePrintHtml(treasuryTable()), { pageSize: 'A4' });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'فشلت الطباعة');
    }
  };
  const handleExport = () => {
    const table = treasuryTable();
    downloadExcelFile('الخزنة_والربحية.xlsx', table.headers, buildReportTableExcelRows(table));
  };

  return (
    <QueryCard
      title={t('reports.sections.treasury_report_section.s0', "الخزنة والربحية")}
      description={t('reports.sections.treasury_report_section.s1', "قراءة مركزة لحركة النقدية والبنك وصافي الربح في تبويب مستقل.")}
      actions={(
        <div className="actions compact-actions">
          <Button variant="secondary" onClick={handleExport} disabled={!report || cardsLoading}>تصدير Excel</Button>
          <ReportPrintMenu onPrintA4={handlePrint} disabled={!report || cardsLoading} />
          <span className="nav-pill">{t('reports.sections.treasury_report_section.s2', "الخزنة والربحية")}</span>
        </div>
      )}
      isLoading={reportQuery.isLoading}
      isError={reportQuery.isError}
      error={reportQuery.error}
      isEmpty={!report}
      loadingText={t('reports.sections.treasury_report_section.s3', "جاري تحميل مؤشرات الربحية والخزنة...")}
      emptyTitle={t('reports.sections.treasury_report_section.s4', "لا توجد بيانات كافية لهذا التبويب")}
      emptyHint={t('reports.sections.treasury_report_section.s5', "راجع الفترة أو أضف حركات نقدية وبيع وشراء.")}
    >
      <div className="reports-spotlight-grid section-spotlight-grid compact-spotlight-grid">
        <ReportMetricCard isLoading={cardsLoading} label={t('reports.sections.treasury_report_section.s6', "إجمالي الداخل")} value={cashIn} helper={`${t('reports.sections.treasury_report_section.s7', "داخل النقدية والبنك")} · ${treasuryScope}`} tone="success" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(cashIn, values)} />
        <ReportMetricCard isLoading={cardsLoading} label={t('reports.sections.treasury_report_section.s8', "إجمالي الخارج")} value={cashOut} helper={`${t('reports.sections.treasury_report_section.s9', "خارج النقدية والبنك")} · ${treasuryScope}`} tone="danger" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(cashOut, values)} />
        <ReportMetricCard isLoading={cardsLoading} label={t('reports.sections.treasury_report_section.s10', "صافي حركة النقدية")} value={netCash} helper={treasuryScope} tone={netCash >= 0 ? 'success' : 'danger'} formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(netCash, values)} />
        <ReportMetricCard isLoading={cardsLoading} label={t('reports.sections.treasury_report_section.s12', "مجمل الربح")} value={grossProfit} helper={t('reports.sections.treasury_report_section.s13', "بعد تكلفة البضاعة")} tone="success" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(grossProfit, values)} />
        <ReportMetricCard isLoading={cardsLoading} label={t('reports.sections.treasury_report_section.s14', "المصروفات")} value={expenses} helper={t('reports.sections.treasury_report_section.s15', "مصروفات تشغيلية")} tone="warning" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(expenses, values)} />
        <ReportMetricCard isLoading={cardsLoading} label={t('reports.sections.treasury_report_section.s16', "صافي الربح")} value={netProfit} helper={`هامش الربح: ${formatPercent(grossMarginPercent)}`} tone={netProfit >= 0 ? 'success' : 'danger'} formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(netProfit, values)} />
      </div>
      <div className="metric-list reports-metric-list">
        {report?.delivery ? (
          <div className="metric-row" key="delivery-fees">
            <span>{t('reports.sections.treasury_report_section.s17', "رسوم التوصيل (")}{report.delivery.mode === 'store_fleet' ? t('reports.sections.treasury_report_section.s18', "أسطول المتجر - إيراد") : t('reports.sections.treasury_report_section.s19', "مناديب حرة - مستحق للمندوب")})</span>
            <strong>{formatCurrency(report.delivery.total)} ({report.delivery.count} {t('reports.sections.treasury_report_section.s20', "طلب)")}</strong>
          </div>
        ) : null}
        {operatingSignalRows.map((row) => (
          <div className="metric-row" key={row.label}>
            <span>{row.label}</span>
            <strong>{row.value}</strong>
          </div>
        ))}
        {report ? (
          <>
            <div className="metric-row" key="expenses-recorded">
              <span>{t('reports.sections.treasury_report_section.s21', 'منها: المصروفات المسجلة')}</span>
              <strong>{formatCurrency(recordedExpensesTotal)}</strong>
            </div>
            <div className="metric-row" key="expenses-operating-materials">
              <span>{`${t('reports.sections.treasury_report_section.s22', 'منها: ')}${operatingMaterialsLabel}`}</span>
              <strong>{formatCurrency(operatingMaterialsTotal)}</strong>
            </div>
            <div className="metric-row" key="expenses-6900-crosslink">
              <span>{t('reports.sections.treasury_report_section.s23', 'تفصيل المصروفات (مسجلة + مواد تشغيل 6900 = الإجمالي)')}</span>
              <Link to="/reports/net_profit" style={{ color: '#170e5e', fontWeight: 700 }}>
                {t('reports.sections.treasury_report_section.s24', 'عرض في تقرير صافي الربح')}
              </Link>
            </div>
          </>
        ) : null}
      </div>
    </QueryCard>
  );
}
