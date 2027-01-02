import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { reportsApi, DebtAgingPartyRow } from '@/features/reports/api/reports.api';
import { formatCurrency } from '@/lib/format';
import { deliveryRepsApi } from '@/shared/api/delivery-reps.api';
import { Button } from '@/shared/ui/button';
import { CustomSelect } from '@/shared/ui/custom-select';
import { ReportPrintMenu } from '@/shared/components/ReportPrintMenu';
import { buildReportTableExcelRows, buildReportTablePrintHtml, type ReportTableInput } from '@/shared/lib/report-table-export';
import { downloadExcelFile, printHtmlDocument } from '@/lib/browser';
import { toast } from '@/shared/components/system-alert';

export function DebtAgingReportSection() {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<'receivables' | 'payables'>('receivables');
  const [search, setSearch] = useState('');
  const [selectedRepId, setSelectedRepId] = useState('');
  const parsedRepId = activeTab === 'receivables' && selectedRepId ? Number(selectedRepId) : undefined;

  const repsQuery = useQuery({
    queryKey: ['reports', 'delivery-reps-options'],
    queryFn: () => deliveryRepsApi.list(),
    staleTime: 60_000,
    retry: false,
  });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['reports', 'debt-aging', parsedRepId ?? 'all'],
    queryFn: () => reportsApi.debtAging(parsedRepId ? { deliveryRepId: parsedRepId } : undefined),
    staleTime: 60_000,
  });

  if (isLoading) {
    return (
      <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>
        {t('reports.sections.debt_aging_report_section.s0', "جاري حساب وتحميل تقرير أعمار الديون...")}
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div style={{ padding: '24px', textAlign: 'center', color: '#dc2626' }}>
        {t('reports.sections.debt_aging_report_section.s1', "تعذر تحميل تقرير أعمار الديون.")} <Button variant="secondary" onClick={() => refetch()}>{t('reports.sections.debt_aging_report_section.s2', "إعادة المحاولة")}</Button>
      </div>
    );
  }

  const summary = activeTab === 'receivables' ? data.receivablesSummary : data.payablesSummary;
  const rows: DebtAgingPartyRow[] = activeTab === 'receivables' ? data.receivables : data.payables;

  const filteredRows = rows.filter((r) =>
    r.name.toLowerCase().includes(search.toLowerCase()) || r.phone.includes(search)
  );

  // INV-REPORT-PRINT-EXPORT-PARITY: print/Excel of the filtered tab.
  const agingTable = (): ReportTableInput => ({
    headers: ['الاسم', 'الهاتف', 'إجمالي الرصيد', '0 - 30 يوم', '31 - 60 يوم', '61 - 90 يوم', '+90 يوم'],
    rows: filteredRows.map((row) => [row.name, row.phone || '', row.totalBalance, row.current, row.days31To60, row.days61To90, row.over90]),
    metaLines: [
      activeTab === 'receivables' ? 'مديونيات العملاء' : 'مستحقات الموردين',
      parsedRepId ? `المندوب: ${repsQuery.data?.find((rep) => rep.id === parsedRepId)?.name || parsedRepId}` : '',
      search.trim() ? `بحث: ${search.trim()}` : '',
      `عدد الصفوف: ${filteredRows.length}`,
    ],
    totalsRow: filteredRows.length
      ? [
          'الإجمالي',
          '',
          filteredRows.reduce((total, row) => total + row.totalBalance, 0),
          filteredRows.reduce((total, row) => total + row.current, 0),
          filteredRows.reduce((total, row) => total + row.days31To60, 0),
          filteredRows.reduce((total, row) => total + row.days61To90, 0),
          filteredRows.reduce((total, row) => total + row.over90, 0),
        ]
      : null,
  });
  const handlePrint = () => {
    try {
      printHtmlDocument('تقرير أعمار الديون', buildReportTablePrintHtml(agingTable()), { pageSize: 'A4', orientation: 'landscape' });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'فشلت الطباعة');
    }
  };
  const handleExport = () => {
    const table = agingTable();
    downloadExcelFile(`أعمار_الديون_${activeTab === 'receivables' ? 'عملاء' : 'موردين'}.xlsx`, table.headers, buildReportTableExcelRows(table));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} dir="rtl">
      {/* 1. Top Controls Bar */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '12px',
        background: '#ffffff',
        padding: '14px 18px',
        borderRadius: '14px',
        border: '1px solid #e2e8f0',
      }}>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            onClick={() => setActiveTab('receivables')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: 'none',
              cursor: 'pointer',
              fontWeight: 700,
              fontSize: '13px',
              background: activeTab === 'receivables' ? '#170e5e' : '#f1f5f9',
              color: activeTab === 'receivables' ? '#ffffff' : '#334155',
              transition: 'all 0.15s ease',
            }}
          >
            {t('reports.sections.debt_aging_report_section.s3', "مديونيات العملاء (Receivables)")}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('payables')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: 'none',
              cursor: 'pointer',
              fontWeight: 700,
              fontSize: '13px',
              background: activeTab === 'payables' ? '#170e5e' : '#f1f5f9',
              color: activeTab === 'payables' ? '#ffffff' : '#334155',
              transition: 'all 0.15s ease',
            }}
          >
            {t('reports.sections.debt_aging_report_section.s4', "مستحقات الموردين (Payables)")}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {activeTab === 'receivables' && (repsQuery.data?.length || 0) > 0 && (
            <div style={{ minWidth: '190px' }}>
              <CustomSelect
                value={selectedRepId}
                onChange={setSelectedRepId}
                options={[
                  { value: '', label: 'كل المناديب' },
                  ...(repsQuery.data || []).map((r) => ({ value: String(r.id), label: r.name })),
                ]}
                placeholder="فلترة حسب المندوب"
              />
            </div>
          )}
          <Button variant="secondary" onClick={handleExport} disabled={filteredRows.length === 0}>تصدير Excel</Button>
          <ReportPrintMenu onPrintA4={handlePrint} disabled={filteredRows.length === 0} />
          <input
            type="text"
            placeholder={t('reports.sections.debt_aging_report_section.s5', "بحث بالاسم أو الهاتف...")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              padding: '7px 12px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '13px',
              width: '220px',
            }}
          />
        </div>
      </div>

      {/* 2. Summary Metric Cards */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
        gap: '12px',
      }}>
        <div style={{ background: '#ffffff', padding: '16px', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
          <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 600 }}>{t('reports.sections.debt_aging_report_section.s6', "إجمالي المستحقات")}</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 900, color: '#0f172a', marginTop: '4px' }}>
            {formatCurrency(summary.total)}
          </div>
        </div>

        <div style={{ background: '#ffffff', padding: '16px', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
          <span style={{ fontSize: '12px', color: '#166534', fontWeight: 600 }}>{t('reports.sections.debt_aging_report_section.s7', "جارية (0 - 30 يوم)")}</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 900, color: '#166534', marginTop: '4px' }}>
            {formatCurrency(summary.current)}
          </div>
        </div>

        <div style={{ background: '#ffffff', padding: '16px', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
          <span style={{ fontSize: '12px', color: '#0369a1', fontWeight: 600 }}>{t('reports.sections.debt_aging_report_section.s8', "متأخرة (31 - 60 يوم)")}</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 900, color: '#0369a1', marginTop: '4px' }}>
            {formatCurrency(summary.days31To60)}
          </div>
        </div>

        <div style={{ background: '#ffffff', padding: '16px', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
          <span style={{ fontSize: '12px', color: '#b45309', fontWeight: 600 }}>{t('reports.sections.debt_aging_report_section.s9', "متأخرة (61 - 90 يوم)")}</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 900, color: '#b45309', marginTop: '4px' }}>
            {formatCurrency(summary.days61To90)}
          </div>
        </div>

        <div style={{ background: '#ffffff', padding: '16px', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
          <span style={{ fontSize: '12px', color: '#dc2626', fontWeight: 600 }}>{t('reports.sections.debt_aging_report_section.s10', "حرجة (+90 يوم)")}</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 900, color: '#dc2626', marginTop: '4px' }}>
            {formatCurrency(summary.over90)}
          </div>
        </div>
      </div>

      {/* 3. Detailed Data Table */}
      <div style={{
        background: '#ffffff',
        borderRadius: '14px',
        border: '1px solid #e2e8f0',
        overflow: 'hidden',
        boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
      }}>
        <div style={{ padding: '14px 18px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h4 style={{ margin: 0, fontSize: '14.5px', fontWeight: 800, color: '#0f172a' }}>
            {activeTab === 'receivables' ? t('reports.sections.debt_aging_report_section.s11', "تفاصيل أعمار ديون العملاء") : t('reports.sections.debt_aging_report_section.s12', "تفاصيل أعمار مستحقات الموردين")} ({filteredRows.length})
          </h4>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', textAlign: 'right' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                <th style={{ padding: '12px 16px' }}>{t('reports.sections.debt_aging_report_section.s13', "الاسم")}</th>
                <th style={{ padding: '12px 16px' }}>{t('reports.sections.debt_aging_report_section.s14', "الهاتف")}</th>
                <th style={{ padding: '12px 16px' }}>{t('reports.sections.debt_aging_report_section.s15', "إجمالي الرصيد")}</th>
                <th style={{ padding: '12px 16px', color: '#166534' }}>{t('reports.sections.debt_aging_report_section.s16', "0 - 30 يوم")}</th>
                <th style={{ padding: '12px 16px', color: '#0369a1' }}>{t('reports.sections.debt_aging_report_section.s17', "31 - 60 يوم")}</th>
                <th style={{ padding: '12px 16px', color: '#b45309' }}>{t('reports.sections.debt_aging_report_section.s18', "61 - 90 يوم")}</th>
                <th style={{ padding: '12px 16px', color: '#dc2626' }}>{t('reports.sections.debt_aging_report_section.s19', "+90 يوم")}</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ padding: '32px', textAlign: 'center', color: '#94a3b8' }}>
                    {t('reports.sections.debt_aging_report_section.s20', "لا توجد سجلات مطابقة.")}
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => (
                  <tr key={row.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '12px 16px', fontWeight: 700, color: '#0f172a' }}>
                      {row.name}
                    </td>
                    <td style={{ padding: '12px 16px', color: '#64748b' }}>
                      {row.phone || '—'}
                    </td>
                    <td style={{ padding: '12px 16px', fontWeight: 800, color: '#0f172a' }}>
                      {formatCurrency(row.totalBalance)}
                    </td>
                    <td style={{ padding: '12px 16px', color: row.current > 0 ? '#166534' : '#94a3b8', fontWeight: row.current > 0 ? 700 : 400 }}>
                      {row.current > 0 ? formatCurrency(row.current) : '—'}
                    </td>
                    <td style={{ padding: '12px 16px', color: row.days31To60 > 0 ? '#0369a1' : '#94a3b8', fontWeight: row.days31To60 > 0 ? 700 : 400 }}>
                      {row.days31To60 > 0 ? formatCurrency(row.days31To60) : '—'}
                    </td>
                    <td style={{ padding: '12px 16px', color: row.days61To90 > 0 ? '#b45309' : '#94a3b8', fontWeight: row.days61To90 > 0 ? 700 : 400 }}>
                      {row.days61To90 > 0 ? formatCurrency(row.days61To90) : '—'}
                    </td>
                    <td style={{ padding: '12px 16px', color: row.over90 > 0 ? '#dc2626' : '#94a3b8', fontWeight: row.over90 > 0 ? 800 : 400 }}>
                      {row.over90 > 0 ? formatCurrency(row.over90) : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
