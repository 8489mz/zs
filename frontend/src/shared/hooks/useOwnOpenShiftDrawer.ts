import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/app/query-keys';
import { cashDrawerApi } from '@/lib/api/cash-drawer';
import { useAuthStore } from '@/stores/auth-store';
import type { CashierShift } from '@/types/domain';

export type SupplierCashSource = 'cash_drawer' | 'main_treasury';

export interface OwnOpenShiftDrawerState {
  ownOpenShift: CashierShift | null;
  hasOpenShift: boolean;
  availableCash: number;
  canShowBalance: boolean;
  shiftDocNo: string;
  isLoading: boolean;
}

export function evaluateDrawerPayoutGuard(params: {
  paymentChannel: string;
  cashSource: SupplierCashSource;
  amount: number;
  hasOpenShift: boolean;
  availableCash: number;
  canShowBalance: boolean;
  isLoading?: boolean;
}): {
  blocked: boolean;
  reason: 'no_open_shift' | 'insufficient_balance' | null;
} {
  if (params.paymentChannel !== 'cash' || params.cashSource !== 'cash_drawer') {
    return { blocked: false, reason: null };
  }
  if (params.isLoading) {
    return { blocked: false, reason: null };
  }
  if (!params.hasOpenShift) {
    return { blocked: true, reason: 'no_open_shift' };
  }
  const amount = Number(params.amount || 0);
  if (params.canShowBalance && Number.isFinite(amount) && amount > 0 && amount > params.availableCash + 0.0001) {
    return { blocked: true, reason: 'insufficient_balance' };
  }
  return { blocked: false, reason: null };
}

/**
 * Fetches the current user's active open POS cashier shift so cash payout
 * forms (suppliers, installments, expenses) can separate "cash_drawer" from
 * "main_treasury" payouts and prevent negative drawer balances
 * (INV-DRAWER-NO-NEGATIVE-OUTFLOW).
 *
 * Blind-close protection: for cashier viewers the server intentionally blinds
 * expectedCash to 0; canShowBalance is false for cashiers so the UI neither
 * discloses nor falsely blocks on the blinded zero, leaving enforcement to the
 * backend transaction check.
 */
export function useOwnOpenShiftDrawer(enabled = true): OwnOpenShiftDrawerState {
  const user = useAuthStore((state) => state.user);
  const canShowBalance = user?.role !== 'cashier';

  const query = useQuery({
    queryKey: [...queryKeys.cashierShifts, 'own-open-drawer'],
    queryFn: () => cashDrawerApi.listPage({ filter: 'open', page: 1, pageSize: 50 }),
    enabled: enabled && Boolean(user?.id),
    staleTime: 10_000,
  });

  const ownOpenShift = useMemo(() => {
    const uid = String(user?.id ?? '');
    if (!uid) return null;
    const rows = query.data?.rows || [];
    return rows.find((shift) => shift.status === 'open' && String(shift.openedById ?? '') === uid) ?? null;
  }, [query.data?.rows, user?.id]);

  const availableCash = ownOpenShift && canShowBalance ? Math.max(0, Number(ownOpenShift.expectedCash || 0)) : 0;

  return {
    ownOpenShift,
    hasOpenShift: Boolean(ownOpenShift),
    availableCash,
    canShowBalance,
    shiftDocNo: ownOpenShift?.docNo || '',
    isLoading: query.isLoading,
  };
}
