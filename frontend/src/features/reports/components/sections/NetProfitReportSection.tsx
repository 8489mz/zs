import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { reportsApi } from '@/features/reports/api/reports.api';
import { deliveryRepsApi } from '@/shared/api/delivery-reps.api';
import { CustomSelect } from '@/shared/ui/custom-select';
import { Button } from '@/shared/ui/button';
import { ReportPrintMenu } from '@/shared/components/ReportPrintMenu';
import { buildReportTableExcelRows, buildReportTablePrintHtml, type ReportTableInput } from '@/shared/lib/report-table-export';
import { downloadExcelFile, printHtmlDocument } from '@/lib/browser';
import { toast } from '@/shared/components/system-alert';

/**
 * INV-VAN-PROFIT-REP-REPORTING: standalone net-profit view.
 *
 * The lines come from GET /api/reports/net-profit (one
 * buildCommercialSummary call server-side — this component only
 * renders). The discount line is INFORMATIONAL: revenue is already
 * net of discounts, so it is shown to prove the deduction, not
 * subtracted again. The arithmetic chain is
 * revenue − sales tax − pass-through (freelance delivery + tips) −
 * returns (net of tax) − COGS − expenses − ledger-only expenses (net of
 * other income) = net operating profit.
 * INV-REPORTS-OPERATING-MATERIALS-6900: the expenses line is broken
 * out below it — recorded expenses + مواد تشغيل مصروفة (6900) =
 * expensesTotal — with a cross-link to the treasury tab, which renders
 * the same split. A missing range (the summary has not delivered one
 * yet) is a loading state, never the load-failed error.
 */
export function NetProfitReportSection({ from, to }: { from?: string; to?: string }) {
  const { t } = useTranslation();
  const [selectedRepId, setSelectedRepId] = useState<string>('');
  const parsedRepId = selectedRepId ? Number(selectedRepId) : undefined;

  const repsQuery = useQuery({
    queryKey: ['reports', 'delivery-reps-options'],
    queryFn: () => deliveryRepsApi.list(),
    staleTime: 60_000,
    retry: false,
  });

  const query = useQuery({
    queryKey: ['reports-net-profit', from, to, parsedRepId ?? 'all'],
    queryFn: () => reportsApi.netProfit(from || '', to || '', parsedRepId ? { deliveryRepId: parsedRepId } : undefined),
    enabled: Boolean(from && to),
  });

  const repSupplierQuery = useQuery({
    queryKey: ['reports-rep-supplier-summary', from, to, parsedRepId ?? 'all'],
    queryFn: () => reportsApi.repSupplierSummary(from || '', to || '', parsedRepId ? { deliveryRepId: parsedRepId } : undefined),
    enabled: Boolean(from && to),
    retry: false,
  });

  const fmt = (v: number | undefined | null) =>
    Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  /* INV-REPORTS-OPERATING-MATERIALS-6900: no range yet means the
  summary has not delivered one — still loading, never a load error.
  (Before this package the section showed "تعذر تحميل تقرير صافي
  الربح" whenever from/to were missing, e.g. on a direct landing on
  the net-profit tab where the summary query did not run.) */
  if (!from || !to) {
    return <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>{t('reports.net_profit_report.s0', 'جاري تحميل تقرير صافي الربح...')}</div>;
  }
  if (query.isLoading) {
    return <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>{t('reports.net_profit_report.s0', 'جاري تحميل تقرير صافي الربح...')}</div>;
  }
  if (query.isError || !query.data) {
    const detail = query.error instanceof Error && query.error.message ? ` (${query.error.message})` : '';
    return <div style={{ padding: '24px', textAlign: 'center', color: '#dc2626' }}>{t('reports.net_profit_report.s1', 'تعذر تحميل تقرير صافي الربح')}{detail}</div>;
  }

  const reps = repsQuery.data || [];
  const lines = query.data.lines;
  /* INV-REPORTS-OPERATING-MATERIALS-6900: the two `sub` rows break the
  expenses total out — recorded expenses + مواد تشغيل مصروفة (6900) =
  expensesTotal. They are detail rows (muted, indented), not extra
  deductions: the parent المصروفات row already carries the full
  amount, so a reader must never add the sub-rows to it again. */
  const operatingMaterialsTotal = lines.operatingMaterialsTotal ?? 0;
  const recordedExpensesTotal = lines.recordedExpensesTotal ?? lines.expensesTotal - operatingMaterialsTotal;
  const passThroughLiabilities = lines.passThroughLiabilities ?? 0;
  const ledgerOperatingNet = lines.ledgerOperatingNet ?? 0;
  const rows: Array<{ label: string; value: number; sign: 1 | -1; bold?: boolean; note?: string; sub?: boolean }> = [
    { label: t('reports.net_profit_report.s2', 'الإيرادات (صافي بعد الخصومات)'), value: lines.revenue, sign: 1 },
    { label: t('reports.net_profit_report.s3', 'ضريبة المبيعات'), value: lines.salesTaxTotal, sign: -1 },
    { label: t('reports.net_profit_report.s15', 'التوصيل الحر والإكراميات (أمانات للغير)'), value: passThroughLiabilities, sign: -1 },
    { label: t('reports.net_profit_report.s4', 'المرتجعات (صافي بعد الضريبة)'), value: lines.returnsNetOfTax, sign: -1 },
    { label: t('reports.net_profit_report.s5', 'منها: خصومات ممنوحة (معلومة فقط — مخصومة داخل الإيرادات)'), value: lines.discountsTotal, sign: 1, note: 'info' },
    { label: t('reports.net_profit_report.s6', 'صافي المبيعات'), value: lines.netSales, sign: 1, bold: true },
    { label: t('reports.net_profit_report.s7', 'تكلفة البضاعة المباعة'), value: lines.cogs, sign: -1 },
    { label: t('reports.net_profit_report.s8', 'مجمل الربح'), value: lines.grossProfit, sign: 1, bold: true },
    { label: t('reports.net_profit_report.s9', 'المصروفات'), value: lines.expensesTotal, sign: -1 },
    { label: t('reports.net_profit_report.s13', 'منها: المصروفات المسجلة'), value: recordedExpensesTotal, sign: -1, note: 'info', sub: true },
    { label: lines.operatingMaterialsLabel ?? 'مواد تشغيل مصروفة (6900)', value: operatingMaterialsTotal, sign: -1, note: 'info', sub: true },
    { label: t('reports.net_profit_report.s16', 'مصروفات وإيرادات أخرى مرحّلة في الأستاذ (صافي)'), value: Math.abs(ledgerOperatingNet), sign: ledgerOperatingNet < 0 ? 1 : -1 },
    { label: t('reports.net_profit_report.s10', 'صافي الربح التشغيلي'), value: lines.netOperatingProfit, sign: 1, bold: true },
  ];

  // INV-REPORT-PRINT-EXPORT-PARITY: same lines, same signs as screen.
  const profitTable = (): ReportTableInput => ({
    headers: ['البند', 'المبلغ'],
    rows: rows.map((row) => [row.label, row.sign < 0 && row.value !== 0 ? -row.value : row.value]),
    metaLines: [
      `الفترة: ${from} إلى ${to}`,
      parsedRepId ? `المندوب: ${reps.find((rep) => rep.id === parsedRepId)?.name || parsedRepId}` : 'كل المناديب (ربح المنشأة بالكامل)',
    ],
  });
  const handlePrint = () => {
    try {
      printHtmlDocument('تقرير صافي الربح', buildReportTablePrintHtml(profitTable()), { pageSize: 'A4' });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'فشلت الطباعة');
    }
  };
  const handleExport = () => {
    const table = profitTable();
    downloadExcelFile(`صافي_الربح_${from}_${to}.xlsx`, table.headers, buildReportTableExcelRows(table));
  };

  const salesByRep = repSupplierQuery.data?.salesByRep || [];
  const purchasesBySupplier = repSupplierQuery.data?.purchasesBySupplier || [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '12px', padding: '16px 20px', boxShadow: '0 2px 6px rgba(15, 23, 42, 0.03)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '8px' }}>
          <div>
            <h3 style={{ margin: '0 0 4px', color: '#0f172a', fontSize: '15px', fontWeight: 800 }}>{t('reports.net_profit_report.s11', 'صافي الربح')}</h3>
            <p style={{ margin: 0, color: '#64748b', fontSize: '12px' }}>
              {t('reports.net_profit_report.s12', 'الإيرادات − ضريبة المبيعات − التوصيل الحر والإكراميات − المرتجعات (صافي) − تكلفة البضاعة − المصروفات − صافي المرحّل بالأستاذ = صافي الربح التشغيلي.')}
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <Button variant="secondary" onClick={handleExport}>تصدير Excel</Button>
            <ReportPrintMenu onPrintA4={handlePrint} />
          </div>
          {reps.length > 0 && (
            <div style={{ minWidth: '220px' }}>
              <CustomSelect
                value={selectedRepId}
                onChange={setSelectedRepId}
                options={[
                  { value: '', label: 'كل المناديب (ربح المنشأة بالكامل)' },
                  ...reps.map((r) => ({ value: String(r.id), label: r.name })),
                ]}
                placeholder="فلترة حسب المندوب"
              />
            </div>
          )}
        </div>
        <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column' }}>
          {rows.map((row) => (
            <div
              key={row.label}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '9px 4px',
                paddingInlineStart: row.sub ? '20px' : '4px',
                borderBottom: '1px solid #f1f5f9',
                fontWeight: row.bold ? 800 : 600,
                color: row.note === 'info' ? '#64748b' : '#0f172a',
                fontSize: row.bold ? '14px' : row.sub ? '12.5px' : '13px',
                background: row.bold ? '#f8fafc' : 'transparent',
              }}
            >
              <span>{row.label}</span>
              <span dir="ltr" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {row.sign < 0 && row.value !== 0 ? '− ' : ''}{fmt(row.value)}
              </span>
            </div>
          ))}
        </div>
        <div style={{ marginTop: '10px', fontSize: '12px' }}>
          <Link to="/reports/treasury" style={{ color: '#170e5e', fontWeight: 700 }}>
            {t('reports.net_profit_report.s14', 'عرض تفصيل المصروفات (مسجلة + مواد تشغيل 6900) في الخزنة والربحية')}
          </Link>
        </div>
      </div>

      {repSupplierQuery.data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))', gap: '14px' }}>
          <div style={{ background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '12px', padding: '14px 18px' }}>
            <h4 style={{ margin: '0 0 10px', color: '#0f172a', fontSize: '13.5px', fontWeight: 800 }}>
              مبيعات كل مندوب ({salesByRep.length})
            </h4>
            {salesByRep.length === 0 ? (
              <div style={{ padding: '12px 0', color: '#94a3b8', fontSize: '12px' }}>لا توجد مبيعات في هذه الفترة.</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px', textAlign: 'right' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                    <th style={{ padding: '7px 10px' }}>المندوب</th>
                    <th style={{ padding: '7px 10px' }}>الفواتير</th>
                    <th style={{ padding: '7px 10px' }}>الإجمالي</th>
                  </tr>
                </thead>
                <tbody>
                  {salesByRep.map((r, idx) => (
                    <tr key={`${r.repId ?? 'none'}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '7px 10px', fontWeight: 700, color: '#0f172a' }}>{r.repName || 'بدون مندوب (كاشير مباشر)'}</td>
                      <td style={{ padding: '7px 10px', color: '#475569' }}>{r.salesCount}</td>
                      <td dir="ltr" style={{ padding: '7px 10px', fontWeight: 800, color: '#170e5e', textAlign: 'left' }}>{fmt(r.totalAmount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div style={{ background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '12px', padding: '14px 18px' }}>
            <h4 style={{ margin: '0 0 10px', color: '#0f172a', fontSize: '13.5px', fontWeight: 800 }}>
              مشتريات كل مورد ({purchasesBySupplier.length})
            </h4>
            {purchasesBySupplier.length === 0 ? (
              <div style={{ padding: '12px 0', color: '#94a3b8', fontSize: '12px' }}>لا توجد مشتريات في هذه الفترة.</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px', textAlign: 'right' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                    <th style={{ padding: '7px 10px' }}>المورد</th>
                    <th style={{ padding: '7px 10px' }}>الفواتير</th>
                    <th style={{ padding: '7px 10px' }}>الإجمالي</th>
                  </tr>
                </thead>
                <tbody>
                  {purchasesBySupplier.map((p, idx) => (
                    <tr key={`${p.supplierId ?? 'none'}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '7px 10px', fontWeight: 700, color: '#0f172a' }}>{p.supplierName || 'مورد غير محدد'}</td>
                      <td style={{ padding: '7px 10px', color: '#475569' }}>{p.purchasesCount}</td>
                      <td dir="ltr" style={{ padding: '7px 10px', fontWeight: 800, color: '#0f172a', textAlign: 'left' }}>{fmt(p.totalAmount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
