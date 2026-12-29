import { useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '@/shared/components/page-header';
import { FormSection } from '@/shared/components/form-section';
import { QueryFeedback } from '@/shared/components/query-feedback';
import { DataTable } from '@/shared/components/data-table';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { Card } from '@/shared/ui/card';
import { DownloadIcon, PrinterIcon, ArrowRightIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrency, formatTenantDateKey } from '@/lib/format';
import { labelInternalCode } from '@/shared/lib/internal-code-labels';
import { translateUiText } from '@/lib/auto-translator';
import { useAccountLedger, useJournalEntryPreview } from '../hooks/useAccountLedger';
import type { AccountLedgerEntryRow, JournalEntryLine } from '../api/accounting.api';

function formatDateTimeInTz(value: string | null | undefined, tz: string, isEn: boolean): string {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  try {
    return new Intl.DateTimeFormat(isEn ? 'en-GB' : 'ar-EG', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    return formatTenantDateKey(value, tz);
  }
}

export function AccountLedgerPage() {
  const { accountId } = useParams<{ accountId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { i18n } = useTranslation();
  const isEn = i18n.language === 'en';

  const [dateFrom, setDateFrom] = useState(() => searchParams.get('dateFrom') || '');
  const [dateTo, setDateTo] = useState(() => searchParams.get('dateTo') || searchParams.get('asOfDate') || '');
  const [sourceType, setSourceType] = useState(() => searchParams.get('sourceType') || '');
  const [searchInput, setSearchInput] = useState(() => searchParams.get('search') || '');
  const [appliedSearch, setAppliedSearch] = useState(() => searchParams.get('search') || '');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [previewEntryId, setPreviewEntryId] = useState<string | null>(null);

  const ledgerQuery = useAccountLedger(accountId, {
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    sourceType: sourceType || undefined,
    search: appliedSearch || undefined,
    page,
    pageSize,
  });

  const previewQuery = useJournalEntryPreview(previewEntryId);
  const data = ledgerQuery.data;
  const account = data?.account;
  const summary = data?.summary;
  const entries = data?.entries || [];
  const pagination = data?.pagination;
  const timezone = data?.period?.timezone || 'Africa/Cairo';
  const previewEntry = previewQuery.data?.entry || null;

  const accountTitle = useMemo(() => {
    if (!account) return isEn ? 'Account Ledger' : 'كشف حركات الحساب';
    const name = isEn ? account.nameEn || translateUiText(account.nameAr) || account.nameAr : account.nameAr;
    return `${account.code} - ${name}`;
  }, [account, isEn]);

  const applyFilters = () => {
    setAppliedSearch(searchInput.trim());
    setPage(1);
    const next = new URLSearchParams();
    if (dateFrom) next.set('dateFrom', dateFrom);
    if (dateTo) next.set('dateTo', dateTo);
    if (sourceType) next.set('sourceType', sourceType);
    if (searchInput.trim()) next.set('search', searchInput.trim());
    setSearchParams(next, { replace: true });
  };

  const resetFilters = () => {
    setDateFrom('');
    setDateTo('');
    setSourceType('');
    setSearchInput('');
    setAppliedSearch('');
    setPage(1);
    setSearchParams({}, { replace: true });
  };

  const handleExportCsv = () => {
    if (!data || !account) return;
    const header = 'التاريخ,رقم القيد,المصدر,الوصف,المندوب,المعتمد,مدين,دائن,الرصيد الجاري';
    const lines = [header];
    for (const row of entries) {
      const esc = (v: string) => `"${String(v || '').replace(/"/g, '""')}"`;
      lines.push(
        [
          esc(formatTenantDateKey(row.entryDate, timezone)),
          esc(row.entryNo),
          esc(labelInternalCode(row.sourceType, isEn)),
          esc(row.lineDescription || row.description),
          esc(row.repName),
          esc(row.postedByName || row.createdByName),
          row.debit,
          row.credit,
          row.runningBalance,
        ].join(','),
      );
    }
    const csvContent = 'data:text/csv;charset=utf-8,\uFEFF' + encodeURIComponent(lines.join('\n'));
    const link = document.createElement('a');
    link.setAttribute('href', csvContent);
    link.setAttribute('download', `account-ledger-${account.code}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="page-stack page-shell" dir="rtl">
      <main className="document-prototype-column" style={{ maxWidth: '1280px', paddingBottom: '100px' }}>
        <PageHeader
          title={accountTitle}
          description={
            isEn
              ? 'Detailed posted general ledger movements with chronological running balance and direct links to source documents.'
              : 'كشف حركات الحساب التفصيلي من القيود المرحّلة مع الرصيد الجاري وروابط مباشرة للمستندات الأصلية وملفات العجز.'
          }
          badge={
            <span className="nav-pill">
              {account
                ? account.normalBalance === 'credit'
                  ? isEn
                    ? 'Credit Account'
                    : 'حساب طبيعته دائن'
                  : isEn
                    ? 'Debit Account'
                    : 'حساب طبيعته مدين'
                : isEn
                  ? 'General Ledger'
                  : 'دفتر الأستاذ العام'}
            </span>
          }
          actions={
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <Button type="button" variant="secondary" onClick={() => navigate('/accounting/trial-balance')}>
                <ArrowRightIcon size={14} style={{ marginInlineEnd: '4px' }} />
                {isEn ? 'Trial Balance' : 'ميزان المراجعة'}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => navigate(`/accounting/journal-entries?accountId=${encodeURIComponent(String(accountId || ''))}`)}
              >
                {isEn ? 'Filter in Journals' : 'عرض في القيود اليومية'}
              </Button>
              <Button type="button" variant="secondary" onClick={handleExportCsv} disabled={!data || entries.length === 0}>
                <DownloadIcon size={14} style={{ marginInlineEnd: '4px' }} />
                {isEn ? 'Export CSV' : 'تصدير CSV'}
              </Button>
              <Button type="button" variant="secondary" onClick={() => window.print()} disabled={!data}>
                <PrinterIcon size={14} style={{ marginInlineEnd: '4px' }} />
                {isEn ? 'Print' : 'طباعة'}
              </Button>
            </div>
          }
        />

        {/* KPI Summary Strip */}
        {summary && (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: '12px',
              marginBottom: '16px',
            }}
          >
            <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#64748b' }}>
                {isEn ? 'Opening Balance' : 'رصيد أول الفترة'}
              </div>
              <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#0f172a', marginTop: '4px', fontFamily: 'monospace' }}>
                {formatCurrency(summary.openingBalance)}
              </div>
            </Card>
            <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#64748b' }}>
                {isEn ? 'Total Debit' : 'إجمالي المدين'}
              </div>
              <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#1d4ed8', marginTop: '4px', fontFamily: 'monospace' }}>
                {formatCurrency(summary.periodDebit)}
              </div>
            </Card>
            <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#64748b' }}>
                {isEn ? 'Total Credit' : 'إجمالي الدائن'}
              </div>
              <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#15803d', marginTop: '4px', fontFamily: 'monospace' }}>
                {formatCurrency(summary.periodCredit)}
              </div>
            </Card>
            <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1.5px solid #170e5e', borderRadius: '12px' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#170e5e' }}>
                {isEn ? 'Closing Balance' : 'رصيد آخر الفترة'}
              </div>
              <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#170e5e', marginTop: '4px', fontFamily: 'monospace' }}>
                {formatCurrency(summary.closingBalance)}
              </div>
              <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '2px' }}>
                {summary.totalItems === 1
                  ? isEn
                    ? '1 movement in period'
                    : 'حركة واحدة في الفترة'
                  : isEn
                    ? `${summary.totalItems} movements`
                    : `${summary.totalItems} حركة في الفترة`}
              </div>
            </Card>
          </div>
        )}

        {/* Source Breakdown Strip when available */}
        {summary && summary.sourceBreakdown.length > 0 && (
          <Card
            style={{
              padding: '12px 16px',
              backgroundColor: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '12px',
              marginBottom: '16px',
            }}
          >
            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '8px' }}>
              {isEn ? 'Breakdown by Operation Source (click to filter):' : 'توزيع الرصيد حسب مصدر الحركة (اضغط للفلترة):'}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {summary.sourceBreakdown.map((item) => {
                const active = sourceType === item.sourceType;
                return (
                  <button
                    key={item.sourceType}
                    type="button"
                    onClick={() => {
                      const nextVal = active ? '' : item.sourceType;
                      setSourceType(nextVal);
                      setPage(1);
                    }}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '5px 10px',
                      borderRadius: '8px',
                      border: active ? '1.5px solid #170e5e' : '1px solid #cbd5e1',
                      backgroundColor: active ? '#170e5e' : '#f8fafc',
                      color: active ? '#ffffff' : '#0f172a',
                      fontSize: '0.76rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    <span>{labelInternalCode(item.sourceType, isEn)}</span>
                    <span style={{ opacity: 0.85, fontFamily: 'monospace' }}>
                      {formatCurrency(item.net)} ({item.count})
                    </span>
                  </button>
                );
              })}
            </div>
          </Card>
        )}

        {/* Filters */}
        <FormSection title={isEn ? 'Filter Movements' : 'تصفية حركات الحساب'}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
              gap: '12px',
              alignItems: 'end',
            }}
          >
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'Search (Entry #, Description, Amount)' : 'بحث (رقم قيد، وصف، أو مبلغ)'}
              </label>
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') applyFilters();
                }}
                placeholder={isEn ? 'e.g. 10465 or JE-00000301' : 'مثال: 10465 أو بيتر أو JE-00000301'}
                style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 10px', fontSize: '0.82rem', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'From Date' : 'من تاريخ'}
              </label>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPage(1);
                }}
                style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 10px', fontSize: '0.82rem', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'To Date' : 'حتى تاريخ'}
              </label>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPage(1);
                }}
                style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 10px', fontSize: '0.82rem', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button
                type="button"
                variant="primary"
                onClick={applyFilters}
                style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', height: '36px', fontWeight: 700 }}
              >
                {isEn ? 'Apply' : 'بحث'}
              </Button>
              <Button type="button" variant="secondary" onClick={resetFilters} style={{ height: '36px' }}>
                {isEn ? 'Reset' : 'إعادة ضبط'}
              </Button>
            </div>
          </div>
        </FormSection>

        {/* Ledger Table */}
        <FormSection title={isEn ? 'Posted Account Movements' : 'سجل حركات الحساب المرحّلة'}>
          <QueryFeedback
            isLoading={ledgerQuery.isLoading}
            isError={ledgerQuery.isError}
            error={ledgerQuery.error}
            isEmpty={!entries.length}
            loadingText={isEn ? 'Loading account movements...' : 'جاري تحميل حركات الحساب...'}
            errorTitle={isEn ? 'Failed to load account ledger' : 'تعذر تحميل كشف حركات الحساب'}
            emptyTitle={isEn ? 'No posted movements for this account in the selected period' : 'لا توجد حركات مرحّلة على هذا الحساب في الفترة المحددة'}
          >
            <DataTable<AccountLedgerEntryRow>
              data={entries}
              getRowKey={(row) => row.lineId}
              compact={true}
              density="compact"
              columns={[
                {
                  id: 'date',
                  header: isEn ? 'Date & Time' : 'التاريخ والوقت',
                  render: (row) => (
                    <span style={{ fontSize: '0.78rem', whiteSpace: 'nowrap', color: '#334155' }}>
                      {formatDateTimeInTz(row.postedAt || row.entryDate, timezone, isEn)}
                    </span>
                  ),
                },
                {
                  id: 'entryNo',
                  header: isEn ? 'Journal #' : 'رقم القيد',
                  render: (row) => (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                      <button
                        type="button"
                        onClick={() => setPreviewEntryId(row.journalEntryId)}
                        style={{
                          border: 'none',
                          background: 'rgba(23, 14, 94, 0.08)',
                          color: '#170e5e',
                          fontWeight: 800,
                          fontSize: '0.75rem',
                          padding: '2px 7px',
                          borderRadius: '5px',
                          cursor: 'pointer',
                          fontFamily: 'monospace',
                          whiteSpace: 'nowrap',
                          textAlign: 'center',
                        }}
                      >
                        {row.entryNo}
                      </button>
                      {row.isReversed && (
                        <span style={{ fontSize: '0.68rem', color: '#b45309', backgroundColor: '#fef3c7', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, textAlign: 'center' }}>
                          {isEn ? 'Reversed' : 'تم عكسه'}
                        </span>
                      )}
                      {row.isReversal && (
                        <span style={{ fontSize: '0.68rem', color: '#0369a1', backgroundColor: '#e0f2fe', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, textAlign: 'center' }}>
                          {isEn ? 'Correction / Reversal' : 'قيد عكس/تصحيح'}
                        </span>
                      )}
                    </div>
                  ),
                },
                {
                  id: 'source',
                  header: isEn ? 'Source' : 'المصدر',
                  render: (row) => (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                      <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#1e293b' }}>
                        {labelInternalCode(row.sourceType, isEn)}
                      </span>
                      {row.sourceLink.route ? (
                        <button
                          type="button"
                          onClick={() => navigate(row.sourceLink.route!)}
                          style={{
                            border: 'none',
                            background: 'none',
                            padding: 0,
                            color: '#170e5e',
                            textDecoration: 'underline',
                            fontSize: '0.72rem',
                            fontWeight: 700,
                            cursor: 'pointer',
                            textAlign: 'right',
                          }}
                        >
                          {isEn ? row.sourceLink.labelEn : row.sourceLink.labelAr}
                        </button>
                      ) : (
                        <span style={{ fontSize: '0.7rem', color: '#64748b' }}>
                          {isEn ? row.sourceLink.labelEn : row.sourceLink.labelAr}
                        </span>
                      )}
                    </div>
                  ),
                },
                {
                  id: 'description',
                  header: isEn ? 'Description & Actors' : 'البيان والمسؤولون',
                  render: (row) => (
                    <div style={{ minWidth: '180px' }}>
                      <div style={{ fontSize: '0.8rem', fontWeight: 600, color: '#0f172a' }}>
                        {row.lineDescription || row.description || '-'}
                      </div>
                      <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '2px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        {row.repName && <span>{isEn ? 'Rep:' : 'المندوب:'} <strong>{row.repName}</strong></span>}
                        {(row.postedByName || row.createdByName) && (
                          <span>{isEn ? 'By:' : 'بواسطة:'} <strong>{row.postedByName || row.createdByName}</strong></span>
                        )}
                      </div>
                    </div>
                  ),
                },
                {
                  id: 'debit',
                  header: isEn ? 'Debit' : 'مدين',
                  align: 'end',
                  render: (row) => (
                    <span style={{ fontFamily: 'monospace', fontWeight: row.debit > 0 ? 700 : 400, color: row.debit > 0 ? '#0f172a' : '#94a3b8' }}>
                      {formatCurrency(row.debit)}
                    </span>
                  ),
                },
                {
                  id: 'credit',
                  header: isEn ? 'Credit' : 'دائن',
                  align: 'end',
                  render: (row) => (
                    <span style={{ fontFamily: 'monospace', fontWeight: row.credit > 0 ? 700 : 400, color: row.credit > 0 ? '#0f172a' : '#94a3b8' }}>
                      {formatCurrency(row.credit)}
                    </span>
                  ),
                },
                {
                  id: 'runningBalance',
                  header: isEn ? 'Running Balance' : 'الرصيد الجاري',
                  align: 'end',
                  render: (row) => (
                    <span style={{ fontFamily: 'monospace', fontWeight: 800, color: '#170e5e' }}>
                      {formatCurrency(row.runningBalance)}
                    </span>
                  ),
                },
              ]}
              pagination={
                pagination
                  ? {
                      page,
                      pageSize,
                      totalItems: pagination.totalItems,
                      onPageChange: setPage,
                      onPageSizeChange: (next) => {
                        setPageSize(next);
                        setPage(1);
                      },
                      itemLabel: isEn ? 'movement' : 'حركة',
                    }
                  : undefined
              }
            />
          </QueryFeedback>
        </FormSection>
      </main>

      {/* Full Journal Entry Preview Modal */}
      <StandardDialog
        open={Boolean(previewEntryId)}
        onClose={() => setPreviewEntryId(null)}
        compact
        maxWidth="920px"
        minHeight="min(460px, 80vh)"
        title={previewEntry ? `${isEn ? 'Journal Entry' : 'تفاصيل القيد اليومي'} ${previewEntry.entryNo}` : isEn ? 'Journal Entry Details' : 'تفاصيل القيد اليومي'}
        subtitle={
          previewEntry
            ? `${labelInternalCode(previewEntry.sourceType, isEn)} • ${formatTenantDateKey(previewEntry.entryDate, timezone)}`
            : isEn
              ? 'Loading journal lines...'
              : 'جاري تحميل سطور القيد...'
        }
        footerActions={
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'space-between', width: '100%', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {previewEntry?.sourceLink?.route && (
                <Button
                  type="button"
                  variant="primary"
                  style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', fontWeight: 700 }}
                  onClick={() => {
                    const target = previewEntry.sourceLink!.route!;
                    setPreviewEntryId(null);
                    navigate(target);
                  }}
                >
                  {isEn ? `Open ${previewEntry.sourceLink.labelEn}` : `فتح ${previewEntry.sourceLink.labelAr}`}
                </Button>
              )}
              {previewEntry && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    const targetId = previewEntry.id;
                    setPreviewEntryId(null);
                    navigate(`/accounting/journal-entries?entryId=${encodeURIComponent(targetId)}`);
                  }}
                >
                  {isEn ? 'Open in Journals Page' : 'فتح في صفحة القيود'}
                </Button>
              )}
            </div>
            <Button type="button" variant="secondary" onClick={() => setPreviewEntryId(null)}>
              {isEn ? 'Close' : 'إغلاق'}
            </Button>
          </div>
        }
      >
        <QueryFeedback
          isLoading={previewQuery.isLoading}
          isError={previewQuery.isError}
          error={previewQuery.error}
          isEmpty={!previewEntry}
          loadingText={isEn ? 'Loading journal entry...' : 'جاري تحميل بيانات القيد...'}
          errorTitle={isEn ? 'Could not load journal entry' : 'تعذر تحميل تفاصيل القيد'}
          emptyTitle={isEn ? 'Entry not found' : 'القيد غير موجود'}
        >
          {previewEntry && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: '10px',
                  padding: '10px 12px',
                  backgroundColor: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '8px',
                  fontSize: '0.8rem',
                }}
              >
                <div>
                  <span style={{ color: '#64748b' }}>{isEn ? 'Description: ' : 'الوصف: '}</span>
                  <strong>{previewEntry.description || '-'}</strong>
                </div>
                <div>
                  <span style={{ color: '#64748b' }}>{isEn ? 'Created By: ' : 'المنفّذ / المعتمد: '}</span>
                  <strong>{previewEntry.postedByName || previewEntry.createdByName || '-'}</strong>
                </div>
                <div>
                  <span style={{ color: '#64748b' }}>{isEn ? 'Balanced Totals: ' : 'إجمالي القيد: '}</span>
                  <strong style={{ fontFamily: 'monospace' }}>
                    {formatCurrency(Number(previewEntry.totals?.debit || 0))}
                  </strong>
                </div>
              </div>

              {(previewEntry.reversedByEntryId || previewEntry.reversalOfEntryId) && (
                <div
                  style={{
                    padding: '8px 12px',
                    borderRadius: '8px',
                    backgroundColor: previewEntry.reversedByEntryId ? '#fef3c7' : '#e0f2fe',
                    border: `1px solid ${previewEntry.reversedByEntryId ? '#fde68a' : '#bae6fd'}`,
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    color: previewEntry.reversedByEntryId ? '#92400e' : '#075985',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                  }}
                >
                  <span>
                    {previewEntry.reversedByEntryId
                      ? isEn
                        ? `This entry was reversed by journal #${previewEntry.reversedByEntryId}`
                        : `تم عكس هذا القيد بقيد لاحق رقم داخلي #${previewEntry.reversedByEntryId}`
                      : isEn
                        ? `This entry is a reversal/correction of journal #${previewEntry.reversalOfEntryId}`
                        : `هذا القيد هو قيد عكس / تصحيح للقيد رقم داخلي #${previewEntry.reversalOfEntryId}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPreviewEntryId(previewEntry.reversedByEntryId || previewEntry.reversalOfEntryId || null)}
                    style={{
                      border: '1px solid currentColor',
                      background: '#ffffff',
                      color: 'inherit',
                      borderRadius: '6px',
                      padding: '3px 8px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {isEn ? 'View Linked Entry' : 'عرض القيد المرتبط'}
                  </button>
                </div>
              )}

              <div className="thin-scrollbar" style={{ maxHeight: '260px', overflowY: 'auto' }}>
                <DataTable<JournalEntryLine>
                  data={previewEntry.lines || []}
                  getRowKey={(l) => l.id}
                  compact={true}
                  density="compact"
                  columns={[
                    {
                      id: 'account',
                      header: isEn ? 'Account' : 'الحساب',
                      render: (l) => (
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewEntryId(null);
                            navigate(`/accounting/ledger/${encodeURIComponent(l.accountId)}`);
                          }}
                          style={{
                            border: 'none',
                            background: 'none',
                            padding: 0,
                            color: '#170e5e',
                            fontWeight: 700,
                            fontSize: '0.78rem',
                            cursor: 'pointer',
                            textDecoration: 'underline',
                            textAlign: 'right',
                          }}
                        >
                          {[l.accountCode, isEn && l.accountNameEn ? l.accountNameEn : l.accountNameAr].filter(Boolean).join(' - ')}
                        </button>
                      ),
                    },
                    {
                      id: 'description',
                      header: isEn ? 'Line Description' : 'البيان',
                      render: (l) => <span style={{ fontSize: '0.78rem' }}>{l.description || '-'}</span>,
                    },
                    {
                      id: 'debit',
                      header: isEn ? 'Debit' : 'مدين',
                      align: 'end',
                      render: (l) => <span style={{ fontFamily: 'monospace', fontWeight: l.debit > 0 ? 700 : 400 }}>{formatCurrency(Number(l.debit || 0))}</span>,
                    },
                    {
                      id: 'credit',
                      header: isEn ? 'Credit' : 'دائن',
                      align: 'end',
                      render: (l) => <span style={{ fontFamily: 'monospace', fontWeight: l.credit > 0 ? 700 : 400 }}>{formatCurrency(Number(l.credit || 0))}</span>,
                    },
                  ]}
                />
              </div>
            </div>
          )}
        </QueryFeedback>
      </StandardDialog>
    </div>
  );
}
