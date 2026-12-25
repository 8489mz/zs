import { useState } from 'react';
import {
  evaluateDrawerPayoutGuard,
  useOwnOpenShiftDrawer,
  type OwnOpenShiftDrawerState,
  type SupplierCashSource,
} from '@/shared/hooks/useOwnOpenShiftDrawer';

export interface CashPayoutSourceState {
  cashSource: SupplierCashSource;
  /** What to send: undefined while the shift is still loading and nothing was picked, so the server decides. */
  submittedCashSource: SupplierCashSource | undefined;
  setCashSource: (value: SupplierCashSource | null) => void;
  drawer: OwnOpenShiftDrawerState;
  canUseMainTreasury: boolean;
  guard: ReturnType<typeof evaluateDrawerPayoutGuard>;
}

/**
 * Where a document's cash is paid from (INV-DRAWER-DOCUMENT-CASH-LINK).
 * Until the user picks one, it follows the server rule: own open shift ->
 * drawer, otherwise main treasury for roles allowed to use it. Cashiers
 * may only pay from their own drawer.
 */
export function useCashPayoutSource(enabled: boolean, amount: number): CashPayoutSourceState {
  const drawer = useOwnOpenShiftDrawer(enabled);
  const [picked, setPicked] = useState<SupplierCashSource | null>(null);
  const canUseMainTreasury = drawer.canShowBalance;
  const automatic: SupplierCashSource = drawer.hasOpenShift || !canUseMainTreasury ? 'cash_drawer' : 'main_treasury';
  const cashSource = picked ?? automatic;

  const submittedCashSource = picked ?? (drawer.isLoading ? undefined : automatic);

  const guard = evaluateDrawerPayoutGuard({
    paymentChannel: enabled ? 'cash' : 'none',
    cashSource,
    amount,
    hasOpenShift: drawer.hasOpenShift,
    availableCash: drawer.availableCash,
    canShowBalance: drawer.canShowBalance,
    isLoading: drawer.isLoading,
  });

  return { cashSource, submittedCashSource, setCashSource: setPicked, drawer, canUseMainTreasury, guard };
}
