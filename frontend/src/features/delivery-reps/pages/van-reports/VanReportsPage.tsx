import { useCallback, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '@/shared/components/page-header';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { BarChartIcon, DownloadIcon, PrinterIcon, RefreshCwIcon } from '@/shared/components/icons/AppIcons';
import { useHasAnyPermission } from '@/shared/hooks/use-permission';
import {
  vanReportsApi,
  type VanReportQuery,
  type VanReportTabKey,
} from '../../api/van-reports.api';
import { TAB_OPTIONS } from '../../components/van-reports/reports-format';
import { ReportsFilters } from '../../components/van-reports/reports-filters';
import { ExceptionsStrip, ReportsCards } from '../../components/van-reports/reports-cards';
import { RepsTable } from '../../components/van-reports/reps-table';
import { ReportsTabs } from '../../components/van-reports/reports-tabs';
import type { InnerFilters } from '../../components/van-reports/reports-tab-filters';
import { downloadVanReportsExcel } from '../../components/van-reports/reports-export';
import { vanReportTabTable } from '../../components/van-reports/reports-tab-table';
import { buildReportTablePrintHtml } from '@/shared/lib/report-table-export';
import { printHtmlDocument } from '@/lib/browser';

// تقارير التوزيع والفان V1 — read-only reporting over the van module.
// Access: deliveryRepsAdmin (supervisor) OR reports, on top of the
// deliveryReps feature gate in access.ts. A reports-only holder sees
// this page and nothing else of the van center: the admin console
// keeps its own deliveryRepsAdmin gate.

const PRINT_STYLE = `
@media print {
  .van-reports-no-print { display: none !important; }
  .van-reports-print-root { padding: 0 !important; }
}
`;

export default function VanReportsPage() {
  const { t } = useTranslation();
  const canView = useHasAnyPermission(['deliveryRepsAdmin', 'reports']);
  const [query, setQuery] = useState<VanReportQuery>({ preset: 'today' });
  const [activeTab, setActiveTab] = useState<VanReportTabKey>('sales');
  const [tabFilters, setTabFilters] = useState<Record<string, string>>({});
  const handleTabFilters = useCallback((f: InnerFilters) => setTabFilters({ ...f }), []);
  const [isExporting, setIsExporting] = useState(false);

  const customIncomplete = query.preset === 'custom' && (!query.fromDate || !query.toDate);

  const metaQuery = useQuery({
    queryKey: ['van-reports-filters'],
    queryFn: () => vanReportsApi.filters(),
    enabled: canView,
    staleTime: 60_000,
  });

  const overviewQuery = useQuery({
    queryKey: ['van-reports-overview', query],
    queryFn: () => vanReportsApi.overview(query),
    enabled: canView && !customIncomplete,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    placeholderData: (previous) => previous,
  });

  const overview = overviewQuery.data;
  const timezone = overview?.range.timezone || metaQuery.data?.timezone || 'Africa/Cairo';

  const [isPrinting, setIsPrinting] = useState(false);

  // Print = the FULL filtered tab (same export payload as Excel),
  // never window.print of the page with only its 25-row page.
  const handlePrint = async () => {
    setIsPrinting(true);
    try {
      const data = await vanReportsApi.exportData({ ...query, ...tabFilters }, activeTab);
      const tabLabel = TAB_OPTIONS.find((option) => option.value === activeTab)?.label || activeTab;
      const repName = query.repId
        ? metaQuery.data?.reps.find((rep) => rep.id === query.repId)?.name || `#${query.repId}`
        : 'كل المناديب';
      const table = vanReportTabTable(activeTab, data.tabRows, timezone);
      printHtmlDocument(
        `${tabLabel} — تقارير التوزيع والفان`,
        buildReportTablePrintHtml({
          ...table,
          metaLines: [
            `الفترة: ${data.range.fromDate} إلى ${data.range.toDate}`,
            `المندوب: ${repName}`,
            tabFilters.search ? `${activeTab === 'items' ? 'بحث بالصنف' : 'بحث'}: ${tabFilters.search}` : '',
            `عدد الصفوف: ${data.tabRows.length}${data.truncated ? ' (تم الاقتصار على أول 5000 صف — ضيّق الفترة أو الفلاتر)' : ''}`,
          ],
        }),
        { pageSize: 'A4', orientation: table.headers.length > 7 ? 'landscape' : 'portrait' },
      );
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t('delivery_reps.van_reports.print_failed', 'فشلت الطباعة'),
      );
    } finally {
      setIsPrinting(false);
    }
  };

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const data = await vanReportsApi.exportData({ ...query, ...tabFilters }, activeTab);
      const tabLabel = TAB_OPTIONS.find((option) => option.value === activeTab)?.label || activeTab;
      await downloadVanReportsExcel(data, tabLabel, activeTab, timezone);
      toast.success(
        data.truncated
          ? t('delivery_reps.van_reports.export_truncated', 'تم التصدير مقتصرًا على أول 5000 صف — ضيّق الفترة أو الفلاتر لباقي الصفوف')
          : t('delivery_reps.van_reports.export_success', 'تم تصدير ملف Excel بنجاح'),
      );
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t('delivery_reps.van_reports.export_failed', 'فشل تصدير ملف Excel'),
      );
    } finally {
      setIsExporting(false);
    }
  };

  if (!canView) {
    return (
      <div dir="rtl" style={{ maxWidth: '1280px', width: 'min(100%, 1280px)', margin: '0 auto', padding: '48px 16px', textAlign: 'center', boxSizing: 'border-box' }}>
        <strong style={{ fontSize: '1.05rem', fontWeight: 800, color: '#0f172a' }}>
          {t('delivery_reps.van_reports.no_access_title', 'هذه الشاشة تحتاج صلاحية تقارير أو إشراف الفان')}
        </strong>
        <p style={{ color: '#64748b', marginTop: '8px' }}>
          {t('delivery_reps.van_reports.no_access_hint', 'اطلب من الإدارة منحك صلاحية التقارير أو إشراف الفان لعرض تقارير التوزيع.')}
        </p>
      </div>
    );
  }

  return (
    <div
      dir="rtl"
      className="van-reports-print-root"
      style={{
        maxWidth: '1280px',
        width: 'min(100%, 1280px)',
        margin: '0 auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
        padding: '16px 0',
        minWidth: 0,
        boxSizing: 'border-box',
      }}
    >
      <style>{PRINT_STYLE}</style>
      <PageHeader
        title={t('delivery_reps.van_reports.title', 'تقارير التوزيع والفان')}
        description={t('delivery_reps.van_reports.subtitle', 'بيع وتحصيل ومرتجعات وزيارات ورحلات المناديب في فترة واحدة')}
        actions={
          <div className="van-reports-no-print" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              onClick={() => {
                metaQuery.refetch();
                overviewQuery.refetch();
              }}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '12.5px', backgroundColor: '#ffffff', border: '1px solid #cbd5e1', color: '#1e293b' }}
            >
              <RefreshCwIcon size={15} color="#170e5e" />
              {t('delivery_reps.van_reports.refresh', 'تحديث')}
            </Button>
            <Button
              variant="secondary"
              disabled={isPrinting || customIncomplete}
              onClick={handlePrint}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '12.5px', backgroundColor: '#ffffff', border: '1px solid #cbd5e1', color: '#1e293b' }}
            >
              <PrinterIcon size={15} color="#170e5e" />
              {isPrinting
                ? t('delivery_reps.van_reports.printing', 'جارٍ تجهيز الطباعة...')
                : t('delivery_reps.van_reports.print', 'طباعة')}
            </Button>
            <Button
              variant="primary"
              disabled={isExporting || customIncomplete}
              onClick={handleExport}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#170e5e', color: '#ffffff', fontWeight: 700, fontSize: '12.5px' }}
            >
              <DownloadIcon size={15} />
              {isExporting
                ? t('delivery_reps.van_reports.exporting', 'جارٍ التصدير...')
                : t('delivery_reps.van_reports.export_excel', 'تصدير Excel')}
            </Button>
          </div>
        }
      />

      <ReportsFilters
        meta={metaQuery.data}
        query={query}
        onChange={setQuery}
        rangeFrom={overview?.range.fromDate}
        rangeTo={overview?.range.toDate}
        unlinkedCount={overview?.unlinkedCount || 0}
        posOnTripCount={overview?.cards.netSales.posOnTripCount || 0}
      />

      {customIncomplete ? (
        <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '12px', padding: '18px', color: '#92400e', fontSize: '13px', fontWeight: 700, textAlign: 'center' }}>
          {t('delivery_reps.van_reports.custom_range_hint', 'اختر تاريخ البداية والنهاية لعرض التقرير')}
        </div>
      ) : overviewQuery.isLoading ? (
        <div style={{ minHeight: '320px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '13px', fontWeight: 600 }}>
          {t('delivery_reps.van_reports.loading', 'جارٍ تحميل البيانات...')}
        </div>
      ) : overviewQuery.isError || !overview ? (
        <div style={{ minHeight: '220px', display: 'flex', flexDirection: 'column', gap: '10px', alignItems: 'center', justifyContent: 'center', color: '#b91c1c', fontSize: '13px', fontWeight: 700 }}>
          <BarChartIcon size={22} />
          {t('delivery_reps.van_reports.load_failed', 'تعذّر تحميل بيانات التبويب')}
          <button
            type="button"
            onClick={() => overviewQuery.refetch()}
            style={{ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid #b91c1c', background: '#ffffff', color: '#b91c1c', fontWeight: 700, cursor: 'pointer' }}
          >
            {t('delivery_reps.van_reports.retry', 'إعادة المحاولة')}
          </button>
        </div>
      ) : (
        <>
          <ExceptionsStrip exceptions={overview.exceptions} />
          <ReportsCards cards={overview.cards} />
          <RepsTable
            reps={overview.reps}
            totals={overview.totals}
            selectedRepId={query.repId}
            onSelectRep={(repId) => setQuery((current) => ({ ...current, repId }))}
          />
          <ReportsTabs
            meta={metaQuery.data}
            query={query}
            timezone={timezone}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            onFiltersChange={handleTabFilters}
          />
        </>
      )}
    </div>
  );
}
