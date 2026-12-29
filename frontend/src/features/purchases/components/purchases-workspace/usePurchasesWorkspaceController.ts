import { useEffect, useMemo, useState } from 'react';
import type { PurchaseRepricingInsights } from '@/features/purchases/api/purchases.api';
import { usePurchasesPage } from '@/features/purchases/hooks/usePurchasesPage';
import { usePurchaseActions } from '@/features/purchases/hooks/usePurchaseActions';
import { usePurchasesWorkspaceActions } from '@/features/purchases/hooks/usePurchasesWorkspaceActions';
import {
  buildPurchasesGuidanceCards,
  buildPurchasesScopeRows,
  getPurchaseCancelDescription,
  getPurchasesNextStep,
  getPurchasesViewFilterLabel,
} from '@/features/purchases/lib/purchases-workspace.helpers';
import { useHasAnyPermission } from '@/shared/hooks/use-permission';
import type { Purchase } from '@/types/domain';

export function usePurchasesWorkspaceController() {
  const [search, setSearch] = useState('');
  const [viewFilter, setViewFilter] = useState<'all' | 'cash' | 'credit' | 'cancelled'>('all');
  const [selectedPurchaseId, setSelectedPurchaseId] = useState('');
  const [purchaseToCancel, setPurchaseToCancel] = useState<Purchase | null>(null);
  const [purchaseToEdit, setPurchaseToEdit] = useState<Purchase | null>(null);
  const [purchaseToAmend, setPurchaseToAmend] = useState<Purchase | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [repricingInsights, setRepricingInsights] = useState<PurchaseRepricingInsights | null>(null);

  const purchasesQuery = usePurchasesPage({ page, pageSize, search, filter: viewFilter });
  const { cancelMutation, updateMutation, amendMutation } = usePurchaseActions((result) => setRepricingInsights(result.repricingInsights || null));
  const canPrint = useHasAnyPermission('canPrint');
  const canEditInvoices = useHasAnyPermission('canEditInvoices');
  const canManageSuppliers = useHasAnyPermission('suppliers');

  useEffect(() => {
    setPage(1);
  }, [search, viewFilter]);

  const pagination = purchasesQuery.pagination;
  const summary = purchasesQuery.summary;
  const rows = purchasesQuery.rows;
  const selectedPurchase = useMemo(
    () => rows.find((purchase) => String(purchase.id) === String(selectedPurchaseId)) || null,
    [rows, selectedPurchaseId],
  );
  const totalItems = pagination?.totalItems || 0;
  const topSuppliers = useMemo(() => summary?.topSuppliers || [], [summary?.topSuppliers]);
  const rangeStart = pagination?.rangeStart || 0;
  const rangeEnd = pagination?.rangeEnd || 0;
  const activeFilterLabel = getPurchasesViewFilterLabel(viewFilter);

  const scopeRows = useMemo(() => buildPurchasesScopeRows({
    activeFilterLabel,
    totalItems,
    rangeStart,
    rangeEnd,
    search,
    selectedPurchase,
    totalAmount: summary?.totalAmount || 0,
  }), [activeFilterLabel, rangeEnd, rangeStart, search, selectedPurchase, summary?.totalAmount, totalItems]);

  const purchasesNextStep = getPurchasesNextStep({ selectedPurchase, canEditInvoices, totalItems });
  const purchaseGuidanceCards = useMemo(() => buildPurchasesGuidanceCards({
    activeFilterLabel,
    purchasesNextStep,
    selectedPurchase,
    search,
    topSuppliers,
  }), [activeFilterLabel, purchasesNextStep, search, selectedPurchase, topSuppliers]);
  const cancelDescription = useMemo(() => getPurchaseCancelDescription(purchaseToCancel), [purchaseToCancel]);

  const actions = usePurchasesWorkspaceActions({
    search,
    viewFilter,
    totalItems,
    summary,
    topSuppliers,
    setPage,
    setPageSize,
    setSearch,
    setViewFilter,
    setSelectedPurchaseId,
    setPurchaseToCancel,
    setPurchaseToEdit,
    setPurchaseToAmend,
  });

  return {
    search,
    setSearch,
    viewFilter,
    setViewFilter,
    selectedPurchaseId,
    setSelectedPurchaseId,
    purchaseToCancel,
    setPurchaseToCancel,
    purchaseToEdit,
    setPurchaseToEdit,
    purchaseToAmend,
    setPurchaseToAmend,
    page,
    setPage,
    pageSize,
    setPageSize,
    repricingInsights,
    setRepricingInsights,
    purchasesQuery,
    rows,
    pagination,
    summary,
    cancelMutation,
    updateMutation,
    amendMutation,
    selectedPurchase,
    activeFilterLabel,
    totalItems,
    topSuppliers,
    rangeStart,
    rangeEnd,
    scopeRows,
    purchaseGuidanceCards,
    cancelDescription,
    canPrint,
    canEditInvoices,
    canManageSuppliers,
    ...actions,
  };
}
