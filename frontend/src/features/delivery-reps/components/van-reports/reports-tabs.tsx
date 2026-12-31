import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';
import { vanSalesApi } from '../../api/van-sales.api';
import {
  vanReportsApi,
  type VanReportCollectionRow,
  type VanReportFiltersMeta,
  type VanReportItemRow,
  type VanReportQuery,
  type VanReportReturnRow,
  type VanReportSaleRow,
  type VanReportTabKey,
  type VanReportTripRow,
  type VanReportVisitRow,
} from '../../api/van-reports.api';
import { TAB_OPTIONS } from './reports-format';
import { CollectionsTable, ReturnsTable, SalesTable } from './tab-tables';
import { CustodyTable, ItemsTable, TripsTable, VisitsTable } from './trips-tables';
import { TabInnerFilters, type InnerFilters } from './reports-tab-filters';

export interface ReportsTabsProps {
  meta: VanReportFiltersMeta | undefined;
  query: VanReportQuery;
  timezone: string;
  activeTab: VanReportTabKey;
  onTabChange: (tab: VanReportTabKey) => void;
  onFiltersChange?: (filters: InnerFilters) => void;
}

const PAGE_SIZE = 25;

const fieldLabel: React.CSSProperties = {
  fontSize: '0.72rem',
  fontWeight: 700,
  color: '#475569',
  marginBottom: '4px',
  display: 'block',
};

const searchInput: React.CSSProperties = {
  height: '36px',
  padding: '0 10px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '12.5px',
  color: '#0f172a',
  background: '#ffffff',
  boxSizing: 'border-box',
  width: '100%',
};


const EMPTY_FILTERS: InnerFilters = {
  route: '',
  search: '',
  paymentType: '',
  paymentChannel: '',
  status: '',
  refundMethod: '',
  result: '',
  reason: '',
};

export function ReportsTabs({ meta, query, timezone, activeTab, onTabChange, onFiltersChange }: ReportsTabsProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const idempotency = useStableIdempotencyKey();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<InnerFilters>(EMPTY_FILTERS);
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [rejectRow, setRejectRow] = useState<VanReportReturnRow | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  useEffect(() => {
    onFiltersChange?.({ ...filters, search: debouncedSearch });
  }, [filters, debouncedSearch, onFiltersChange]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(filters.search.trim()), 350);
    return () => clearTimeout(timer);
  }, [filters.search]);

  // Any outer-filter or tab change restarts paging from page 1.
  useEffect(() => {
    setPage(1);
  }, [query, activeTab, filters.route, filters.paymentType, filters.paymentChannel, filters.status, filters.refundMethod, filters.result, filters.reason, debouncedSearch]);

  const tabQuery = useQuery({
    queryKey: ['van-reports-tab', activeTab, query, page, filters.route, debouncedSearch, filters.paymentType, filters.paymentChannel, filters.status, filters.refundMethod, filters.result, filters.reason],
    queryFn: () =>
      vanReportsApi.tab(activeTab, {
        ...query,
        page,
        pageSize: PAGE_SIZE,
        route: filters.route || undefined,
        // Returns: the backend matches the return reason inside the
        // search text, so a reason-only filter rides `search` until
        // the explicit `reason` param is honored server-side.
        search: debouncedSearch || (activeTab === 'returns' ? filters.reason || undefined : undefined),
        paymentType: filters.paymentType || undefined,
        paymentChannel: filters.paymentChannel || undefined,
        status: filters.status || undefined,
        refundMethod: filters.refundMethod || undefined,
        result: filters.result || undefined,
        reason: filters.reason || undefined,
      }),
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    placeholderData: (previous) => previous,
  });

  const invalidateReports = () => {
    queryClient.invalidateQueries({ queryKey: ['van-reports-tab'] });
    queryClient.invalidateQueries({ queryKey: ['van-reports-overview'] });
    queryClient.invalidateQueries({ queryKey: ['van-admin-field-returns'] });
    queryClient.invalidateQueries({ queryKey: ['van-admin-pending-returns-badge'] });
  };

  const approveMutation = useMutation({
    mutationFn: (row: VanReportReturnRow) =>
      idempotency.run((key) => vanSalesApi.approveReturn(row.id, key), { scope: `van-return:approve:${row.id}` }),
    onSuccess: () => {
      toast.success(t('delivery_reps.van_reports.approve_success', 'تم اعتماد المرتجع بنجاح'));
      invalidateReports();
    },
    onError: (error: Error) => toast.error(error?.message || t('delivery_reps.van_reports.approve_failed', 'فشل اعتماد المرتجع')),
  });

  const rejectMutation = useMutation({
    mutationFn: ({ row, reason }: { row: VanReportReturnRow; reason: string }) =>
      idempotency.run((key) => vanSalesApi.rejectReturn(row.id, reason, key), {
        scope: `van-return:reject:${row.id}`,
        fingerprint: JSON.stringify({ reason }),
      }),
    onSuccess: () => {
      toast.info(t('delivery_reps.van_reports.reject_success', 'تم رفض المرتجع'));
      setRejectRow(null);
      setRejectReason('');
      invalidateReports();
    },
    onError: (error: Error) => toast.error(error?.message || t('delivery_reps.van_reports.reject_failed', 'فشل رفض المرتجع')),
  });

  const handleApprove = async (row: VanReportReturnRow) => {
    const confirmed = await systemConfirm({
      title: t('delivery_reps.van_reports.approve_title', 'اعتماد المرتجع'),
      message: `${t('delivery_reps.van_reports.approve_message', 'اعتماد مرتجع العميل')} "${row.customerName}"؟`,
      confirmText: t('delivery_reps.van_reports.approve', 'اعتماد'),
      cancelText: t('delivery_reps.van_reports.cancel', 'إلغاء'),
      variant: 'primary',
    });
    if (confirmed) approveMutation.mutate(row);
  };

  const rows = tabQuery.data?.rows || [];
  const total = tabQuery.data?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const busyReturnId = approveMutation.isPending
    ? approveMutation.variables?.id ?? null
    : rejectMutation.isPending
      ? rejectMutation.variables?.row.id ?? null
      : null;


  const setFilter = (patch: Partial<InnerFilters>) => setFilters((current) => ({ ...current, ...patch }));

  return (
    <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '12px', minWidth: 0, boxSizing: 'border-box' }}>
      <div className="van-reports-no-print" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '12px' }}>
        {TAB_OPTIONS.map((option) => {
          const active = activeTab === option.value;
          return (
            <button
              key={option.value}
              type="button"
              onClick={() => onTabChange(option.value)}
              style={{
                height: '34px',
                padding: '0 14px',
                borderRadius: '8px',
                fontSize: '12.5px',
                fontWeight: 600,
                border: active ? '1px solid #170e5e' : '1px solid #e2e8f0',
                background: active ? '#170e5e' : '#f8fafc',
                color: active ? '#ffffff' : '#334155',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                transition: 'none',
                boxSizing: 'border-box',
              }}
            >
              {t(`delivery_reps.van_reports.tab_${option.value}`, option.label)}
            </button>
          );
        })}
      </div>

      <TabInnerFilters meta={meta} activeTab={activeTab} filters={filters} onChange={setFilter} />

      {tabQuery.isLoading ? (
        <div style={{ minHeight: '220px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '13px', fontWeight: 600 }}>
          {t('delivery_reps.van_reports.loading', 'جارٍ تحميل البيانات...')}
        </div>
      ) : tabQuery.isError ? (
        <div style={{ minHeight: '160px', display: 'flex', flexDirection: 'column', gap: '10px', alignItems: 'center', justifyContent: 'center', color: '#b91c1c', fontSize: '13px', fontWeight: 700 }}>
          {t('delivery_reps.van_reports.load_failed', 'تعذّر تحميل بيانات التبويب')}
          <button
            type="button"
            onClick={() => tabQuery.refetch()}
            style={{ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid #b91c1c', background: '#ffffff', color: '#b91c1c', fontWeight: 700, cursor: 'pointer' }}
          >
            {t('delivery_reps.van_reports.retry', 'إعادة المحاولة')}
          </button>
        </div>
      ) : (
        <>
          {activeTab === 'sales' && <SalesTable rows={rows as VanReportSaleRow[]} timezone={timezone} />}
          {activeTab === 'items' && <ItemsTable rows={rows as VanReportItemRow[]} />}
          {activeTab === 'collections' && <CollectionsTable rows={rows as VanReportCollectionRow[]} timezone={timezone} />}
          {activeTab === 'returns' && (
            <ReturnsTable
              rows={rows as VanReportReturnRow[]}
              timezone={timezone}
              canManageReturns={meta?.canManageReturns === true}
              busyReturnId={busyReturnId}
              onApprove={handleApprove}
              onReject={(row) => {
                setRejectRow(row);
                setRejectReason('');
              }}
            />
          )}
          {activeTab === 'visits' && <VisitsTable rows={rows as VanReportVisitRow[]} />}
          {activeTab === 'trips' && (
            <>
              <TripsTable rows={rows as VanReportTripRow[]} />
              <CustodyTable rows={tabQuery.data?.custody || []} />
            </>
          )}
        </>
      )}

      <div
        className="van-reports-no-print"
        style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between', marginTop: '12px' }}
      >
        <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 600 }}>
          {t('delivery_reps.van_reports.total_rows', 'إجمالي الصفوف')}: {total}
          {(tabQuery.data?.unlinkedCount || 0) > 0 &&
            ` • ${t('delivery_reps.van_reports.unlinked_badge', 'مستندات غير مرتبطة برحلة')}: ${tabQuery.data?.unlinkedCount}`}
        </span>
        <span style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            style={{ height: '30px', padding: '0 12px', borderRadius: '7px', border: '1px solid #cbd5e1', background: '#ffffff', fontWeight: 700, fontSize: '12px', cursor: page <= 1 ? 'not-allowed' : 'pointer', opacity: page <= 1 ? 0.5 : 1 }}
          >
            {t('delivery_reps.van_reports.prev_page', 'السابق')}
          </button>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#334155' }}>
            {page} / {pageCount}
          </span>
          <button
            type="button"
            disabled={page >= pageCount}
            onClick={() => setPage((current) => Math.min(pageCount, current + 1))}
            style={{ height: '30px', padding: '0 12px', borderRadius: '7px', border: '1px solid #cbd5e1', background: '#ffffff', fontWeight: 700, fontSize: '12px', cursor: page >= pageCount ? 'not-allowed' : 'pointer', opacity: page >= pageCount ? 0.5 : 1 }}
          >
            {t('delivery_reps.van_reports.next_page', 'التالي')}
          </button>
        </span>
      </div>

      {rejectRow && (
        <StandardDialog
          open
          onClose={() => setRejectRow(null)}
          title={t('delivery_reps.van_reports.reject_title', 'رفض المرتجع')}
          minHeight="min(320px, 85vh)"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
            <p style={{ margin: 0, fontSize: '13px', color: '#334155' }}>
              {t('delivery_reps.van_reports.reject_message', 'رفض مرتجع العميل')} "{rejectRow.customerName}"
            </p>
            <div>
              <label style={fieldLabel}>{t('delivery_reps.van_reports.reject_reason', 'سبب الرفض')}</label>
              <input
                style={searchInput}
                value={rejectReason}
                onChange={(event) => setRejectReason(event.target.value)}
                placeholder={t('delivery_reps.van_reports.reject_reason_placeholder', 'اكتب سبب الرفض...')}
              />
            </div>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-start' }}>
              <button
                type="button"
                disabled={rejectMutation.isPending}
                onClick={() =>
                  rejectMutation.mutate({ row: rejectRow, reason: rejectReason.trim() || t('delivery_reps.van_reports.reject_default_reason', 'تم الرفض بواسطة الإدارة') })
                }
                style={{ height: '34px', padding: '0 16px', borderRadius: '8px', border: '1px solid #b91c1c', background: '#b91c1c', color: '#ffffff', fontWeight: 700, fontSize: '12.5px', cursor: 'pointer' }}
              >
                {t('delivery_reps.van_reports.reject_confirm', 'تأكيد الرفض')}
              </button>
              <button
                type="button"
                onClick={() => setRejectRow(null)}
                style={{ height: '34px', padding: '0 16px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#334155', fontWeight: 700, fontSize: '12.5px', cursor: 'pointer' }}
              >
                {t('delivery_reps.van_reports.cancel', 'إلغاء')}
              </button>
            </div>
          </div>
        </StandardDialog>
      )}
    </div>
  );
}
