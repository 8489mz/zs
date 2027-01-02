import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { DataTable } from '@/shared/components/data-table';
import { PageHeader } from '@/shared/components/page-header';
import { QueryFeedback } from '@/shared/components/query-feedback';
import { Button } from '@/shared/ui/button';
import { FormSection } from '@/shared/components/form-section';
import { formatCurrency, formatTenantDateKey } from '@/lib/format';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { accountingApi, type JournalEntryDetail, type JournalEntryLine, type JournalEntryListItem } from '@/features/accounting/api/accounting.api';
import { ManualJournalEntryDialog } from '../components/ManualJournalEntryDialog';
import { PlusIcon } from '@/shared/components/icons/AppIcons';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { translateUiText } from '@/lib/auto-translator';
import { labelInternalCode } from '@/shared/lib/internal-code-labels';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';
import { ReportPrintMenu } from '@/shared/components/ReportPrintMenu';
import { buildReportTableExcelRows, buildReportTablePrintHtml, type ReportTableInput } from '@/shared/lib/report-table-export';
import { downloadExcelFile, printHtmlDocument } from '@/lib/browser';
import { toast } from '@/shared/components/system-alert';

function mapStatusLabel(status: string, isEn?: boolean) {
  if (isEn) {
    if (status === 'posted') return 'Posted';
    if (status === 'draft') return 'Draft';
    if (status === 'cancelled') return 'Cancelled';
    return status || '';
  }
  if (status === 'posted') return 'مرحّل';
  if (status === 'draft') return 'مسودة';
  if (status === 'cancelled') return 'ملغي';
  return status || '';
}

function mapSourceLabel(sourceType: string, isEn?: boolean) {
  if (isEn) {
    if (sourceType === 'sale') return 'Sale';
    if (sourceType === 'sale_edit') return 'Sale Edit';
    if (sourceType === 'sale_edit_reversal') return 'Sale Edit Reversal';
    if (sourceType === 'sale_cancel' || sourceType === 'sale_reversal') return 'Sale Reversal / Cancellation';
    if (sourceType === 'sales_return') return 'Sales Return';
    if (sourceType === 'return') return 'Return';
    if (sourceType === 'purchase') return 'Purchase';
    if (sourceType === 'purchase_cancel' || sourceType === 'purchase_reversal') return 'Purchase Reversal / Cancellation';
    if (sourceType === 'supplier_payment' || sourceType === 'supplier_payment_schedule_settlement') return 'Supplier Payment';
    if (sourceType === 'supplier_payment_reversal') return 'Supplier Payment Reversal';
    if (sourceType === 'customer_payment') return 'Customer Payment';
    if (sourceType === 'customer_payment_reversal') return 'Customer Payment Reversal';
    if (sourceType === 'expense') return 'Expense';
    if (sourceType === 'treasury_expense') return 'Treasury Expense';
    if (sourceType === 'expense_reversal') return 'Expense Reversal';
    if (sourceType === 'opening_balance') return 'Opening Balance';
    if (sourceType === 'manual') return 'Manual';
    return labelInternalCode(sourceType, true);
  }
  if (sourceType === 'sale') return 'بيع';
  if (sourceType === 'sale_edit') return 'تعديل بيع';
  if (sourceType === 'sale_edit_reversal') return 'عكس تعديل بيع';
  if (sourceType === 'sale_cancel' || sourceType === 'sale_reversal') return 'عكس بيع / إلغاء بيع';
  if (sourceType === 'sales_return') return 'مرتجع بيع';
  if (sourceType === 'return') return 'مرتجع';
  if (sourceType === 'purchase') return 'شراء';
  if (sourceType === 'purchase_cancel' || sourceType === 'purchase_reversal') return 'عكس شراء / إلغاء شراء';
  if (sourceType === 'supplier_payment') return 'سداد مورد';
  if (sourceType === 'supplier_payment_reversal') return 'عكس سداد مورد';
  if (sourceType === 'supplier_payment_schedule_settlement') return 'سداد مورد';
  if (sourceType === 'customer_payment') return 'تحصيل عميل';
  if (sourceType === 'customer_payment_reversal') return 'عكس تحصيل عميل';
  if (sourceType === 'expense') return 'مصروف';
  if (sourceType === 'treasury_expense') return 'مصروف خزنة';
  if (sourceType === 'expense_reversal') return 'عكس مصروف';
  if (sourceType === 'opening_balance') return 'رصيد افتتاحي';
  if (sourceType === 'manual') return 'يدوي';
  return labelInternalCode(sourceType);
}

export function AccountingJournalEntriesPage() {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [qInput, setQInput] = useState(() => searchParams.get('q') || '');
  const [appliedQ, setAppliedQ] = useState(() => searchParams.get('q') || '');
  const [accountId, setAccountId] = useState(() => searchParams.get('accountId') || '');
  const [sourceType, setSourceType] = useState(() => searchParams.get('sourceType') || '');
  const [status, setStatus] = useState(() => searchParams.get('status') || '');
  const [dateFrom, setDateFrom] = useState(() => searchParams.get('dateFrom') || '');
  const [dateTo, setDateTo] = useState(() => searchParams.get('dateTo') || '');
  const [amountMin, setAmountMin] = useState(() => searchParams.get('amountMin') || '');
  const [amountMax, setAmountMax] = useState(() => searchParams.get('amountMax') || '');
  const [tripId, setTripId] = useState(() => searchParams.get('tripId') || '');
  const [reversalState, setReversalState] = useState(() => searchParams.get('reversalState') || 'all');
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(
    () => Boolean(searchParams.get('amountMin') || searchParams.get('amountMax') || searchParams.get('tripId') || (searchParams.get('reversalState') && searchParams.get('reversalState') !== 'all')),
  );
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(() => searchParams.get('entryId') || null);
  const [shouldAutoScrollToDetails, setShouldAutoScrollToDetails] = useState(() => Boolean(searchParams.get('entryId')));
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const detailsRef = useRef<HTMLDivElement | null>(null);

  const { data: settings } = useSettingsQuery();
  const tenantTimezone = settings?.timezone || 'Africa/Cairo';

  const accountsQuery = useQuery({
    queryKey: ['accounting', 'accounts'],
    queryFn: () => accountingApi.accounts(),
    staleTime: 60_000,
  });
  const accountOptions = accountsQuery.data?.accounts || [];

  const query = useQuery({
    queryKey: [
      'accounting',
      'journal-entries',
      page,
      pageSize,
      appliedQ,
      accountId,
      sourceType,
      status,
      dateFrom,
      dateTo,
      amountMin,
      amountMax,
      tripId,
      reversalState,
    ],
    queryFn: () =>
      accountingApi.journalEntries({
        page,
        pageSize,
        q: appliedQ || undefined,
        accountId: accountId ? Number(accountId) : undefined,
        sourceType: sourceType || undefined,
        status: status || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        amountMin: amountMin !== '' ? Number(amountMin) : undefined,
        amountMax: amountMax !== '' ? Number(amountMax) : undefined,
        tripId: tripId ? Number(tripId) : undefined,
        reversalState: reversalState && reversalState !== 'all' ? reversalState : undefined,
      }),
  });

  const applySearchFilters = () => {
    setAppliedQ(qInput.trim());
    setPage(1);
    const next = new URLSearchParams();
    if (qInput.trim()) next.set('q', qInput.trim());
    if (accountId) next.set('accountId', accountId);
    if (sourceType) next.set('sourceType', sourceType);
    if (status) next.set('status', status);
    if (dateFrom) next.set('dateFrom', dateFrom);
    if (dateTo) next.set('dateTo', dateTo);
    if (amountMin) next.set('amountMin', amountMin);
    if (amountMax) next.set('amountMax', amountMax);
    if (tripId) next.set('tripId', tripId);
    if (reversalState && reversalState !== 'all') next.set('reversalState', reversalState);
    setSearchParams(next, { replace: true });
  };

  const resetSearchFilters = () => {
    setQInput('');
    setAppliedQ('');
    setAccountId('');
    setSourceType('');
    setStatus('');
    setDateFrom('');
    setDateTo('');
    setAmountMin('');
    setAmountMax('');
    setTripId('');
    setReversalState('all');
    setPage(1);
    setSearchParams({}, { replace: true });
  };

  const detailQuery = useQuery({
    queryKey: ['accounting', 'journal-entry', selectedEntryId],
    queryFn: () => accountingApi.journalEntry(String(selectedEntryId)),
    enabled: Boolean(selectedEntryId),
  });

  const rows = query.data?.entries || [];
  const [isExportingAll, setIsExportingAll] = useState(false);

  // INV-REPORT-PRINT-EXPORT-PARITY: print/Excel fetch EVERY filtered
  // entry (200/page server cap, looped), never only the visible page;
  // a 5000-row safety cap is stated on the sheet when hit.
  const fetchAllFilteredEntries = async (): Promise<{ entries: JournalEntryListItem[]; total: number }> => {
    const entries: JournalEntryListItem[] = [];
    let total = 0;
    for (let nextPage = 1; entries.length < 5000; nextPage += 1) {
      const data = await accountingApi.journalEntries({
        page: nextPage,
        pageSize: 200,
        q: appliedQ || undefined,
        accountId: accountId ? Number(accountId) : undefined,
        sourceType: sourceType || undefined,
        status: status || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        amountMin: amountMin !== '' ? Number(amountMin) : undefined,
        amountMax: amountMax !== '' ? Number(amountMax) : undefined,
        tripId: tripId ? Number(tripId) : undefined,
        reversalState: reversalState && reversalState !== 'all' ? reversalState : undefined,
      });
      total = Number((data.pagination as { totalItems?: number })?.totalItems || data.entries.length);
      entries.push(...data.entries);
      if (data.entries.length < 200 || entries.length >= total) break;
    }
    return { entries: entries.slice(0, 5000), total };
  };

  const journalTable = (entries: JournalEntryListItem[], total: number): ReportTableInput => ({
    headers: ['رقم القيد', 'التاريخ', 'المصدر', 'المبلغ', 'الوصف', 'الحالة'],
    rows: entries.map((row) => [
      row.entryNo,
      formatTenantDateKey(row.entryDate, tenantTimezone),
      mapSourceLabel(row.sourceType || '', isEn),
      Number(row.totalDebit || 0),
      row.description || '',
      mapStatusLabel(row.status || '', isEn),
    ]),
    metaLines: [
      dateFrom || dateTo ? `الفترة: ${dateFrom || '—'} إلى ${dateTo || '—'}` : '',
      appliedQ ? `بحث: ${appliedQ}` : '',
      status ? `الحالة: ${mapStatusLabel(status, isEn)}` : '',
      `عدد القيود: ${entries.length}${total > entries.length ? ` من إجمالي ${total} (حد التصدير 5000)` : ''}`,
    ],
    totalsRow: entries.length
      ? ['الإجمالي', '', '', Math.round(entries.reduce((sum, row) => sum + Number(row.totalDebit || 0), 0) * 100) / 100, '', '']
      : null,
  });

  const handlePrintAll = async () => {
    setIsExportingAll(true);
    try {
      const { entries, total } = await fetchAllFilteredEntries();
      printHtmlDocument('القيود اليومية', buildReportTablePrintHtml(journalTable(entries, total)), { pageSize: 'A4', orientation: 'landscape' });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'فشلت الطباعة');
    } finally {
      setIsExportingAll(false);
    }
  };

  const handleExportAll = async () => {
    setIsExportingAll(true);
    try {
      const { entries, total } = await fetchAllFilteredEntries();
      const table = journalTable(entries, total);
      downloadExcelFile('القيود_اليومية.xlsx', table.headers, buildReportTableExcelRows(table));
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'فشل التصدير');
    } finally {
      setIsExportingAll(false);
    }
  };
  const pagination = query.data?.pagination || {};
  const totalItems = Number((pagination as { totalItems?: number }).totalItems || rows.length);
  const detailEntry: JournalEntryDetail | null = detailQuery.data?.entry || null;

  useEffect(() => {
    if (!shouldAutoScrollToDetails || !selectedEntryId || detailQuery.isLoading) return;
    detailsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setShouldAutoScrollToDetails(false);
  }, [detailQuery.isLoading, selectedEntryId, shouldAutoScrollToDetails]);

  function handleSelectEntry(entryId: string) {
    setSelectedEntryId(entryId);
    setShouldAutoScrollToDetails(true);
  }

  const [isReverseOpen, setIsReverseOpen] = useState(false);
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);
  const [reverseFeedback, setReverseFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const idempotency = useStableIdempotencyKey();

  async function handleReverseSubmit() {
    if (!selectedEntryId || !reverseReason.trim()) return;
    setReversing(true);
    setReverseFeedback(null);
    try {
      const reason = reverseReason.trim();
      const res = await idempotency.run(
        (key) => accountingApi.reverseJournalEntry(String(selectedEntryId), reason, key),
        {
          scope: `accounting:reverse-je:${selectedEntryId}`,
          fingerprint: JSON.stringify({ selectedEntryId, reason }),
        },
      );
      setReverseFeedback({ text: res.message || 'تم عكس القيد بنجاح' });
      query.refetch();
      detailQuery.refetch();
      setTimeout(() => {
        setIsReverseOpen(false);
        setReverseReason('');
        setReverseFeedback(null);
      }, 1500);
    } catch (err: any) {
      setReverseFeedback({ text: err?.message || 'تعذر عكس القيد اليومي', error: true });
    } finally {
      setReversing(false);
    }
  }

  return (
    <div className="page-stack page-shell" dir="rtl">
      <main className="document-prototype-column" style={{ paddingBottom: '100px' }}>
      <PageHeader
        title={t('accounting.accounting_journal_entries_page.s0', "القيود اليومية")}
        description={t('accounting.accounting_journal_entries_page.s1', "استعراض وتتبع قيود اليومية العامة الناتجة عن حركات النظام المالية.")}
        badge={<span className="nav-pill">{t('accounting.accounting_journal_entries_page.s2', "دفتر اليومية العامة")}</span>}
        actions={(
          <>
          <Button type="button" variant="secondary" onClick={() => void handleExportAll()} disabled={isExportingAll || query.isLoading}>
            {isExportingAll ? 'جارٍ التجهيز...' : 'تصدير Excel'}
          </Button>
          <ReportPrintMenu onPrintA4={() => void handlePrintAll()} disabled={isExportingAll || query.isLoading} />
          <Button
            type="button"
            variant="primary"
            onClick={() => setIsCreateOpen(true)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              backgroundColor: '#170e5e',
              borderColor: '#170e5e',
              fontWeight: 700,
            }}
          >
            <PlusIcon size={16} />
            {t('accounting.accounting_journal_entries_page.s3', "إنشاء قيد يدوي")}
          </Button>
          </>
        )}
      />
      <FormSection title={isEn ? 'Search & Filter Journal Entries' : 'بحث وفلترة القيود اليومية'}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
            gap: '10px',
            alignItems: 'end',
          }}
        >
          <div style={{ gridColumn: 'span 2' }}>
            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              {isEn ? 'Smart Search (Entry #, Account, Description, Exact Amount)' : 'بحث ذكي (رقم القيد، الوصف، كود الحساب، أو المبلغ مثل 10465)'}
            </label>
            <input
              type="text"
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applySearchFilters();
              }}
              placeholder={isEn ? 'e.g. 10465, 7200, JE-00000301, Peter...' : 'مثال: 10465 أو 7200 أو JE-00000301 أو بيتر...'}
              style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 10px', fontSize: '0.82rem', boxSizing: 'border-box' }}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              {isEn ? 'Account' : 'الحساب'}
            </label>
            <select
              value={accountId}
              onChange={(e) => {
                setAccountId(e.target.value);
                setPage(1);
              }}
              style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', backgroundColor: '#ffffff' }}
            >
              <option value="">{isEn ? 'All Accounts' : 'كافة الحسابات'}</option>
              {accountOptions.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.code} - {isEn && acc.nameEn ? acc.nameEn : acc.nameAr}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              {isEn ? 'Source' : 'مصدر القيد'}
            </label>
            <select
              value={sourceType}
              onChange={(e) => {
                setSourceType(e.target.value);
                setPage(1);
              }}
              style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', backgroundColor: '#ffffff' }}
            >
              <option value="">{isEn ? 'All Sources' : 'كافة المصادر'}</option>
              <option value="van_trip_settlement">{labelInternalCode('van_trip_settlement', isEn)}</option>
              <option value="rep_shortage_waiver">{labelInternalCode('rep_shortage_waiver', isEn)}</option>
              <option value="rep_shortage_waiver_reversal">{labelInternalCode('rep_shortage_waiver_reversal', isEn)}</option>
              <option value="rep_shortage_transfer_settlement">{labelInternalCode('rep_shortage_transfer_settlement', isEn)}</option>
              <option value="rep_shortage_cash_collection">{labelInternalCode('rep_shortage_cash_collection', isEn)}</option>
              <option value="van_field_collection">{labelInternalCode('van_field_collection', isEn)}</option>
              <option value="sale">{labelInternalCode('sale', isEn)}</option>
              <option value="purchase">{labelInternalCode('purchase', isEn)}</option>
              <option value="customer_payment">{labelInternalCode('customer_payment', isEn)}</option>
              <option value="supplier_payment">{labelInternalCode('supplier_payment', isEn)}</option>
              <option value="expense">{labelInternalCode('expense', isEn)}</option>
              <option value="inventory_adjustment">{labelInternalCode('inventory_adjustment', isEn)}</option>
              <option value="manual">{labelInternalCode('manual', isEn)}</option>
            </select>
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
              style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', boxSizing: 'border-box' }}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              {isEn ? 'To Date' : 'إلى تاريخ'}
            </label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPage(1);
              }}
              style={{ width: '100%', height: '36px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', boxSizing: 'border-box' }}
            />
          </div>
        </div>

        {showAdvancedFilters && (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              gap: '10px',
              marginTop: '10px',
              paddingTop: '10px',
              borderTop: '1px dashed #e2e8f0',
            }}
          >
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'Status' : 'الحالة'}
              </label>
              <select
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(1);
                }}
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', backgroundColor: '#ffffff' }}
              >
                <option value="">{isEn ? 'All' : 'الكل'}</option>
                <option value="posted">{isEn ? 'Posted' : 'مرحّل'}</option>
                <option value="draft">{isEn ? 'Draft' : 'مسودة'}</option>
                <option value="cancelled">{isEn ? 'Cancelled' : 'ملغي'}</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'Reversal State' : 'حالة العكس'}
              </label>
              <select
                value={reversalState}
                onChange={(e) => {
                  setReversalState(e.target.value);
                  setPage(1);
                }}
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', backgroundColor: '#ffffff' }}
              >
                <option value="all">{isEn ? 'All' : 'الكل'}</option>
                <option value="active">{isEn ? 'Active (Not Reversed)' : 'ساري (غير معكوس)'}</option>
                <option value="reversed">{isEn ? 'Reversed Entries' : 'قيود تم عكسها'}</option>
                <option value="reversal">{isEn ? 'Correction / Reversal Entries' : 'قيود عكس وتصحيح'}</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'Min Amount' : 'المبلغ من'}
              </label>
              <input
                type="number"
                min="0"
                step="any"
                value={amountMin}
                onChange={(e) => {
                  setAmountMin(e.target.value);
                  setPage(1);
                }}
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'Max Amount' : 'المبلغ إلى'}
              </label>
              <input
                type="number"
                min="0"
                step="any"
                value={amountMax}
                onChange={(e) => {
                  setAmountMax(e.target.value);
                  setPage(1);
                }}
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {isEn ? 'Van Trip #' : 'رقم رحلة الفان'}
              </label>
              <input
                type="number"
                min="1"
                value={tripId}
                onChange={(e) => {
                  setTripId(e.target.value);
                  setPage(1);
                }}
                placeholder="21"
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '0 8px', fontSize: '0.8rem', boxSizing: 'border-box' }}
              />
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <Button
            type="button"
            variant="primary"
            onClick={applySearchFilters}
            style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', height: '34px', fontWeight: 700 }}
          >
            {isEn ? 'Search' : 'بحث'}
          </Button>
          <Button type="button" variant="secondary" onClick={resetSearchFilters} style={{ height: '34px' }}>
            {isEn ? 'Reset' : 'إعادة ضبط'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setShowAdvancedFilters((prev) => !prev)}
            style={{ height: '34px' }}
          >
            {showAdvancedFilters
              ? isEn
                ? 'Hide Advanced Filters'
                : 'إخفاء الفلاتر المتقدمة'
              : isEn
                ? 'Advanced Filters'
                : 'فلاتر متقدمة'}
          </Button>
          {accountId && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => navigate(`/accounting/ledger/${encodeURIComponent(accountId)}`)}
              style={{ height: '34px', color: '#170e5e', fontWeight: 700 }}
            >
              {isEn ? 'Open Account Ledger' : 'فتح كشف حركات الحساب المحدد'}
            </Button>
          )}
        </div>
      </FormSection>

      <section className="document-prototype-section">
        <div className="section-header-compact-row">
          <h3 className="document-prototype-section-title">{t('accounting.accounting_journal_entries_page.s4', "سجل القيود المسجلة")}</h3>
          <div className="section-header-actions-group">
            <span className="nav-pill" style={{ fontSize: '11px', padding: '2px 8px' }}>{t('accounting.accounting_journal_entries_page.s5', "إجمالي القيود:")} {totalItems}</span>
          </div>
        </div>
        <QueryFeedback
          isLoading={query.isLoading}
          isError={query.isError}
          error={query.error}
          isEmpty={!rows.length}
          loadingText={t('accounting.accounting_journal_entries_page.s6', "جاري تحميل القيود اليومية...")}
          errorTitle={t('accounting.accounting_journal_entries_page.s7', "تعذر تحميل القيود اليومية")}
          emptyTitle={t('accounting.accounting_journal_entries_page.s8', "لا توجد قيود يومية")}
        >
          <DataTable<JournalEntryListItem>
            data={rows}
            getRowKey={(row) => row.id}
            onRowClick={(row) => handleSelectEntry(row.id)}
            rowTitle={() => t('accounting.accounting_journal_entries_page.s9', "عرض تفاصيل القيد")}
            defaultSort={{ columnId: 'entryNo', direction: 'desc' }}
            columns={[
              {
                id: 'entryNo',
                header: t('accounting.accounting_journal_entries_page.s10', "رقم القيد"),
                sortable: true,
                // Numeric document order from the visible number itself
                // (JE-00015026 -> 15026). The row identity must NOT be
                // the sort key: the gapless allocator numbers journals
                // from MAX(entry_no) + 1 while the identity is burned
                // by failed inserts, so id order is not document order.
                sortValue: (row) => {
                  const match = /(\d+)\s*$/.exec(row.entryNo || '');
                  return match ? Number(match[1]) : 0;
                },
                render: (row) => (
                  <span
                    style={{
                      fontWeight: 800,
                      fontSize: '11px',
                      color: 'var(--primary, #170c5c)',
                      backgroundColor: 'rgba(99, 102, 241, 0.08)',
                      padding: '2px 6px',
                      borderRadius: '5px',
                      whiteSpace: 'nowrap',
                      display: 'inline-block',
                      fontFamily: 'monospace',
                    }}
                  >
                    {row.entryNo}
                  </span>
                ),
              },
              {
                id: 'date',
                header: t('accounting.accounting_journal_entries_page.s11', "التاريخ"),
                render: (row) => formatTenantDateKey(row.entryDate, tenantTimezone),
                sortable: true,
                sortValue: (row) => row.entryDate,
              },
              {
                id: 'source',
                header: t('accounting.accounting_journal_entries_page.s12', "المصدر"),
                render: (row) => (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <span>{mapSourceLabel(row.sourceType || '', isEn)}</span>
                    {row.sourceLink?.route && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(row.sourceLink!.route!);
                        }}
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
                    )}
                  </div>
                ),
                sortable: true,
                sortValue: (row) => mapSourceLabel(row.sourceType || '', isEn),
              },
              {
                id: 'amount',
                header: isEn ? 'Amount' : 'المبلغ',
                align: 'end',
                render: (row) => (
                  <span style={{ fontFamily: 'monospace', fontWeight: 700, color: '#0f172a' }}>
                    {formatCurrency(Number(row.totalDebit || 0))}
                  </span>
                ),
              },
              {
                id: 'description',
                header: t('accounting.accounting_journal_entries_page.s13', "الوصف"),
                render: (row) => {
                  const text = (isEn ? translateUiText(row.description || '') || row.description : row.description) || '';
                  const rep = row.repName && !text.includes(row.repName) ? ` - ${isEn ? 'Rep' : 'المندوب'} ${row.repName}` : '';
                  const cc = row.costCenterName ? ` - ${isEn ? 'Cost centre' : 'مركز التكلفة'}: ${row.costCenterName}` : '';
                  return `${text}${rep}${cc}`;
                },
              },
              {
                id: 'status',
                header: t('accounting.accounting_journal_entries_page.s14', "الحالة"),
                render: (row) => (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <span>{mapStatusLabel(row.status || '', isEn)}</span>
                    {row.reversedByEntryId && (
                      <span style={{ fontSize: '0.68rem', color: '#92400e', backgroundColor: '#fef3c7', padding: '1px 5px', borderRadius: '4px', fontWeight: 700 }}>
                        {isEn ? 'Reversed' : 'تم عكسه'}
                      </span>
                    )}
                    {row.reversalOfEntryId && (
                      <span style={{ fontSize: '0.68rem', color: '#075985', backgroundColor: '#e0f2fe', padding: '1px 5px', borderRadius: '4px', fontWeight: 700 }}>
                        {isEn ? 'Reversal' : 'قيد عكس'}
                      </span>
                    )}
                  </div>
                ),
                sortable: true,
                sortValue: (row) => mapStatusLabel(row.status || '', isEn),
              },
            ]}
            pagination={{
              page,
              pageSize,
              totalItems,
              onPageChange: setPage,
              onPageSizeChange: (next) => {
                setPageSize(next);
                setPage(1);
              },
              itemLabel: t('accounting.accounting_journal_entries_page.s15', "قيد"),
            }}
          />
        </QueryFeedback>
      </section>

      {selectedEntryId ? (
        <div ref={detailsRef}>
          <FormSection title={t('accounting.accounting_journal_entries_page.s16', "تفاصيل القيد")}>
            <div className="actions" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setSelectedEntryId(null);
                  setShouldAutoScrollToDetails(false);
                }}
              >
                {t('accounting.accounting_journal_entries_page.s17', "العودة للقيود اليومية")}
              </Button>
              {detailEntry?.sourceLink?.route && (
                <Button
                  type="button"
                  variant="primary"
                  style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', fontWeight: 700 }}
                  onClick={() => navigate(detailEntry.sourceLink!.route!)}
                >
                  {isEn ? `Open ${detailEntry.sourceLink.labelEn}` : `فتح ${detailEntry.sourceLink.labelAr}`}
                </Button>
              )}
              {detailEntry?.canReverse && (
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => {
                    setReverseReason('');
                    setReverseFeedback(null);
                    setIsReverseOpen(true);
                  }}
                  style={{
                    backgroundColor: '#dc2626',
                    borderColor: '#dc2626',
                    color: '#fff',
                    fontWeight: 700,
                  }}
                >
                  {t('accounting.accounting_journal_entries_page.s18', "عكس وإلغاء القيد آلياً (Reverse)")}
                </Button>
              )}
            </div>

            <QueryFeedback
              isLoading={detailQuery.isLoading}
              isError={detailQuery.isError}
              error={detailQuery.error}
              isEmpty={!detailEntry}
              loadingText={t('accounting.accounting_journal_entries_page.s19', "جاري تحميل تفاصيل القيد...")}
              errorTitle={t('accounting.accounting_journal_entries_page.s20', "تعذر تحميل تفاصيل القيد")}
              emptyTitle={t('accounting.accounting_journal_entries_page.s21', "لا توجد تفاصيل لهذا القيد")}
            >
              {detailEntry ? (
                <div className="page-stack">
                  <div className="grid-2">
                    <div><strong>{t('accounting.accounting_journal_entries_page.s22', "رقم القيد:")}</strong> {detailEntry.entryNo}</div>
                    <div><strong>{t('accounting.accounting_journal_entries_page.s23', "التاريخ:")}</strong> {formatTenantDateKey(detailEntry.entryDate, tenantTimezone)}</div>
                    <div><strong>{t('accounting.accounting_journal_entries_page.s24', "المصدر:")}</strong> {mapSourceLabel(detailEntry.sourceType || '', isEn)}</div>
                    <div><strong>{t('accounting.accounting_journal_entries_page.s25', "الحالة:")}</strong> {mapStatusLabel(detailEntry.status || '', isEn)}</div>
                    <div><strong>{t('accounting.accounting_journal_entries_page.s26', "الوصف:")}</strong> {(isEn ? translateUiText(detailEntry.description || '') || detailEntry.description : detailEntry.description) || '-'}</div>
                    <div><strong>{isEn ? 'Created / Posted By:' : 'المنفّذ / المعتمد:'}</strong> {detailEntry.postedByName || detailEntry.createdByName || '-'}</div>
                    <div><strong>{t('accounting.accounting_journal_entries_page.s27', "إجمالي المدين:")}</strong> {formatCurrency(Number(detailEntry.totals?.debit || 0))}</div>
                    <div><strong>{t('accounting.accounting_journal_entries_page.s28', "إجمالي الدائن:")}</strong> {formatCurrency(Number(detailEntry.totals?.credit || 0))}</div>
                  </div>
                  {(detailEntry.reversedByEntryId || detailEntry.reversalOfEntryId) && (
                    <div style={{ padding: '8px 12px', borderRadius: '8px', backgroundColor: detailEntry.reversedByEntryId ? '#fef3c7' : '#e0f2fe', color: detailEntry.reversedByEntryId ? '#92400e' : '#075985', fontSize: '0.8rem', fontWeight: 700, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>
                        {detailEntry.reversedByEntryId
                          ? isEn
                            ? `This entry was reversed by entry #${detailEntry.reversedByEntryId}`
                            : `تم عكس هذا القيد بقيد لاحق #${detailEntry.reversedByEntryId}`
                          : isEn
                            ? `Reversal / correction of entry #${detailEntry.reversalOfEntryId}`
                            : `قيد عكس / تصحيح للقيد #${detailEntry.reversalOfEntryId}`}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => handleSelectEntry(String(detailEntry.reversedByEntryId || detailEntry.reversalOfEntryId))}
                      >
                        {isEn ? 'View Linked Entry' : 'عرض القيد المرتبط'}
                      </Button>
                    </div>
                  )}

                  <FormSection title={t('accounting.accounting_journal_entries_page.s29', "سطور القيد")}>
                    {detailEntry.lines?.length ? (
                      <DataTable<JournalEntryLine>
                        data={detailEntry.lines}
                        getRowKey={(row) => row.id}
                        columns={[
                          {
                            id: 'account',
                            header: t('accounting.accounting_journal_entries_page.s30', "الحساب"),
                            render: (row) => (
                              <button
                                type="button"
                                onClick={() => navigate(`/accounting/ledger/${encodeURIComponent(row.accountId)}`)}
                                style={{
                                  border: 'none',
                                  background: 'none',
                                  padding: 0,
                                  color: '#170e5e',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  textDecoration: 'underline',
                                  textAlign: 'right',
                                }}
                              >
                                {[
                                  row.accountCode,
                                  isEn && row.accountNameEn
                                    ? row.accountNameEn
                                    : isEn
                                      ? translateUiText(row.accountNameAr || '') || row.accountNameAr
                                      : row.accountNameAr || row.accountNameEn || row.accountId,
                                ].filter(Boolean).join(' - ')}
                              </button>
                            ),
                          },
                          {
                            id: 'costCenter',
                            header: t('accounting.accounting_journal_entries_page.s31', "مركز التكلفة"),
                            render: (row) =>
                              row.costCenterName ? (
                                <span
                                  style={{
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    padding: '2px 8px',
                                    borderRadius: '6px',
                                    backgroundColor: 'rgba(23, 14, 94, 0.07)',
                                    color: '#170e5e',
                                  }}
                                >
                                  {[row.costCenterCode, row.costCenterName].filter(Boolean).join(' - ')}
                                </span>
                              ) : (
                                <span style={{ color: '#94a3b8' }}>-</span>
                              ),
                          },
                          { id: 'description', header: t('accounting.accounting_journal_entries_page.s32', "الوصف"), render: (row) => row.description || '-' },
                          { id: 'debit', header: t('accounting.accounting_journal_entries_page.s33', "مدين"), align: 'end', render: (row) => formatCurrency(Number(row.debit || 0)) },
                          { id: 'credit', header: t('accounting.accounting_journal_entries_page.s34', "دائن"), align: 'end', render: (row) => formatCurrency(Number(row.credit || 0)) },
                        ]}
                      />
                    ) : (
                      <div className="muted">{t('accounting.accounting_journal_entries_page.s35', "لا توجد سطور لهذا القيد")}</div>
                    )}
                  </FormSection>
                </div>
              ) : null}
            </QueryFeedback>
          </FormSection>
        </div>
      ) : null}

      <ManualJournalEntryDialog
        open={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onSuccess={(entry) => {
          query.refetch();
          handleSelectEntry(String(entry.id));
        }}
        serverTime={query.data?.serverTime}
        serverTimezone={query.data?.serverTimezone}
      />

      <StandardDialog
        open={isReverseOpen}
        onClose={() => {
          if (!reversing) {
            setIsReverseOpen(false);
            setReverseFeedback(null);
          }
        }}
        title={t('accounting.accounting_journal_entries_page.s36', "عكس وإلغاء القيد المحاسبي آلياً")}
        subtitle={`سيتم إنشاء قيد يومية عكسي يقلب كافة بنود المدين والدائن للقيد رقم ${detailEntry?.entryNo || ''}`}
        width="520px"
        footerActions={
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', width: '100%' }}>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setIsReverseOpen(false)}
              disabled={reversing}
            >
              {t('accounting.accounting_journal_entries_page.s37', "إلغاء")}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={handleReverseSubmit}
              disabled={reversing || !reverseReason.trim()}
              style={{ backgroundColor: '#dc2626', borderColor: '#dc2626', color: '#fff', fontWeight: 700 }}
            >
              {reversing ? t('accounting.accounting_journal_entries_page.s38', "جاري العكس...") : t('accounting.accounting_journal_entries_page.s39', "تأكيد العكس وترحيل القيد المعكوس")}
            </Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', padding: '8px 0' }} dir="rtl">
          {reverseFeedback && (
            <div
              style={{
                padding: '10px 14px',
                borderRadius: '8px',
                fontSize: '13px',
                backgroundColor: reverseFeedback.error ? '#fef2f2' : '#f0fdf4',
                color: reverseFeedback.error ? '#991b1b' : '#166534',
                border: `1px solid ${reverseFeedback.error ? '#fecaca' : '#bbf7d0'}`,
              }}
            >
              {reverseFeedback.text}
            </div>
          )}

          <div style={{ fontSize: '13px', color: '#475569', lineHeight: 1.6 }}>
            {t('accounting.accounting_journal_entries_page.s40', "لا تُحذف القيود المرحلة. يُنشأ قيد عكسي مستقل وتظل حالة القيد الأصلي")} <strong>{t('accounting.accounting_journal_entries_page.s41', "مرحّل (Posted)")}</strong> {t('accounting.accounting_journal_entries_page.s42', "مع ربط القيدين للحفاظ على سجل التدقيق المحاسبي.")}
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '13px', fontWeight: 700, marginBottom: '6px', color: '#1e293b' }}>
              {t('accounting.accounting_journal_entries_page.s43', "سبب عكس القيد")} <span style={{ color: '#dc2626' }}>*</span>
            </label>
            <textarea
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder={t('accounting.accounting_journal_entries_page.s44', "اكتب سبب عكس القيد بالتفصيل (مثل: خطأ في توجيه الحساب أو إلغاء المعاملة)...")}
              rows={3}
              style={{
                width: '100%',
                padding: '8px 12px',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                fontSize: '13px',
                fontFamily: 'inherit',
                outline: 'none',
              }}
            />
          </div>
        </div>
      </StandardDialog>
      </main>
    </div>
  );
}
