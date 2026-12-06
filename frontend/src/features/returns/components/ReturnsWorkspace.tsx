import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { invalidateReturnsDomain } from '@/app/query-invalidation';
import { DialogShell } from '@/shared/components/dialog-shell';
import { StatsGrid } from '@/shared/components/stats-grid';
import { Button } from '@/shared/ui/button';
import { returnsApi } from '@/features/returns/api/returns.api';
import { useReturnsPage } from '@/features/returns/hooks/useReturnsPage';
import { catalogApi } from '@/lib/api/catalog';
import { ReturnsSelectedReturnCard } from '@/features/returns/components/ReturnsSelectedReturnCard';
import { ReturnsWorkspaceHeader } from '@/features/returns/components/ReturnsWorkspaceHeader';
import { ReturnsCreateModal } from '@/features/returns/components/ReturnsCreateModal';
import { ReturnsRegisterCard } from '@/features/returns/components/ReturnsRegisterCard';
import { ReturnsAnomalyRadarCard } from '@/features/returns/components/ReturnsAnomalyRadarCard';
import { detectReturnsAnomalies } from '@/features/returns/lib/returns-anomaly-detector';
import {
  createEmptyReturnForm,
  exportReturnsCsv,
  getReturnDateValue,
  printReturnRecord,
  printReturnsRegister,
  ReturnFormState,
  returnTypeLabel,
  sumActualReturnRefunds,
} from '@/features/returns/lib/returns-workspace.helpers';
import { formatCurrency, formatDate } from '@/lib/format';
import type { Purchase, PurchaseItem, Sale, SaleItem } from '@/types/domain';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { useDebouncedValue } from '@/shared/hooks/use-debounced-value';
import { remainingInvoiceLineQuantity, isSelectedReturnQuantityValid, toggleReturnLineSelection } from '@/features/returns/lib/return-remaining-quantity';
import { findReturnInRegisterOrRadar } from '@/features/returns/lib/return-radar-selection';
import { buildReturnRegisterExportQuery } from '@/features/returns/lib/return-register-export-query';
import {
  mayReleaseReturnIdempotencyKey,
  resolveReturnSubmissionError,
  wasReturnCommitted,
  type ReturnOperationStatus,
} from '@/features/returns/lib/return-submission-recovery';
import { toast } from '@/shared/components/system-alert';
import { useAuthStore } from '@/stores/auth-store';

// INV-RETURNS-FULL-HISTORY-SEARCH: merge the backend invoice-number
// search hits (typed in the create dialog, or the deep-linked invoice)
// into the latest-30 list, de-duplicated by id. Posted only, like the
// base list — a draft or cancelled invoice is never returnable.
function mergeInvoiceSearchHits(postedSales: Sale[], searchData: unknown): Sale[] {
  const hits: Sale[] = Array.isArray(searchData)
    ? searchData
    : Array.isArray((searchData as any)?.rows)
    ? (searchData as any).rows
    : Array.isArray((searchData as any)?.sales)
    ? (searchData as any).sales
    : [];
  if (hits.length === 0) return postedSales;
  const merged = [...postedSales];
  for (const hit of hits) {
    if (hit.status !== 'posted') continue;
    if (!merged.some((row) => String(row.id) === String(hit.id))) merged.push(hit);
  }
  return merged;
}

export function ReturnsWorkspace() {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const isPurchaseMode = location.pathname.includes('purchase-returns');

  const [search, setSearch] = useState('');
  const [activeTab, setActiveTab] = useState<'register' | 'radar'>('register');
  const [viewFilter, setViewFilter] = useState<'all' | 'sales' | 'purchase' | 'today'>(isPurchaseMode ? 'purchase' : 'all');
  const [employeeFilter, setEmployeeFilter] = useState('');
  const [selectedReturnId, setSelectedReturnId] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [returnReason, setReturnReason] = useState('');
  const [managerPin, setManagerPin] = useState('');
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [form, setForm] = useState<ReturnFormState>(() => createEmptyReturnForm(isPurchaseMode ? 'purchase' : 'sale'));
  const [selectedItems, setSelectedItems] = useState<Record<string, string>>({});
  const [selectedSerials, setSelectedSerials] = useState<Record<string, string>>({});
  // INV-RETURN-CONDITIONAL-DISCOUNT-FORFEIT: the merchant's requested
  // final goods refund (computed + goodwill) and its reason. The
  // backend validates both against the cap; the dialog never
  // computes the refund itself.
  const [goodwillRefundAmount, setGoodwillRefundAmount] = useState('');
  const [goodwillReason, setGoodwillReason] = useState('');
  // INV-RETURN-CONDITIONAL-DISCOUNT-FORFEIT: the merchant's chosen
  // refund mode for this return — 'original' (the recorded net line,
  // the default) or 'forfeit' (header discount forfeited). The
  // system cannot know which the discount was, so the choice is
  // the merchant's on every return; the dialog shows both amounts.
  const [discountMode, setDiscountMode] = useState<'original' | 'forfeit'>('original');
  const [returnOutcomeUncertain, setReturnOutcomeUncertain] = useState(false);
  // The exact payload and key survive HTTP failures within this mounted workspace.
  // Never generate a new key when a refund may already have committed.
  const returnAttempt = useRef<{ key: string; payload: Record<string, unknown> } | null>(null);
  // INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT: the last submitted
  // reason/PIN, so the settlement action can retry the same return
  // after reconciling the invoice.
  const lastReturnSubmit = useRef<{ reason: string; managerPin?: string } | null>(null);
  const [isReconcilingLegacy, setIsReconcilingLegacy] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const query = useReturnsPage({ page, pageSize, search, filter: viewFilter, employee: employeeFilter });
  const salesQuery = useQuery({ queryKey: ['sales'], queryFn: catalogApi.listSales });
  // INV-RETURNS-FULL-HISTORY-SEARCH: the dialog's latest-30 list
  // cannot reach an old invoice. The merchant types ≥3 characters
  // of the invoice number in the create dialog (or arrives via
  // ?invoiceId/?docNo from the register) and the backend search
  // (doc_no ILIKE, tenant-scoped) fetches it; the hits merge into
  // invoiceRows below so the picker — and the deep-link resolver —
  // see them. Empty search keeps today's latest 30.
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const debouncedInvoiceSearch = useDebouncedValue(invoiceSearch, 300);
  const deepLinkInvoiceTerm = (searchParams.get('invoiceId') || searchParams.get('docNo') || '').trim();
  const typedInvoiceTerm = debouncedInvoiceSearch.trim();
  const activeInvoiceSearchTerm = typedInvoiceTerm.length >= 3 ? typedInvoiceTerm : deepLinkInvoiceTerm;
  const invoiceSearchQuery = useQuery({
    queryKey: ['sales', 'invoice-search', activeInvoiceSearchTerm],
    queryFn: () => catalogApi.listSalesSearch(activeInvoiceSearchTerm),
    enabled: form.type === 'sale' && activeInvoiceSearchTerm.length > 0 && (typedInvoiceTerm.length >= 3 || deepLinkInvoiceTerm.length > 0),
    staleTime: 30_000,
  });
  const purchasesQuery = useQuery({ queryKey: ['purchases'], queryFn: catalogApi.listPurchases });
  const settingsQuery = useSettingsQuery();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);

  const invoiceRows = useMemo(() => {
    const rawSales: Sale[] = Array.isArray(salesQuery.data)
      ? salesQuery.data
      : Array.isArray((salesQuery.data as any)?.rows)
      ? (salesQuery.data as any).rows
      : Array.isArray((salesQuery.data as any)?.sales)
      ? (salesQuery.data as any).sales
      : [];

    const rawPurchases: Purchase[] = Array.isArray(purchasesQuery.data)
      ? purchasesQuery.data
      : Array.isArray((purchasesQuery.data as any)?.rows)
      ? (purchasesQuery.data as any).rows
      : Array.isArray((purchasesQuery.data as any)?.purchases)
      ? (purchasesQuery.data as any).purchases
      : [];

    return form.type === 'sale'
      ? mergeInvoiceSearchHits(rawSales.filter((sale) => sale.status === 'posted'), invoiceSearchQuery.data)
      : rawPurchases.filter((purchase) => purchase.status === 'posted');
  }, [form.type, purchasesQuery.data, salesQuery.data, invoiceSearchQuery.data]);

  const selectedInvoice = invoiceRows.find((row) => String(row.id) === String(form.invoiceId) || (Boolean(row.docNo) && String(row.docNo).toLowerCase() === String(form.invoiceId).toLowerCase())) as Sale | Purchase | undefined;
  const rows = useMemo(() => query.data?.returns || [], [query.data?.returns]);
  // Radar is independent of the register's page and user-applied filters.
  // Load its full sale-return history only when the radar tab is visited.
  const radarQuery = useQuery({
    queryKey: ['returns', 'radar-all-sales'],
    queryFn: () => returnsApi.listAll({ filter: 'sales' }),
    enabled: activeTab === 'radar',
    staleTime: 30_000,
  });
  const radarRows = useMemo(() => radarQuery.data?.returns || [], [radarQuery.data?.returns]);
  const invoiceItems = useMemo(() => (selectedInvoice?.items || []) as Array<SaleItem | PurchaseItem>, [selectedInvoice?.items]);
  const invoiceReturnQuantitiesQuery = useQuery({
    queryKey: ['returns-invoice-quantities', form.type, selectedInvoice?.id],
    queryFn: () => returnsApi.getInvoiceReturnedQuantities(form.type, selectedInvoice!.id),
    enabled: isCreateOpen && Boolean(selectedInvoice?.id),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const returnedQtyByLine = invoiceReturnQuantitiesQuery.data?.returnedQtyByLine || {};
  const blockedProductIds = invoiceReturnQuantitiesQuery.data?.blockedProductIds || [];
  const returnHistoryReady = Boolean(selectedInvoice && invoiceReturnQuantitiesQuery.isSuccess && !invoiceReturnQuantitiesQuery.isFetching);
  // T10-D: the expected refund comes from the backend relief preview
  // (the same computeSalesReturnRelief createSaleReturn uses), never
  // from a second local copy of the ratio. The preview only exists
  // for sale returns; purchase returns keep the lines total.
  // (selectedReturnItems is declared just above: the preview block
  // reads it, so it must precede this block — TDZ otherwise.)
  const selectedReturnItems = useMemo(() => invoiceItems
    .map((item) => {
      const lineId = String(item.id || item.productId || '');
      const qty = Number(selectedItems[lineId] || 0);
      const baseQty = Number(item.qty || 0);
      const lineTotal = qty > 0 ? qty * (baseQty > 0 ? Number(item.total || 0) / baseQty : 0) : 0;
      return { item, qty, lineTotal };
    })
    .filter((entry) => entry.qty > 0), [invoiceItems, selectedItems]);

  const reliefPreviewItemsKey = selectedReturnItems.map(({ item, qty }) => `${item.id || item.productId}:${qty}`).join(',');
  // INV-RETURN-CONDITIONAL-DISCOUNT-FORFEIT: the header discount is
  // conditional on the deal quantity. A partial sale return forfeits
  // it entirely and the kept pieces reprice at original price; the
  // backend computes the refund and the dialog only asks for it.
  // Eligibility is derived here; the backend re-derives it from its
  // own data, so a wrong local guess can never pay the wrong refund.
  const totalRemainingQty = invoiceItems.reduce((sum, item) => sum + remainingInvoiceLineQuantity(
    Number(item.qty || 0),
    Number(returnedQtyByLine[String(item.id || item.productId || '')] || 0),
    returnHistoryReady,
    blockedProductIds.includes(String(item.productId || '')),
  ), 0);
  const selectedQtyForForfeit = selectedReturnItems.reduce((sum, entry) => sum + Number(entry.qty || 0), 0);
  const forfeitEligible = form.type === 'sale'
    && Boolean(selectedInvoice && 'discount' in selectedInvoice && Number(selectedInvoice.discount || 0) > 0)
    && selectedReturnItems.length > 0
    && totalRemainingQty > 0
    && selectedQtyForForfeit < totalRemainingQty;
  const goodwillRequestedAmount = Number(goodwillRefundAmount || 0);
  const goodwillActive = forfeitEligible && Number.isFinite(goodwillRequestedAmount) && goodwillRequestedAmount > 0;
  const reliefPreviewQuery = useQuery({
    queryKey: ['returns-relief-preview', form.type, selectedInvoice?.id, reliefPreviewItemsKey, forfeitEligible, discountMode, goodwillRefundAmount],
    queryFn: () => returnsApi.preview({
      type: form.type,
      invoiceId: Number(selectedInvoice!.id),
      items: selectedReturnItems.map(({ item, qty }) => ({
        productId: Number(item.productId || 0),
        productName: item.name,
        qty,
        saleItemId: form.type === 'sale' ? Number(item.id || 0) : undefined,
        purchaseItemId: form.type === 'purchase' ? Number(item.id || 0) : undefined,
      })),
      forfeitHeaderDiscount: discountMode === 'forfeit' && forfeitEligible ? true : undefined,
      goodwillRefundAmount: goodwillActive ? goodwillRequestedAmount : undefined,
    }),
    enabled: isCreateOpen && form.type === 'sale' && Boolean(selectedInvoice?.id) && selectedReturnItems.length > 0,
    staleTime: 0,
  });
  const reliefPreview = form.type === 'sale' ? reliefPreviewQuery.data : undefined;
  const isReliefPreviewLoading = Boolean(isCreateOpen && form.type === 'sale' && selectedReturnItems.length > 0 && reliefPreviewQuery.isFetching);
  // T11-C: a failed preview must fail LOUD, never silently fall back
  // to the lines total. The error (with its server message) goes to
  // the modal, which shows it and blocks confirm until the preview
  // loads or the retry succeeds.
  const isReliefPreviewError = Boolean(isCreateOpen && form.type === 'sale' && selectedReturnItems.length > 0 && reliefPreviewQuery.isError);
  const reliefPreviewError = isReliefPreviewError
    ? (reliefPreviewQuery.error instanceof Error ? reliefPreviewQuery.error.message : 'تعذر حساب مبلغ الاسترداد.')
    : null;
  const settlementNeedsRefundMethod = form.settlementMode === 'refund';
  const canUseCreditSettlement = form.type === 'sale' && Boolean(selectedInvoice && 'customerId' in selectedInvoice && selectedInvoice.customerId);

  const returnQuantitiesValid = selectedReturnItems.length > 0 && selectedReturnItems.every(({ item, qty }) =>
    isSelectedReturnQuantityValid(String(item.id || ''), String(item.productId || ''),
      Number(item.qty || 0), qty, returnedQtyByLine, blockedProductIds, returnHistoryReady));
  const selectedItemsCount = selectedReturnItems.length;
  const selectedQtyTotal = selectedReturnItems.reduce((sum, entry) => sum + Number(entry.qty || 0), 0);
  const linesReturnValue = selectedReturnItems.reduce((sum, entry) => sum + Number(entry.lineTotal || 0), 0);
  // T10-D: with a preview the expected refund is what the backend
  // will actually pay (goods + relief); without one (purchase
  // returns, or before the preview lands) it stays the lines total.
  const expectedReturnValue = reliefPreview ? Number(reliefPreview.refundTotal || 0) : linesReturnValue;
  // INV-RETURN-CONDITIONAL-DISCOUNT-FORFEIT: a goodwill extra above
  // the computed refund always needs a manager's credential for
  // non-admins — the backend enforces it authoritatively; the dialog
  // only surfaces the PIN field. Admins see the warning, never a block.
  const isAdminRole = user?.role === 'admin' || user?.role === 'super_admin';
  // INV-RETURN-CONDITIONAL-DISCOUNT-FORFEIT: the goodwill rules
  // apply to the CHOSEN mode's computed amount — the forfeit amount
  // in forfeit mode, the recorded pro-rata amount in original mode.
  const selectedComputedGoods = discountMode === 'forfeit' && reliefPreview?.forfeit?.applies
    ? Number(reliefPreview.forfeit.computedGoodsRefund || 0)
    : Number(reliefPreview?.originalGoodsTotal ?? reliefPreview?.goodsTotal ?? 0);
  const goodwillExceedsComputed = Boolean(
    goodwillActive && goodwillRequestedAmount > selectedComputedGoods,
  );
  const needsManagerApprovalForGoodwill = goodwillExceedsComputed && !isAdminRole;
  // Manager approval is required only for a large cash refund; the
  // backend enforces the same threshold authoritatively. The gate
  // binds canDirectReturn holders too — only the admin roles
  // bypass it — so the PIN field must appear for a privileged
  // cashier on a large cash return, or the backend would refuse
  // with no way to present the credential.
  const largeCashRefundThreshold = Number((settingsQuery.data as any)?.posLargeCashRefundThreshold ?? 500);
  const needsManagerApprovalForReturn = (!isAdminRole && form.settlementMode === 'refund' && form.refundMethod === 'cash' && expectedReturnValue >= largeCashRefundThreshold) || needsManagerApprovalForGoodwill;

  const summary = query.data?.summary;
  const salesReturns = Number(summary?.salesReturns || 0);
  const purchaseReturns = Number(summary?.purchaseReturns || 0);
  // T11-C (follow-up D): the server summary totalAmount sums goods
  // totals only, while each document already carries its actual
  // refund (goods + relief). The register stat sweeps the same
  // filtered register via the existing listAll paging and sums the
  // actual refunds; the goods-only server total is only the
  // fallback while the sweep loads or if it fails.
  const registerRefundQuery = useQuery({
    queryKey: ['returns', 'register-refund-total', search, viewFilter, employeeFilter],
    queryFn: async () => {
      const payload = await returnsApi.listAll({ search, filter: viewFilter, employee: employeeFilter });
      return sumActualReturnRefunds(payload.returns || []);
    },
    enabled: activeTab === 'register',
    staleTime: 30_000,
  });
  const total = registerRefundQuery.isSuccess ? Number(registerRefundQuery.data || 0) : Number(summary?.totalAmount || 0);
  const selectedReturn = findReturnInRegisterOrRadar(selectedReturnId, rows, radarRows);

  useEffect(() => {
    if (selectedReturnId && !findReturnInRegisterOrRadar(selectedReturnId, rows, radarRows)) {
      setSelectedReturnId('');
      setPage(1);
    }
  }, [rows, radarRows, selectedReturnId]);

  useEffect(() => {
    setViewFilter(isPurchaseMode ? 'purchase' : 'all');
    if (returnAttempt.current) return;
    setForm(current => {
      const nextType = isPurchaseMode ? 'purchase' : 'sale';
      if (current.type !== nextType) {
        return { ...createEmptyReturnForm(), type: nextType };
      }
      return current;
    });
    setSelectedItems({});
  }, [isPurchaseMode]);

  useEffect(() => {
    const targetInvoiceId = searchParams.get('invoiceId') || searchParams.get('docNo');
    if (targetInvoiceId) {
      setForm((current) => ({
        ...current,
        type: isPurchaseMode ? 'purchase' : 'sale',
        invoiceId: String(targetInvoiceId),
      }));
      setIsCreateOpen(true);
    }
  }, [searchParams, isPurchaseMode]);

  useEffect(() => {
    if (selectedInvoice && form.invoiceId !== String(selectedInvoice.id)) {
      setForm((current) => ({
        ...current,
        invoiceId: String(selectedInvoice.id),
      }));
    }
  }, [selectedInvoice, form.invoiceId]);

  const createMutation = useMutation({
    mutationFn: async ({ managerPin, reason }: { managerPin?: string; reason: string }) => {
      // A confirmed retry must use its frozen payload; a fresh request must
      // revalidate the complete invoice quantities after any refetch.
      if (!returnAttempt.current && !returnQuantitiesValid) {
        throw new Error('رصيد المرتجع تغير أو لم يتم تأكيده. راجع الكميات قبل الحفظ.');
      }
      if (!returnAttempt.current) {
        const payload = {
          type: form.type,
          invoiceId: Number(selectedInvoice?.id || form.invoiceId),
          items: selectedReturnItems.map(({ item, qty }) => ({
            productId: Number(item.productId || 0),
            productName: item.name,
            qty,
            saleItemId: form.type === 'sale' ? Number(item.id || 0) : undefined,
            serials: form.type === 'sale' ? (selectedSerials[String(item.id || item.productId || '')] || '').split(/[\\s,;]+/).filter(Boolean) : undefined,
            purchaseItemId: form.type === 'purchase' ? Number(item.id || 0) : undefined,
          })),
          settlementMode: form.settlementMode,
          refundMethod: form.refundMethod,
          note: [reason.trim(), String(form.note || '').trim()].filter(Boolean).join(' — '),
          managerPin,
          forfeitHeaderDiscount: discountMode === 'forfeit' && forfeitEligible ? true : undefined,
          goodwillRefundAmount: goodwillActive ? goodwillRequestedAmount : undefined,
          goodwillRefundReason: goodwillActive ? goodwillReason.trim() || undefined : undefined,
        };
        returnAttempt.current = { key: crypto.randomUUID(), payload };
      }
      const attempt = returnAttempt.current;
      try {
        return await returnsApi.create(attempt.payload, { 'x-idempotency-key': attempt.key });
      } catch (error) {
        let status = 'unknown';
        let documentId: string | null | undefined;
        let operation: ReturnOperationStatus | undefined;
        try {
          operation = await returnsApi.getReturnOperationStatus(attempt.key);
          status = operation.status;
          documentId = operation.documentId;
        } catch {
          // A missing status response is not proof of no financial posting.
        }
        if (wasReturnCommitted(status, documentId)) {
          return { ok: true, recovered: true };
        }
        const httpStatus = error && typeof error === 'object' && 'status' in error
          ? Number((error as { status?: number }).status) : 0;
        if (mayReleaseReturnIdempotencyKey(httpStatus, status)) {
          returnAttempt.current = null;
          setReturnOutcomeUncertain(false);
          throw resolveReturnSubmissionError(error, operation);
        }
        setReturnOutcomeUncertain(true);
        throw new Error('نتيجة المرتجع غير مؤكدة. لا تنشئ مرتجعًا جديدًا؛ أعد تأكيد نفس الطلب للتحقق من حالته');
      }
    },
    onSuccess: async () => {
      returnAttempt.current = null;
      setReturnOutcomeUncertain(false);
      await invalidateReturnsDomain(queryClient);
      await queryClient.invalidateQueries({ queryKey: ['returns-invoice-quantities'] });
      setForm(createEmptyReturnForm(isPurchaseMode ? 'purchase' : 'sale'));
      setSelectedItems({});
      setSelectedSerials({});
      setGoodwillRefundAmount('');
      setGoodwillReason('');
      setDiscountMode('original');
      setReturnReason('');
      setManagerPin('');
      setIsCreateOpen(false);
    },
  });

  // INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT: the legacy guard
  // blocked this return — settle the invoice's old pricing, then
  // retry the same return instead of leaving a dead end.
  const isLegacyReconciliationError =
    (createMutation.error as { code?: string } | null)?.code === 'RETURN_LEGACY_RECONCILIATION_REQUIRED';

  const handleReconcileLegacy = async () => {
    const invoiceId = Number(selectedInvoice?.id || form.invoiceId);
    if (!invoiceId) return;
    setIsReconcilingLegacy(true);
    try {
      const healed = await returnsApi.reconcileLegacySale(invoiceId);
      if ((healed.unresolvedLegacyProducts || []).length > 0) {
        toast.warning('ما زالت الفاتورة محظورة: مرتجع سابق بلا ربط بسطر يحتاج مراجعة يدوية.');
        return;
      }
      toast.success('تمت تسوية أسعار الفاتورة — تتم إعادة المحاولة الآن.');
      await queryClient.invalidateQueries({ queryKey: ['returns-invoice-quantities'] });
      const last = lastReturnSubmit.current;
      void createMutation.mutate(last ?? { reason: returnReason, managerPin });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'تعذرت تسوية الفاتورة.');
    } finally {
      setIsReconcilingLegacy(false);
    }
  };

  const resetReturnsView = () => {
    setSearch('');
    setViewFilter('all');
    setEmployeeFilter('');
    setSelectedReturnId('');
    setPage(1);
  };

  const resetReturnForm = () => {
    if (returnAttempt.current) {
      toast.warning('يجب التحقق من نتيجة المرتجع السابق قبل مسح الطلب');
      return;
    }
    setForm(createEmptyReturnForm(isPurchaseMode ? 'purchase' : 'sale'));
    setSelectedItems({});
    setSelectedSerials({});
    setGoodwillRefundAmount('');
    setGoodwillReason('');
    setDiscountMode('original');
    setReturnReason('');
    setManagerPin('');
  };

  const updateForm = (updater: (current: ReturnFormState) => ReturnFormState) => {
    if (returnAttempt.current) return;
    setForm((current) => {
      const next = updater(current);
      if (next.type !== current.type || next.invoiceId !== current.invoiceId) {
        setSelectedItems({});
        setSelectedSerials({});
        setGoodwillRefundAmount('');
        setGoodwillReason('');
        setDiscountMode('original');
      }
      return next;
    });
  };

  const toggleItem = (itemId: string, checked: boolean) => {
    if (returnAttempt.current) return;
    // SPICE-PKG3 (a): checking a line stamps its REMAINING quantity
    // (via toggleReturnLineSelection), never a hardcoded '1' — 1 is
    // an invalid selection for every weighed line with remaining < 1.
    const invoiceItem = invoiceItems.find((item) => String(item.id || item.productId || '') === String(itemId));
    const remainingQty = invoiceItem
      ? remainingInvoiceLineQuantity(
        Number(invoiceItem.qty || 0),
        Number(returnedQtyByLine[itemId] || 0),
        returnHistoryReady,
        blockedProductIds.includes(String(invoiceItem.productId || '')),
      )
      : 0;
    setSelectedItems((current) => toggleReturnLineSelection(current, itemId, checked, remainingQty));
  };

  const setItemQty = (itemId: string, value: string) => {
    if (returnAttempt.current) return;
    const invoiceItem = invoiceItems.find((item) => String(item.id || item.productId || '') === String(itemId));
    if (!invoiceItem) return;
    const productId = String(invoiceItem.productId || '');
    const alreadyReturnedQty = Number(returnedQtyByLine[itemId] || 0);
    const remainingQty = remainingInvoiceLineQuantity(Number(invoiceItem.qty || 0),
      alreadyReturnedQty, returnHistoryReady, blockedProductIds.includes(productId));
    const requestedQty = Number(value || 0);
    if (requestedQty > remainingQty) {
      setSelectedItems((current) => ({ ...current, [itemId]: String(remainingQty) }));
      return;
    }
    setSelectedItems((current) => ({ ...current, [itemId]: value }));
  };

  const copyReturnsSummary = async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    const lines = [
      t('returns.summary', 'ملخص المرتجعات'),
      `${t('returns.summary_total', 'إجمالي المرتجعات المطابقة')}: ${summary?.totalItems || 0}`,
      `${t('returns.stats.sales', 'مرتجع بيع')}: ${salesReturns}`,
      `${t('returns.stats.purchase', 'مرتجع شراء')}: ${purchaseReturns}`,
      `${t('returns.stats.amount', 'إجمالي القيمة')}: ${formatCurrency(total)}`
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopyFeedback({ kind: 'success', text: t('returns.copy_summary_success', 'تم نسخ ملخص المرتجعات.') });
    } catch {
      setCopyFeedback({ kind: 'error', text: t('returns.copy_summary_error', 'تعذر نسخ ملخص المرتجعات.') });
    }
  };

  const copySelectedReturn = async () => {
    if (!selectedReturn || typeof navigator === 'undefined' || !navigator.clipboard) return;
    const lines = [
      `${t('returns.col_doc_no', 'المستند')}: ${selectedReturn.docNo || selectedReturn.id}`,
      `${t('returns.col_type', 'النوع')}: ${returnTypeLabel(selectedReturn, t)}`,
      `${t('returns.col_product', 'الصنف')}: ${selectedReturn.productName || '—'}`,
      `${t('returns.col_qty', 'الكمية')}: ${selectedReturn.qty || 0}`,
      `${t('returns.col_total', 'الإجمالي')}: ${formatCurrency(Number(selectedReturn.total || 0))}`,
      `${t('returns.col_date', 'التاريخ')}: ${formatDate(getReturnDateValue(selectedReturn))}`,
      `${t('returns.col_note', 'الملاحظات')}: ${selectedReturn.note || '—'}`
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopyFeedback({ kind: 'success', text: t('returns.copy_selected_success', 'تم نسخ تفاصيل المرتجع المحدد.') });
    } catch {
      setCopyFeedback({ kind: 'error', text: t('returns.copy_selected_error', 'تعذر نسخ تفاصيل المرتجع المحدد.') });
    }
  };

  const printReturns = async () => {
    const payload = await returnsApi.listAll(buildReturnRegisterExportQuery({ search, filter: viewFilter, employee: employeeFilter }));
    printReturnsRegister(payload.returns || [], { totalItems: payload.summary?.totalItems, totalAmount: sumActualReturnRefunds(payload.returns || []) });
  };

  const handleRegisterSearchChange = (value: string) => {
    setSearch(value);
    setPage(1);
  };

  const handleFilterChange = (value: 'all' | 'sales' | 'purchase' | 'today') => {
    setViewFilter(value);
    setPage(1);
  };

  const stats = [
    { key: 'total', label: t('returns.stats.total', 'إجمالي المرتجعات'), value: summary?.totalItems || 0 },
    { key: 'sales', label: t('returns.stats.sales', 'مرتجع بيع'), value: salesReturns },
    { key: 'purchase', label: t('returns.stats.purchase', 'مرتجع شراء'), value: purchaseReturns },
    { key: 'amount', label: t('returns.stats.amount', 'إجمالي القيمة'), value: formatCurrency(total) },
  ] as const;

  const anomalySummary = useMemo(() => {
    return detectReturnsAnomalies(radarRows, salesQuery.data || []);
  }, [radarRows, salesQuery.data]);

  return (
    <div className="page-stack page-shell returns-workspace" dir={i18n.dir()}>
      <main className="document-prototype-column" style={{ paddingBottom: '32px' }}>
        <ReturnsWorkspaceHeader
          totalItems={summary?.totalItems || 0}
          salesReturns={salesReturns}
          purchaseReturns={purchaseReturns}
          copyFeedback={copyFeedback}
          onReset={resetReturnsView}
          onCopySummary={copyReturnsSummary}
          onExportCsv={() => exportReturnsCsv({ search, filter: viewFilter, employee: employeeFilter })}
          onPrint={printReturns}
          onOpenCreate={() => setIsCreateOpen(true)}
        />

        {/* Workspace Mode Switcher */}
        <div className="filter-chip-row" style={{ marginBottom: '14px' }}>
          <Button
            variant={activeTab === 'register' ? 'primary' : 'secondary'}
            onClick={() => setActiveTab('register')}
          >
            {t('returns.tabs.register', 'سجل المرتجعات')} ({summary?.totalItems || rows.length})
          </Button>
          <Button
            variant={activeTab === 'radar' ? 'primary' : 'secondary'}
            onClick={() => setActiveTab('radar')}
          >
            {t('returns.tabs.radar', 'رقابة وتدقيق الشبهات')}
            {radarQuery.isSuccess && anomalySummary.totalSuspectReturnsCount > 0 ? ` (${anomalySummary.totalSuspectReturnsCount})` : ''}
          </Button>
        </div>

        {activeTab === 'register' ? (
          <>
            <StatsGrid items={stats} className="stats-grid compact-grid grid-cols-4" />

            <ReturnsRegisterCard
              search={search}
              viewFilter={viewFilter}
              page={page}
              pageSize={pageSize}
              rows={rows}
              totalItems={summary?.totalItems || rows.length}
              selectedReturnId={selectedReturnId}
              isLoading={query.isLoading}
              onSearchChange={handleRegisterSearchChange}
              onReset={resetReturnsView}
              onFilterChange={handleFilterChange}
              employeeFilter={employeeFilter}
              onEmployeeFilterChange={(value) => { setEmployeeFilter(value); setPage(1); }}
              onSelectReturn={(id) => setSelectedReturnId(id)}
              onPrintReturn={(row) => printReturnRecord(row, settingsQuery.data)}
              onPageChange={setPage}
              onPageSizeChange={setPageSize}
            />
          </>
        ) : (
          radarQuery.isLoading ? (
            <div role="status" className="surface-note">جارٍ تحميل سجل مرتجعات البيع الكامل للتحليل الرقابي...</div>
          ) : radarQuery.isError ? (
            <div role="alert" className="surface-note">
              تعذر تحميل سجل المرتجعات الكامل. لن نعرض نتائج رقابة ناقصة.
              <Button variant="secondary" onClick={() => void radarQuery.refetch()}>إعادة المحاولة</Button>
            </div>
          ) : (
            <ReturnsAnomalyRadarCard
              returns={radarRows}
              sales={salesQuery.data || []}
              onSelectReturn={(id) => setSelectedReturnId(id)}
            />
          )
        )}

        {/* Premium Modal for Creating Return */}
        <ReturnsCreateModal
          isOpen={isCreateOpen}
          invoiceSearch={invoiceSearch}
          onInvoiceSearchChange={setInvoiceSearch}
          invoiceSearchLoading={invoiceSearchQuery.isFetching}
          onClose={() => {
            if (returnAttempt.current) {
              toast.warning('لا تغلق طلب مرتجع لم تُؤكّد نتيجته؛ أعد المحاولة بنفس المفتاح');
              return;
            }
            setIsCreateOpen(false);
          }}
          form={form}
          invoiceRows={invoiceRows}
          selectedInvoice={selectedInvoice}
          invoiceItems={invoiceItems}
          selectedItems={selectedItems}
          selectedSerials={selectedSerials}
          selectedItemsCount={selectedItemsCount}
          selectedQtyTotal={selectedQtyTotal}
          expectedReturnValue={expectedReturnValue}
          reliefPreview={reliefPreview}
          discountMode={discountMode}
          onDiscountModeChange={(mode) => { if (!returnAttempt.current) setDiscountMode(mode); }}
          originalGoodsTotal={reliefPreview?.originalGoodsTotal}
          goodwillRefundAmount={goodwillRefundAmount}
          goodwillReason={goodwillReason}
          onGoodwillRefundAmountChange={(value) => { if (!returnAttempt.current) setGoodwillRefundAmount(value); }}
          onGoodwillReasonChange={(value) => { if (!returnAttempt.current) setGoodwillReason(value); }}
          isAdminRole={isAdminRole}
          isReliefPreviewLoading={isReliefPreviewLoading}
          isReliefPreviewError={isReliefPreviewError}
          reliefPreviewError={reliefPreviewError}
          onRetryReliefPreview={() => void reliefPreviewQuery.refetch()}
          canUseCreditSettlement={canUseCreditSettlement}
          settlementNeedsRefundMethod={settlementNeedsRefundMethod}
          isBusy={createMutation.isPending}
          isError={createMutation.isError}
          isSuccess={createMutation.isSuccess}
          error={createMutation.error}
          onFormChange={updateForm}
          onResetForm={resetReturnForm}
          onToggleItem={toggleItem}
          onSetItemQty={setItemQty}
          onSetSerials={(itemId, value) => { if (!returnAttempt.current) setSelectedSerials((current) => ({ ...current, [itemId]: value })); }}
          returnReason={returnReason}
          onReturnReasonChange={setReturnReason}
          managerPin={managerPin}
          onManagerPinChange={setManagerPin}
          needsManagerApproval={needsManagerApprovalForReturn}
          managerPinHint={needsManagerApprovalForGoodwill ? t('returns.manager_pin_hint_goodwill', 'الزيادة عن المبلغ المحسوب تتطلب رمز المدير لإتمام المرتجع.') : needsManagerApprovalForReturn ? t('returns.manager_pin_hint', 'المرتجع النقدي الكبير يتطلب اعتماد المشرف أو إدخال رمز المدير لإتمام المرتجع.') : undefined}
          onSubmitReturn={({ reason, managerPin: pin }) => {
            // T11-C: never confirm on an unverified refund — the preview must have loaded successfully
            if (isReliefPreviewError || isReliefPreviewLoading) return;
            if (!returnAttempt.current && !returnQuantitiesValid && !returnOutcomeUncertain) {
              toast.warning('راجع كميات المرتجع بعد تحديث بيانات الفاتورة قبل الاعتماد');
              return;
            }
            lastReturnSubmit.current = { reason, managerPin: pin };
            void createMutation.mutate({ reason, managerPin: pin });
          }}
          isLegacyReconciliationError={isLegacyReconciliationError}
          onReconcileLegacy={() => void handleReconcileLegacy()}
          isReconcilingLegacy={isReconcilingLegacy}
          returnedQtyByLine={returnedQtyByLine}
          blockedProductIds={blockedProductIds}
          returnHistoryReady={returnHistoryReady}
          returnQuantitiesValid={returnQuantitiesValid}
          canRetryUnresolved={returnOutcomeUncertain}
        />

        {/* Modal for Viewing Return Details */}
        <DialogShell
          open={Boolean(selectedReturnId && selectedReturn)}
          onClose={() => setSelectedReturnId('')}
          width="min(640px, 95vw)"
          ariaLabel={t('returns.details_title', 'تفاصيل المرتجع')}
          showCloseButton={true}
        >
          <div className="dialog-card">
            <ReturnsSelectedReturnCard
              selectedReturn={selectedReturn}
              onPrint={() => selectedReturn ? printReturnRecord(selectedReturn, settingsQuery.data) : undefined}
              onCopy={() => void copySelectedReturn()}
            />
          </div>
        </DialogShell>
      </main>
    </div>
  );
}
