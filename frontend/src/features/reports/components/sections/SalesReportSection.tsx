import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QueryCard } from '@/shared/components/query-card';
import { FormSection } from '@/shared/components/form-section';
import { Button } from '@/shared/ui/button';
import { ReportPrintMenu } from '@/shared/components/ReportPrintMenu';
import { DataTable } from '@/shared/ui/data-table';
import { ReportMetricCard } from '@/features/reports/components/ReportMetricCard';
import { formatQuantityValue, relativePercent } from '@/features/reports/lib/reports-format';
import { formatCurrency } from '@/lib/format';
import { getCurrencyDecimals } from '@/lib/currencies';
import type { ReportsSectionContentProps } from '@/features/reports/components/reports-section.types';

export function SalesReportSection({
  report,
  reportQuery,
  accountingFinancialSummary,
  accountingFinancialSummaryLoading,
  discountedOnly,
  onDiscountedOnlyChange,
  scopeFiltered,
  salesDailyAverage,
  purchaseDailyAverage,
  returnRatePercent,
  rangeDays,
  topProducts,
  exportTopProducts,
  printTopProducts,
  printSalesRegisterReport,
  formatPercent
}: Pick<ReportsSectionContentProps, 'report' | 'reportQuery' | 'accountingFinancialSummary' | 'accountingFinancialSummaryLoading' | 'discountedOnly' | 'onDiscountedOnlyChange' | 'scopeFiltered' | 'salesDailyAverage' | 'purchaseDailyAverage' | 'returnRatePercent' | 'rangeDays' | 'topProducts' | 'exportTopProducts' | 'printTopProducts' | 'printSalesRegisterReport' | 'formatPercent'>) {
  const { t } = useTranslation();
  const [productSortBy, setProductSortBy] = useState<'revenue' | 'qty'>('revenue');
  const [showAllProducts, setShowAllProducts] = useState(false);
  const [productSearch, setProductSearch] = useState('');

  const sortedProducts = useMemo(() => {
    const query = productSearch.trim().toLowerCase();
    const base = query
      ? topProducts.filter((item) => (item.name || '').toLowerCase().includes(query))
      : topProducts;
    return [...base].sort((a, b) => {
      if (productSortBy === 'qty') {
        return Number(b.qty || 0) - Number(a.qty || 0) || Number(b.revenue || 0) - Number(a.revenue || 0);
      }
      return Number(b.revenue || 0) - Number(a.revenue || 0) || Number(b.qty || 0) - Number(a.qty || 0);
    });
  }, [topProducts, productSortBy, productSearch]);

  const visibleProducts = showAllProducts || productSearch.trim().length > 0
    ? sortedProducts
    : sortedProducts.slice(0, 10);
  const totalSoldQty = useMemo(
    () => topProducts.reduce((sum, item) => sum + Number(item.qty || 0), 0),
    [topProducts],
  );
  const totalSoldRevenue = useMemo(
    () => topProducts.reduce((sum, item) => sum + Number(item.revenue || 0), 0),
    [topProducts],
  );
  // F13 (trial problem 27): under a user/location scope the tenant-wide
  // financial summary must never stand in for the scoped report — its
  // figures are unfiltered, so a filtered 0.00 summary showed nonzero
  // cards. Scoped: the cards read the report only.
  const financial = scopeFiltered ? undefined : accountingFinancialSummary?.cards;
  const salesTotal = report?.sales.total ?? financial?.grossSales ?? 0;
  const netSales = report?.sales.netSales ?? financial?.netSales ?? 0;
  const returnsAndDiscounts = report?.returns.total ?? (financial ? financial.salesReturns + financial.salesDiscounts : 0);
  const cogs = report?.commercial.cogs ?? financial?.cogs ?? 0;
  const grossProfit = report?.commercial.grossProfit ?? financial?.grossProfit ?? 0;
  const netProfit = report?.commercial.netOperatingProfit ?? financial?.netProfit ?? 0;
  const values = [salesTotal, netSales, returnsAndDiscounts, cogs, grossProfit, netProfit];
  /* INV-REPORTS-PARTIAL-TOTALS: the money cards read the report summary
  AND the financial summary through `??` fallback chains, so they are
  ready only when both have loaded; the delivery cards read the report
  summary only. */
  const moneyCardsLoading = reportQuery.isLoading || accountingFinancialSummaryLoading;

  return (
    <div className="page-stack">
      <QueryCard
        title={t('reports.sections.sales_report_section.s0', "مؤشرات البيع")}
        description={t('reports.sections.sales_report_section.s1', "تركيز مباشر على أرقام المبيعات ضمن النطاق الحالي مع الاحتفاظ بتفاصيل التشغيل مثل عدد الفواتير وأعلى الأصناف.")}
        actions={(
          <div className="actions compact-actions">
            {/* F13 (trial problem 18): discounted-invoices-only filter.
            Draft until the range is applied, like the location/user
            filters in the range card. */}
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={discountedOnly === true}
                onChange={(event) => onDiscountedOnlyChange?.(event.target.checked)}
              />
              {t('reports.sections.sales_report_section.s44', "المخصومة فقط")}
            </label>
            <ReportPrintMenu
              label={t('reports.sections.sales_report_section.s2', "طباعة (ملخص)")}
              onPrintA4={() => void printSalesRegisterReport(false, 'A4')}
              onPrintReceipt={() => void printSalesRegisterReport(false, 'receipt')}
              disabled={!report?.sales.count}
            />
            <ReportPrintMenu
              label={t('reports.sections.sales_report_section.s3', "طباعة (تفصيلي)")}
              onPrintA4={() => void printSalesRegisterReport(true, 'A4')}
              onPrintReceipt={() => void printSalesRegisterReport(true, 'receipt')}
              disabled={!report?.sales.count}
            />
            <span className="nav-pill">{t('reports.sections.sales_report_section.s4', "المبيعات")}</span>
          </div>
        )}
        isLoading={reportQuery.isLoading}
        isError={reportQuery.isError}
        error={reportQuery.error}
        isEmpty={!report}
        loadingText={t('reports.sections.sales_report_section.s5', "جاري تحميل بيانات البيع...")}
        emptyTitle={t('reports.sections.sales_report_section.s6', "لا توجد بيانات بيع للفترة الحالية")}
        emptyHint={t('reports.sections.sales_report_section.s7', "غيّر النطاق أو أضف مبيعات جديدة.")}
      >
        <div className="reports-spotlight-grid section-spotlight-grid">
          <ReportMetricCard isLoading={moneyCardsLoading} label={t('reports.sections.sales_report_section.s8', "عدد الفواتير")} value={report?.sales.count || 0} helper={t('reports.sections.sales_report_section.s9', "إجمالي البيع المسجل")} tone="primary" progress={relativePercent(report?.sales.count || 0, [report?.sales.count || 0, 1])} />
          <ReportMetricCard isLoading={moneyCardsLoading} label={t('reports.sections.sales_report_section.s10', "إجمالي البيع")} value={salesTotal} helper={t('reports.sections.sales_report_section.s11', "قبل المرتجعات والخصومات")} tone="primary" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(salesTotal, values)} />
          <ReportMetricCard isLoading={moneyCardsLoading} label={t('reports.sections.sales_report_section.s12', "صافي البيع")} value={netSales} helper={t('reports.sections.sales_report_section.s13', "أفضل رقم للمتابعة اليومية")} tone="success" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(netSales, values)} />
          <ReportMetricCard isLoading={moneyCardsLoading} label={t('reports.sections.sales_report_section.s14', "مردودات وخصومات")} value={returnsAndDiscounts} helper={t('reports.sections.sales_report_section.s15', "الأثر على البيع")} tone="danger" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(returnsAndDiscounts, values)} />
          <ReportMetricCard isLoading={moneyCardsLoading} label={t('reports.sections.sales_report_section.s16', "تكلفة البضاعة")} value={cogs} helper={t('reports.sections.sales_report_section.s17', "تكلفة البضاعة المباعة")} tone="warning" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(cogs, values)} />
          <ReportMetricCard isLoading={moneyCardsLoading} label={t('reports.sections.sales_report_section.s18', "مجمل الربح")} value={grossProfit} helper={t('reports.sections.sales_report_section.s19', "بعد تكلفة البضاعة")} tone="success" formatter={formatCurrency} decimals={getCurrencyDecimals()} progress={relativePercent(grossProfit, values)} />
        </div>
        <div className="two-column-grid" style={{ marginTop: 16 }}>
          <FormSection title={t('reports.sections.sales_report_section.s20', "قراءة يومية سريعة")} description={t('reports.sections.sales_report_section.s21', "أرقام مختصرة لصاحب النشاط بدون فتح جداول إضافية.")}>
            <div className="detail-grid">
              <div className="detail-item"><div className="detail-label">{t('reports.sections.sales_report_section.s22', "متوسط البيع اليومي")}</div><div className="detail-value">{formatCurrency(salesDailyAverage)}</div></div>
              <div className="detail-item"><div className="detail-label">{t('reports.sections.sales_report_section.s23', "متوسط الشراء اليومي")}</div><div className="detail-value">{formatCurrency(purchaseDailyAverage)}</div></div>
              <div className="detail-item"><div className="detail-label">{t('reports.sections.sales_report_section.s24', "معدل المرتجعات")}</div><div className="detail-value">{formatPercent(returnRatePercent)}</div></div>
              <div className="detail-item"><div className="detail-label">{t('reports.sections.sales_report_section.s25', "الأيام المغطاة")}</div><div className="detail-value">{rangeDays} {t('reports.sections.sales_report_section.s26', "يوم")}</div></div>
              <div className="detail-item"><div className="detail-label">{t('reports.sections.sales_report_section.s27', "صافي الربح")}</div><div className="detail-value">{formatCurrency(netProfit)}</div></div>
            </div>
          </FormSection>
          <FormSection
            title={t('reports.sections.sales_report_section.s28_all', "مبيعات الأصناف")}
            description={t('reports.sections.sales_report_section.s29_all', "الأصناف المباعة خلال الفترة مرتبة تنازلياً مع طباعة ريسيت كامل.")}
            actions={(
              <div
                className="actions compact-actions"
                style={{
                  display: 'inline-flex',
                  flexDirection: 'row',
                  flexWrap: 'nowrap',
                  alignItems: 'center',
                  gap: '6px',
                  flexShrink: 0,
                }}
              >
                <Button
                  variant="secondary"
                  onClick={() => void exportTopProducts(productSortBy)}
                  disabled={!topProducts.length}
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                >
                  {t('reports.sections.sales_report_section.s30', "تصدير Excel")}
                </Button>
                <ReportPrintMenu
                  onPrintA4={() => void printTopProducts('A4', productSortBy)}
                  onPrintReceipt={() => void printTopProducts('receipt', productSortBy)}
                  disabled={!topProducts.length}
                  style={{ flexShrink: 0 }}
                />
              </div>
            )}
          >
            {topProducts.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-start', gap: '8px', marginBottom: '10px' }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', background: '#f8fafc', padding: '2px', borderRadius: '7px', border: '1px solid #e2e8f0' }}>
                  <button
                    type="button"
                    onClick={() => setShowAllProducts(false)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      height: '28px',
                      minHeight: '28px',
                      padding: '0 10px',
                      margin: 0,
                      borderRadius: '5px',
                      border: '1px solid transparent',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      lineHeight: 1,
                      whiteSpace: 'nowrap',
                      boxShadow: 'none',
                      boxSizing: 'border-box',
                      cursor: 'pointer',
                      background: !showAllProducts ? '#170e5e' : 'transparent',
                      color: !showAllProducts ? '#ffffff' : '#475569',
                    }}
                  >
                    {t('reports.sections.sales_report_section.top_10', "أعلى 10")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAllProducts(true)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      height: '28px',
                      minHeight: '28px',
                      padding: '0 10px',
                      margin: 0,
                      borderRadius: '5px',
                      border: '1px solid transparent',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      lineHeight: 1,
                      whiteSpace: 'nowrap',
                      boxShadow: 'none',
                      boxSizing: 'border-box',
                      cursor: 'pointer',
                      background: showAllProducts ? '#170e5e' : 'transparent',
                      color: showAllProducts ? '#ffffff' : '#475569',
                    }}
                  >
                    {t('reports.sections.sales_report_section.all_items', "كل الأصناف")} ({topProducts.length})
                  </button>
                </div>

                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', background: '#f8fafc', padding: '2px', borderRadius: '7px', border: '1px solid #e2e8f0' }}>
                  <button
                    type="button"
                    onClick={() => setProductSortBy('revenue')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      height: '28px',
                      minHeight: '28px',
                      padding: '0 10px',
                      margin: 0,
                      borderRadius: '5px',
                      border: '1px solid transparent',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      lineHeight: 1,
                      whiteSpace: 'nowrap',
                      boxShadow: 'none',
                      boxSizing: 'border-box',
                      cursor: 'pointer',
                      background: productSortBy === 'revenue' ? '#170e5e' : 'transparent',
                      color: productSortBy === 'revenue' ? '#ffffff' : '#475569',
                    }}
                  >
                    {t('reports.sections.sales_report_section.sort_revenue', "الأعلى إيراداً")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setProductSortBy('qty')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      height: '28px',
                      minHeight: '28px',
                      padding: '0 10px',
                      margin: 0,
                      borderRadius: '5px',
                      border: '1px solid transparent',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      lineHeight: 1,
                      whiteSpace: 'nowrap',
                      boxShadow: 'none',
                      boxSizing: 'border-box',
                      cursor: 'pointer',
                      background: productSortBy === 'qty' ? '#170e5e' : 'transparent',
                      color: productSortBy === 'qty' ? '#ffffff' : '#475569',
                    }}
                  >
                    {t('reports.sections.sales_report_section.sort_qty', "الأكثر كمية")}
                  </button>
                </div>

                {topProducts.length > 10 ? (
                  <input
                    type="search"
                    value={productSearch}
                    onChange={(event) => setProductSearch(event.target.value)}
                    placeholder={t('reports.sections.sales_report_section.search_items', "بحث داخل أصناف الفترة...")}
                    style={{
                      flex: '1 1 160px',
                      minWidth: '140px',
                      height: '32px',
                      padding: '4px 10px',
                      fontSize: '12px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      color: '#0f172a',
                      boxSizing: 'border-box',
                    }}
                  />
                ) : null}
              </div>
            ) : null}

            <div className={showAllProducts ? 'thin-scrollbar' : undefined} style={showAllProducts ? { maxHeight: '380px', overflowY: 'auto' } : undefined}>
              <DataTable
                ariaLabel={t('reports.sections.sales_report_section.s31_all', "مبيعات الأصناف")}
                columns={[
                  { key: 'name', header: t('reports.sections.sales_report_section.s32', "الصنف"), cell: (row) => row.name },
                  { key: 'qty', header: t('reports.sections.sales_report_section.s33', "الكمية"), cell: (row) => formatQuantityValue(row.qty || 0) },
                  { key: 'revenue', header: t('reports.sections.sales_report_section.s34', "الإيراد"), cell: (row) => formatCurrency(row.revenue || 0) },
                ]}
                rows={visibleProducts}
                empty={<div className="muted small">{t('reports.sections.sales_report_section.s35', "لا توجد أصناف مباعة في هذا النطاق.")}</div>}
              />
            </div>

            {topProducts.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginTop: '10px', padding: '8px 10px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '12px', color: '#334155' }}>
                <span><strong>{topProducts.length}</strong> صنف مباع (الطباعة والتصدير يشملان كافة الأصناف)</span>
                <span>إجمالي الكميات: <strong>{formatQuantityValue(totalSoldQty)}</strong> &nbsp;|&nbsp; إجمالي الأصناف: <strong>{formatCurrency(totalSoldRevenue)}</strong></span>
              </div>
            ) : null}
          </FormSection>
        </div>

        <div style={{ marginTop: 16 }}>
          <FormSection
            title={t('reports.sections.sales_report_section.s36', "إحصائيات وتفصيل رسوم التوصيل والمناديب")}
            description={t('reports.sections.sales_report_section.s37', "فصل دقيق بين مستحقات المناديب الحرة (طياري) وإيرادات أسطول المتجر ونسبة الطيارين وصافي أرباح المحل.")}
          >
            <div className="reports-spotlight-grid delivery-spotlight-grid">
              <ReportMetricCard isLoading={reportQuery.isLoading}
                label={t('reports.sections.sales_report_section.s38', "إجمالي رسوم التوصيل")}
                value={report?.delivery?.total || 0}
                helper={`${report?.delivery?.count || 0} رحلة توصيل إجمالية`}
                tone="primary"
                formatter={formatCurrency} decimals={getCurrencyDecimals()}
              />
              <ReportMetricCard isLoading={reportQuery.isLoading}
                label={t('reports.sections.sales_report_section.s39', "مناديب حرة (طياري)")}
                value={report?.delivery?.freelanceTotal || 0}
                helper={`${report?.delivery?.freelanceCount || 0} رحلة (مستحقات للمناديب لا تدخل الخزينة)`}
                tone="warning"
                formatter={formatCurrency} decimals={getCurrencyDecimals()}
              />
              <ReportMetricCard isLoading={reportQuery.isLoading}
                label={t('reports.sections.sales_report_section.s40', "أسطول المتجر (إجمالي محصل)")}
                value={report?.delivery?.storeFleetTotal || 0}
                helper={`${report?.delivery?.storeFleetCount || 0} رحلة توصيل داخلي`}
                tone="primary"
                formatter={formatCurrency} decimals={getCurrencyDecimals()}
              />
              {Number(report?.delivery?.commissionRate || 0) > 0 ? (
                <ReportMetricCard isLoading={reportQuery.isLoading}
                  label={`عمولة طياري الأسطول (${report?.delivery?.commissionRate || 0}%)`}
                  value={report?.delivery?.storeFleetCourierShare || 0}
                  helper={t('reports.sections.sales_report_section.s41', "مستحقات للطيارين من التوصيل الداخلي")}
                  tone="warning"
                  formatter={formatCurrency} decimals={getCurrencyDecimals()}
                />
              ) : null}
              <ReportMetricCard isLoading={reportQuery.isLoading}
                label={t('reports.sections.sales_report_section.s42', "صافي ربح المحل من التوصيل")}
                value={report?.delivery?.storeProfit || 0}
                helper={Number(report?.delivery?.commissionRate || 0) > 0 ? `بعد خصم ${report?.delivery?.commissionRate}% نسبة الطيارين` : t('reports.sections.sales_report_section.s43', "الأرباح المضافة لدخل النشاط")}
                tone={Number(report?.delivery?.storeProfit || 0) > 0 ? 'success' : undefined}
                formatter={formatCurrency} decimals={getCurrencyDecimals()}
              />
            </div>
          </FormSection>
        </div>
      </QueryCard>
    </div>
  );
}
