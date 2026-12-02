import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { formatCurrency } from '@/lib/format';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits, roundMoneyValue } from '@/shared/utils/money';
import { useCashierShifts } from '@/features/cash-drawer/hooks/useCashierShifts';
import { useCashDrawerCatalog } from '@/features/cash-drawer/hooks/useCashDrawerCatalog';
import { useCashDrawerMutations } from '@/features/cash-drawer/hooks/useCashDrawerMutations';
import { useCashDrawerPageActions } from '@/features/cash-drawer/hooks/useCashDrawerPageActions';
import { useAuthStore } from '@/stores/auth-store';
import { toast } from '@/shared/components/system-alert';
import type { CashierShift, ShiftMovementItem } from '@/types/domain';

export interface OpenShiftValues {
  openingCash: number;
  note: string;
  branchId: string;
  locationId: string;
  password?: string;
}

export interface MovementValues {
  shiftId: string;
  type: 'cash_in' | 'cash_out' | 'safe_drop' | 'safe_replenishment' | 'drawer_transfer';
  amount: number;
  note: string;
  /** Caller-named counterpart cash/bank account for safe_drop / safe_replenishment. */
  counterpartAccountId?: string;
  /** Target open shift id (same branch) for direct drawer_transfer. */
  targetShiftId?: string;
  managerPin?: string;
}

export interface CloseShiftValues {
  shiftId: string;
  countedCash: number;
  cardDeclaredTotal: number;
  cardOperationCount: number;
  walletDeclaredTotal: number;
  walletOperationCount: number;
  instapayDeclaredTotal: number;
  instapayOperationCount: number;
  cardDetails: Array<{ amount?: number; reference?: string }>;
  walletDetails: Array<{ amount?: number; reference?: string }>;
  instapayDetails: Array<{ amount?: number; reference?: string }>;
  note: string;
  managerPin?: string;
  /**
   * INV-SECOND-MANAGER-PASSWORD-REMOVED: no second-manager password
   * is collected any more — the open-tables override needs a
   * >=10-char reason only. The reason may also live in the
   * closing note (note) — the server falls back to it.
   */
  openTablesOverrideReason?: string;
  /** INV-SHIFT-CLOSE-SAFE-SWEEP: optional end-of-shift sweep from drawer (1110) to Safe (1111). */
  sweepToSafe?: boolean;
  retainedDrawerCash?: number;
  safeSweepAccountId?: string;
}

export type CashDrawerConfirmAction =
  | { kind: 'movement'; values: MovementValues }
  | { kind: 'close-shift'; values: CloseShiftValues };

export function useCashDrawerPageController() {
  const currentUser = useAuthStore((state) => state.user);
  const userRole = String(currentUser?.role || '').trim();
  const isBlindCloseUser = userRole === 'cashier';
  const isManagerReviewer = ['admin', 'super_admin', 'manager'].includes(userRole);
  const canViewSensitiveTotals = !isBlindCloseUser;

  const [search, setSearch] = useState('');
  const [shiftFilter, setShiftFilter] = useState<'all' | 'open' | 'closed' | 'pending_review' | 'variance' | 'today'>('all');
  const [copyFeedback, setCopyFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [shiftPage, setShiftPage] = useState(1);
  const [shiftPageSize, setShiftPageSize] = useState(20);
  const [confirmAction, setConfirmAction] = useState<CashDrawerConfirmAction | null>(null);
  const [reviewTargetShift, setReviewTargetShift] = useState<CashierShift | null>(null);
  const [reviewManagerNote, setReviewManagerNote] = useState('');
  const [reverseTarget, setReverseTarget] = useState<{ shiftId: string; item: ShiftMovementItem } | null>(null);
  const [reverseReason, setReverseReason] = useState('');

  const query = useCashierShifts({ page: shiftPage, pageSize: shiftPageSize, search, filter: shiftFilter });
  const openShiftOptionsQuery = useCashierShifts({ page: 1, pageSize: 100, filter: 'open' });
  const { branches, locations } = useCashDrawerCatalog();
  const rows = query.data?.rows || [];
  const pagination = query.data?.pagination;
  const summary = query.data?.summary || { totalItems: 0, openShiftCount: 0, pendingReviewCount: 0, openShiftDocNo: '', totalVariance: 0 };

  const openForm = useForm<OpenShiftValues>({ defaultValues: { openingCash: 0, note: '', branchId: '', locationId: '', password: '' } });
  const movementForm = useForm<MovementValues>({ defaultValues: { shiftId: '', type: 'safe_replenishment', amount: 0, note: '', counterpartAccountId: '', targetShiftId: '', managerPin: '' } });
  const closeForm = useForm<CloseShiftValues>({
    defaultValues: {
      shiftId: '',
      countedCash: undefined as unknown as number,
      cardDeclaredTotal: undefined as unknown as number,
      cardOperationCount: 0,
      walletDeclaredTotal: undefined as unknown as number,
      walletOperationCount: 0,
      instapayDeclaredTotal: undefined as unknown as number,
      instapayOperationCount: 0,
      cardDetails: [],
      walletDetails: [],
      instapayDetails: [],
      note: '',
      managerPin: '',
      openTablesOverrideReason: '',
      sweepToSafe: false,
      retainedDrawerCash: 0,
      safeSweepAccountId: '',
    },
  });

  const { openMutation, movementMutation, closeMutation, reviewMutation, reverseMovementMutation } = useCashDrawerMutations({
    onOpenSuccess: () => {
      const defaultBranch = (currentUser?.defaultBranchId && branches.find(b => String(b.id) === String(currentUser.defaultBranchId)))
        || branches.find(b => b.name.includes('الرئيسي') || b.name.toLowerCase().includes('main'))
        || branches[0];
      const branchId = defaultBranch?.id || '';
      const branchLocations = locations.filter(l => !l.branchId || String(l.branchId) === String(branchId));
      const defaultLocation = (defaultBranch?.defaultStockLocationId && locations.find(l => String(l.id) === String(defaultBranch.defaultStockLocationId)))
        || branchLocations.find(l => l.name.includes('الرئيسي') || l.name.toLowerCase().includes('main'))
        || branchLocations[0]
        || locations[0];
      openForm.reset({
        openingCash: 0,
        note: '',
        branchId,
        locationId: defaultLocation?.id || '',
        password: '',
      });
    },
    onMovementSuccess: () => movementForm.reset({ shiftId: '', type: 'safe_replenishment', amount: 0, note: '', counterpartAccountId: '', targetShiftId: '', managerPin: '' }),
    onCloseSuccess: () => closeForm.reset({
      shiftId: '',
      countedCash: undefined as unknown as number,
      cardDeclaredTotal: undefined as unknown as number,
      cardOperationCount: 0,
      walletDeclaredTotal: undefined as unknown as number,
      walletOperationCount: 0,
      instapayDeclaredTotal: undefined as unknown as number,
      instapayOperationCount: 0,
      cardDetails: [],
      walletDetails: [],
      instapayDetails: [],
      note: '',
      managerPin: '',
      openTablesOverrideReason: '',
      sweepToSafe: false,
      retainedDrawerCash: 0,
      safeSweepAccountId: '',
    }),
    onReviewSuccess: () => {
      setReviewManagerNote('');
      setReviewTargetShift(null);
    },
  });

  useEffect(() => {
    if (branches.length === 0 && locations.length === 0) return;
    const currentBranchId = openForm.getValues('branchId');
    const defaultBranch = (currentUser?.defaultBranchId && branches.find(b => String(b.id) === String(currentUser.defaultBranchId)))
      || branches.find(b => b.name.includes('الرئيسي') || b.name.toLowerCase().includes('main'))
      || branches[0];
    const resolvedBranchId = currentBranchId || defaultBranch?.id || '';

    if (!currentBranchId && resolvedBranchId) {
      openForm.setValue('branchId', resolvedBranchId);
    }

    const currentLocationId = openForm.getValues('locationId');
    const branchLocations = locations.filter(l => !l.branchId || String(l.branchId) === String(resolvedBranchId));
    const defaultLocation = (defaultBranch?.defaultStockLocationId && locations.find(l => String(l.id) === String(defaultBranch.defaultStockLocationId)))
      || branchLocations.find(l => l.name.includes('الرئيسي') || l.name.toLowerCase().includes('main'))
      || branchLocations[0]
      || locations[0];

    if (!currentLocationId && defaultLocation?.id) {
      openForm.setValue('locationId', defaultLocation.id);
    }
  }, [branches, locations, currentUser?.defaultBranchId, openForm]);

  useEffect(() => {
    setShiftPage(1);
  }, [search, shiftFilter]);

  const openOptions = useMemo(() => openShiftOptionsQuery.data?.rows || [], [openShiftOptionsQuery.data?.rows]);

  const myOpenShift = useMemo(() => {
    if (!currentUser) return null;
    const currentId = String(currentUser.id || (currentUser as any).userId || '').trim();
    const currentUsername = String(currentUser.username || '').trim().toLowerCase();
    const currentDisplayName = String(currentUser.displayName || '').trim().toLowerCase();

    return openOptions.find((shift) => {
      const shiftOpenerId = String(shift.openedById || '').trim();
      if (currentId && shiftOpenerId && shiftOpenerId === currentId) return true;
      const shiftOpenerName = String(shift.openedByName || '').trim().toLowerCase();
      if (currentUsername && shiftOpenerName === currentUsername) return true;
      if (currentDisplayName && shiftOpenerName === currentDisplayName) return true;
      return false;
    }) || null;
  }, [openOptions, currentUser]);

  const hasMyOpenShift = Boolean(myOpenShift);
  const isSuperAdminOrManager = ['super_admin', 'admin', 'manager'].includes(userRole);

  const canOpenShift = !hasMyOpenShift;
  const openDisabledHint = hasMyOpenShift ? 'لديك وردية مفتوحة بالفعل، يجب إغلاقها أولاً لفتح وردية جديدة.' : '';

  const canCloseShift = isSuperAdminOrManager ? openOptions.length > 0 : hasMyOpenShift;
  const closeDisabledHint = isSuperAdminOrManager
    ? (openOptions.length === 0 ? 'لا توجد أي ورديات مفتوحة حالياً في النظام لإغلاقها.' : '')
    : (!hasMyOpenShift ? 'لا توجد لديك وردية مفتوحة لإغلاقها.' : '');

  const canRecordMovement = isSuperAdminOrManager ? openOptions.length > 0 : hasMyOpenShift;
  const movementDisabledHint = isSuperAdminOrManager
    ? (openOptions.length === 0 ? 'لا توجد أي ورديات مفتوحة لتسجيل حركة نقدية عليها.' : '')
    : (!hasMyOpenShift ? 'يجب فتح وردية أولاً لتسجيل حركة درج النقدية.' : '');

  useEffect(() => {
    const targetShiftId = myOpenShift?.id || (isSuperAdminOrManager ? openOptions[0]?.id : '');
    if (targetShiftId) {
      movementForm.setValue('shiftId', String(targetShiftId));
      closeForm.setValue('shiftId', String(targetShiftId));
    }
  }, [closeForm, movementForm, openOptions, myOpenShift, isSuperAdminOrManager]);

  const selectedCloseShift = openOptions.find((shift) => String(shift.id) === String(closeForm.watch('shiftId'))) || null;

  useEffect(() => {
    if (selectedCloseShift) {
      const cardCount = Number(selectedCloseShift.cardOperationCount || 0) + Number(selectedCloseShift.customerCollectionsByChannel?.cardCount || 0);
      const walletCount = Number(selectedCloseShift.walletOperationCount || 0) + Number(selectedCloseShift.customerCollectionsByChannel?.walletCount || 0);
      const instapayCount = Number(selectedCloseShift.instapayOperationCount || 0) + Number(selectedCloseShift.customerCollectionsByChannel?.instapayCount || 0);

      closeForm.setValue('cardOperationCount', cardCount, { shouldDirty: false });
      closeForm.setValue('walletOperationCount', walletCount, { shouldDirty: false });
      closeForm.setValue('instapayOperationCount', instapayCount, { shouldDirty: false });
    }
  }, [
    selectedCloseShift?.id,
    selectedCloseShift?.cardOperationCount,
    selectedCloseShift?.walletOperationCount,
    selectedCloseShift?.instapayOperationCount,
    closeForm,
  ]);

  const closeExpectedCash = Number(selectedCloseShift?.expectedCash || 0);
  const closeCountedCash = Number(closeForm.watch('countedCash') || 0);
  // INV-FE1-FRONTEND-BOOK-DIGITS: close variance preview rounds at
  // the tenant's book digits (global system currency).
  const closeVariancePreview = roundMoneyValue(closeCountedCash - closeExpectedCash, currencyMoneyDigits(getGlobalSystemCurrency()));
  const closeNoteValue = String(closeForm.watch('note') || '').trim();

  const openShift = openOptions[0] || (summary.openShiftDocNo ? { docNo: summary.openShiftDocNo } : null);
  const openShiftCount = summary.openShiftCount;
  const pendingReviewCount = Number(summary.pendingReviewCount || 0);
  const totalVariance = Number(summary.totalVariance || 0);

  const { exportShiftRows, printShiftRows } = useCashDrawerPageActions({ search, shiftFilter, totalItems: summary.totalItems, openShiftCount, totalVariance });

  const resetShiftView = () => {
    setSearch('');
    setShiftFilter('all');
    setShiftPage(1);
  };

  const copyShiftSummary = async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    const lines = [
      'ملخص الورديات والدرج النقدي',
      `عدد الورديات المطابقة: ${summary.totalItems}`,
      `الورديات المفتوحة: ${openShiftCount}`,
      `في انتظار مراجعة المدير: ${pendingReviewCount}`,
      `الوردية النشطة: ${openShift?.openedByName || openShift?.docNo || 'لا يوجد'}`,
      `إجمالي الفروقات: ${formatCurrency(totalVariance)}`,
    ];

    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopyFeedback({ kind: 'success', text: 'تم نسخ ملخص الورديات بنجاح.' });
    } catch {
      setCopyFeedback({ kind: 'error', text: 'تعذر نسخ ملخص الورديات.' });
    }
  };

  const buildCloseMutationPayload = (values: CloseShiftValues, managerPinOverride?: string) => {
    const digits = currencyMoneyDigits(getGlobalSystemCurrency());
    const counted = Number(values.countedCash || 0);
    const retained = Number(values.retainedDrawerCash || 0);
    const sweepAmount =
      !isBlindCloseUser && values.sweepToSafe && Number.isFinite(counted) && counted > 0
        ? roundMoneyValue(Math.max(0, counted - (Number.isFinite(retained) && retained >= 0 ? retained : 0)), digits)
        : 0;
    const sweepAccountId = Number(values.safeSweepAccountId || 0);
    return {
      ...values,
      ...(managerPinOverride !== undefined ? { managerPin: managerPinOverride } : {}),
      safeSweepAmount: sweepAmount > 0 ? sweepAmount : undefined,
      safeSweepAccountId: sweepAmount > 0 && sweepAccountId > 0 ? sweepAccountId : undefined,
    };
  };

  const performConfirmedAction = async (managerPin: string) => {
    if (!confirmAction) return;
    try {
      if (confirmAction.kind === 'movement') {
        await movementMutation.mutateAsync({ ...confirmAction.values, managerPin });
        setConfirmAction(null);
        return;
      }
      if (confirmAction.kind === 'close-shift') {
        await closeMutation.mutateAsync(buildCloseMutationPayload(confirmAction.values, managerPin));
        setConfirmAction(null);
      }
    } catch {
      // mutation hooks already expose structured errors in page feedback areas.
    }
  };

  // INV-REST-SAFE-TRANSFER-TYPES: movements post through the
  // confirm dialog, which collects the approval secret the backend
  // requires for every movement (manager PIN for cash_out /
  // safe_drop by non-managers, own password otherwise). The direct
  // mutation path sent managerPin '' and every movement failed
  // server-side (CURRENT_USER_PASSWORD_REQUIRED / MANAGER_PIN_INVALID),
  // so the safe-transfer options would have been dead on arrival.
  // This restores the routing from c1483d61 that 1613c95b dropped
  // when the approval check was (temporarily) removed server-side.
  const handleMovementSubmit = movementForm.handleSubmit((values) => {
    setConfirmAction({ kind: 'movement', values });
  });

  const handleCloseSubmit = closeForm.handleSubmit(async (values) => {
    try {
      await closeMutation.mutateAsync(buildCloseMutationPayload(values));
    } catch {
      // hook exposes error
    }
  });

  const openReviewDialog = (shift: CashierShift) => {
    reviewMutation.reset?.();
    setReviewManagerNote('');
    setReviewTargetShift(shift);
  };

  const closeReviewDialog = () => {
    reviewMutation.reset?.();
    setReviewManagerNote('');
    setReviewTargetShift(null);
  };

  const submitPendingReview = async (
    decision: 'approve' | 'reject' = 'approve',
    sweepOptions?: { safeSweepAmount?: number; safeSweepAccountId?: number },
  ) => {
    if (!reviewTargetShift?.id) return;
    try {
      await reviewMutation.mutateAsync({
        shiftId: String(reviewTargetShift.id),
        decision,
        note: reviewManagerNote,
        ...(decision === 'approve' && Number(sweepOptions?.safeSweepAmount || 0) > 0
          ? {
              safeSweepAmount: Number(sweepOptions?.safeSweepAmount),
              ...(Number(sweepOptions?.safeSweepAccountId || 0) > 0
                ? { safeSweepAccountId: Number(sweepOptions?.safeSweepAccountId) }
                : {}),
            }
          : {}),
      });
    } catch {
      // mutation hook exposes the error state for the dialog.
    }
  };

  const handleReverseMovement = (shiftId: string, item: ShiftMovementItem) => {
    const movementId = Number(item.movementTxnId || 0);
    if (!movementId) return;
    setReverseReason('');
    setReverseTarget({ shiftId, item });
  };

  const closeReverseMovementDialog = () => {
    setReverseTarget(null);
    setReverseReason('');
  };

  const submitReverseMovement = async () => {
    if (!reverseTarget) return;
    const movementId = Number(reverseTarget.item.movementTxnId || 0);
    const trimmed = reverseReason.trim();
    if (!movementId || trimmed.length < 5) return;
    try {
      await reverseMovementMutation.mutateAsync({
        shiftId: reverseTarget.shiftId,
        movementId,
        reason: trimmed,
      });
      toast.success('تم عكس حركة الدرج بقيد محاسبي عكسي وتحديث رصيد الوردية بنجاح');
      closeReverseMovementDialog();
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'تعذر عكس حركة الدرج';
      toast.error(msg);
    }
  };

  const reversingMovementId = reverseMovementMutation.isPending
    ? reverseMovementMutation.variables?.movementId ?? null
    : null;

  return {
    currentUser,
    userRole,
    isBlindCloseUser,
    isManagerReviewer,
    canViewSensitiveTotals,
    search,
    shiftFilter,
    copyFeedback,
    shiftPage,
    shiftPageSize,
    confirmAction,
    query,
    rows,
    pagination,
    summary,
    openForm,
    movementForm,
    closeForm,
    openMutation,
    movementMutation,
    closeMutation,
    reviewMutation,
    reverseMovementMutation,
    reversingMovementId,
    branches,
    locations,
    openOptions,
    myOpenShift,
    hasMyOpenShift,
    canOpenShift,
    canCloseShift,
    canRecordMovement,
    openDisabledHint,
    closeDisabledHint,
    movementDisabledHint,
    closeExpectedCash,
    closeVariancePreview,
    closeNoteValue,
    openShift,
    openShiftCount,
    pendingReviewCount,
    totalVariance,
    reviewTargetShift,
    reviewManagerNote,
    reverseTarget,
    reverseReason,
    setSearch,
    setShiftFilter,
    setShiftPage,
    setShiftPageSize,
    setConfirmAction,
    setReviewManagerNote,
    setReverseReason,
    exportShiftRows,
    printShiftRows,
    resetShiftView,
    copyShiftSummary,
    performConfirmedAction,
    handleMovementSubmit,
    handleCloseSubmit,
    handleReverseMovement,
    closeReverseMovementDialog,
    submitReverseMovement,
    openReviewDialog,
    closeReviewDialog,
    submitPendingReview,
  };
}
