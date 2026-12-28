import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/shared/components/system-alert';
import { vanSalesApi, type VanLoadRequisitionRecord, type DriverAvailableProduct, type DriverWarehouse } from '../api/van-sales.api';
import { DriverNewLoadRequisitionView } from './DriverNewLoadRequisitionView';
import { RequisitionsKpiCards } from './van-load-requisitions/requisitions-kpi-cards';
import { RequisitionsFilterBar } from './van-load-requisitions/requisitions-filter-bar';
import { RequisitionsTable } from './van-load-requisitions/requisitions-table';
import { ReviewDispatchModal } from './van-load-requisitions/review-dispatch-modal';
import { RejectReasonModal } from './van-load-requisitions/reject-reason-modal';
import { ReturnLoadItemDialog } from './van-load-requisitions/return-load-item-dialog';
import type { AdminReviewLine } from './van-load-requisitions/van-load-requisitions-admin-types';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { printRequisition } from './van-load-requisitions/print-requisition';
import { useAdminRequisitionReview } from './van-load-requisitions/use-admin-requisition-review';
import { useRequisitionMutations } from './van-load-requisitions/use-requisition-mutations';
import { VehicleStockPanel } from './van-load-requisitions/vehicle-stock-panel';

export function VanLoadRequisitionsAdminTab({ initialLoadMoreRepId }: { initialLoadMoreRepId?: number } = {}) {
  const queryClient = useQueryClient();
  const [viewMode, setViewMode] = useState<'list' | 'create' | 'vehicle_stock'>(initialLoadMoreRepId ? 'create' : 'list');
  const [loadMoreRepId, setLoadMoreRepId] = useState<number | undefined>(initialLoadMoreRepId);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [selectedReq, setSelectedReq] = useState<VanLoadRequisitionRecord | null>(null);
  const [isAddProductOpen, setIsAddProductOpen] = useState(false);
  const [productSearch, setProductSearch] = useState('');
  const [adminNotes, setAdminNotes] = useState<string>('');
  const [activePrintMenuId, setActivePrintMenuId] = useState<number | null>(null);
  const [returnLine, setReturnLine] = useState<AdminReviewLine | null>(null);

  const { data: settings } = useSettingsQuery();
  const defaultPaperSize = (settings?.paperSize === 'receipt' ? 'receipt' : 'a4') as 'a4' | 'receipt';

  const [selectedSourceWarehouseId, setSelectedSourceWarehouseId] = useState<number | null>(null);

  // Fetch all active warehouses for supervisor warehouse switching
  const { data: adminWarehouses = [] } = useQuery<DriverWarehouse[]>({
    queryKey: ['admin-warehouses'],
    queryFn: () => vanSalesApi.getAdminWarehouses(),
    staleTime: 60_000,
  });

  const activeWarehouseId = selectedSourceWarehouseId ?? (selectedReq?.sourceWarehouseId ? Number(selectedReq.sourceWarehouseId) : undefined);

  // 1. Fetch available products in the warehouse for adding items
  const { data: warehouseProducts = [] } = useQuery<DriverAvailableProduct[]>({
    queryKey: ['admin-warehouse-products', activeWarehouseId],
    queryFn: () => vanSalesApi.getAdminAvailableProducts(activeWarehouseId),
    enabled: Boolean(selectedReq && selectedReq.status === 'pending'),
    staleTime: 30_000,
  });

  const {
    reviewLines,
    openReviewModal,
    handleUpdateLineApprovedQty,
    handleUpdateLineCartonsPieces,
    handleRemoveReviewLine,
    handleAddProductToReview,
    formatReviewLinesForPayload,
  } = useAdminRequisitionReview(warehouseProducts, {
    setSelectedReq,
    setSelectedSourceWarehouseId,
    setAdminNotes,
    setIsAddProductOpen,
    setProductSearch,
  });

  // Rejection modal state
  const [rejectModalReq, setRejectModalReq] = useState<VanLoadRequisitionRecord | null>(null);
  const [rejectReasonInput, setRejectReasonInput] = useState<string>('');
  const [isRefreshing, setIsRefreshing] = useState(false);

  const {
    data: requisitions = [],
    isLoading,
    refetch,
  } = useQuery<VanLoadRequisitionRecord[]>({
    queryKey: ['van-admin-load-requisitions', statusFilter],
    queryFn: () => vanSalesApi.listAdminRequisitions({ status: statusFilter || undefined }),
    refetchInterval: 15000,
  });

  // Query all requisitions for stable KPI statistics across filters.
  // INV-VAN-LOAD-PERMIT-COUNTERS-FRESH: this query had no refetch
  // interval and no mutation ever invalidated its key, so the counters
  // stayed frozen at their mount-time values (0 on a fresh open) until
  // a manual refresh — it refetches every 15s like the list query, and
  // every requisition mutation invalidates this key on success.
  const { data: allRequisitions = [], isLoading: isAllStatsLoading, isError: isAllStatsError } = useQuery<VanLoadRequisitionRecord[]>({
    queryKey: ['van-admin-load-requisitions-all-stats'],
    queryFn: () => vanSalesApi.listAdminRequisitions(),
    staleTime: 15_000,
    refetchInterval: 15_000,
  });

  const statsSource = allRequisitions.length > 0 ? allRequisitions : requisitions;
  const pendingReqs = statsSource.filter((r) => r.status === 'pending');
  const dispatchedReqs = statsSource.filter((r) => r.status === 'dispatched');
  const rejectedReqs = statsSource.filter((r) => r.status === 'rejected');

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['van-admin-load-requisitions'] }),
        queryClient.invalidateQueries({ queryKey: ['van-admin-load-requisitions-all-stats'] }),
        queryClient.invalidateQueries({ queryKey: ['van-admin-pending-requisitions-badge'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-warehouse-products'] }),
        refetch(),
      ]);
      await new Promise((r) => setTimeout(r, 450));
      toast.success('تم تحديث أذونات التحميل بنجاح');
    } catch {
      toast.error('حدث خطأ أثناء تحديث البيانات');
    } finally {
      setIsRefreshing(false);
    }
  };

  const {
    reviewMutation,
    dispatchMutation,
    rejectMutation,
    deleteMutation,
    returnItemMutation,
    handleDeleteRequisition,
    handleDispatch,
    handleSaveReviewedItems,
    openRejectDialog,
    confirmReject,
  } = useRequisitionMutations({
    selectedReq,
    reviewLines,
    formatReviewLinesForPayload,
    adminNotes,
    activeWarehouseId,
    adminWarehouses,
    rejectModalReq,
    rejectReasonInput,
    setSelectedReq,
    setRejectModalReq,
    setRejectReasonInput,
  });

  if (viewMode === 'create') {
    return (
      <DriverNewLoadRequisitionView
        mode="admin"
        initialRepId={loadMoreRepId}
        onBack={() => {
          setViewMode('list');
          refetch();
        }}
        onRequisitionSubmitted={() => {
          refetch();
        }}
      />
    );
  }

  const sectionToggle = (
    <div style={{ display: 'flex', gap: '6px' }} dir="rtl">
      {(
        [
          ['list', 'أذونات التحميل'],
          ['vehicle_stock', 'مخزن السيارة والجرد'],
        ] as const
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          onClick={() => setViewMode(value)}
          style={{
            flex: 1,
            minHeight: '38px',
            borderRadius: '9px',
            border: viewMode === value ? '1px solid #170e5e' : '1px solid #e2e8f0',
            background: viewMode === value ? '#170e5e' : '#f8fafc',
            color: viewMode === value ? '#ffffff' : '#334155',
            fontWeight: 800,
            fontSize: '13px',
            cursor: 'pointer',
            boxSizing: 'border-box',
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );

  if (viewMode === 'vehicle_stock') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} dir="rtl">
        {sectionToggle}
        <VehicleStockPanel
          onLoadMore={(repId) => {
            setLoadMoreRepId(repId);
            setViewMode('create');
          }}
        />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} dir="rtl">
      {sectionToggle}
      <RequisitionsKpiCards
        isUnknown={isAllStatsLoading || isAllStatsError}
        pendingCount={pendingReqs.length}
        dispatchedCount={dispatchedReqs.length}
        rejectedCount={rejectedReqs.length}
        // INV-VAN-LOAD-PERMIT-COUNTERS-FRESH: the total is a counter
        // over ALL permits, so it reads the same unfiltered stats
        // source as the three status counters — the filtered list
        // shrank it under a status filter.
        totalCount={statsSource.length}
      />
      <RequisitionsFilterBar
        isUnknown={isAllStatsLoading || isAllStatsError}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        isRefreshing={isRefreshing}
        onManualRefresh={handleManualRefresh}
        onCreateClick={() => { setLoadMoreRepId(undefined); setViewMode('create'); }}
        pendingCount={pendingReqs.length}
        totalCount={statsSource.length}
      />

      <RequisitionsTable
        requisitions={requisitions}
        isLoading={isLoading}
        onOpenReview={openReviewModal}
        onDelete={handleDeleteRequisition}
        onDispatch={handleDispatch}
        onReject={openRejectDialog}
        onPrint={(req, format) => printRequisition(req, { defaultPaperSize, settings }, format)}
        activePrintMenuId={activePrintMenuId}
        onPrintMenuChange={setActivePrintMenuId}
        isDispatchPending={dispatchMutation.isPending}
        isDeletePending={deleteMutation.isPending}
        defaultPaperSize={defaultPaperSize}
      />

      <ReviewDispatchModal
        selectedReq={selectedReq}
        reviewLines={reviewLines}
        onUpdateLineQty={handleUpdateLineApprovedQty}
        onUpdateLineCartonsPieces={handleUpdateLineCartonsPieces}
        onRemoveLine={handleRemoveReviewLine}
        onReturnItem={setReturnLine}
        onAddProduct={handleAddProductToReview}
        onSaveReviewed={handleSaveReviewedItems}
        onDispatch={handleDispatch}
        onReject={openRejectDialog}
        onDelete={handleDeleteRequisition}
        onPrint={(req, format) => printRequisition(req, { defaultPaperSize, settings }, format)}
        warehouseProducts={warehouseProducts}
        productSearch={productSearch}
        onProductSearchChange={setProductSearch}
        isAddProductOpen={isAddProductOpen}
        onAddProductOpenChange={setIsAddProductOpen}
        adminNotes={adminNotes}
        onAdminNotesChange={setAdminNotes}
        adminWarehouses={adminWarehouses}
        activeWarehouseId={activeWarehouseId}
        onSourceWarehouseChange={setSelectedSourceWarehouseId}
        isReviewPending={reviewMutation.isPending}
        isDispatchPending={dispatchMutation.isPending}
        isDeletePending={deleteMutation.isPending}
        onClose={() => setSelectedReq(null)}
      />

      <ReturnLoadItemDialog
        line={returnLine}
        isPending={returnItemMutation.isPending}
        onClose={() => setReturnLine(null)}
        onConfirm={(payload) =>
          returnItemMutation.mutate(payload, { onSuccess: () => setReturnLine(null) })
        }
      />

      <RejectReasonModal
        rejectModalReq={rejectModalReq}
        rejectReasonInput={rejectReasonInput}
        onReasonChange={setRejectReasonInput}
        onConfirm={confirmReject}
        isPending={rejectMutation.isPending}
        onClose={() => setRejectModalReq(null)}
      />

    </div>
  );
}
