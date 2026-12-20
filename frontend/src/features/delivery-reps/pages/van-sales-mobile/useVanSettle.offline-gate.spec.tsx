/*
 * P1-48 (Pack 1): the settlement outbox gate failed OPEN — when
 * reading/checking the offline queue threw, the catch only logged
 * a warning and settlement proceeded, so a trip could settle while
 * unsynced sales/collections sat unverified on the phone. The gate
 * now fails closed: clear Arabic error, settlement stopped, and
 * the rep can retry by tapping settle again.
 *
 * WHAT IS DRIVEN (real useVanSettle + SettleTab, mocked outbox /
 * sync engine / settle API, same harness shape as
 * VanFailedOutboxAndSettlementGate.spec.tsx):
 * - Case 1: getPendingOutbox rejects -> error alert, settle API
 *   and sync never called.
 * - Case 2: getFailedOutbox rejects -> same block.
 * - Case 3: a pending op exists but syncAll rejects -> same block,
 *   settle API never called.
 * - Case 4 (retry affordance): after the case-1 failure, tapping
 *   settle again with a healthy empty outbox settles normally.
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createTestQueryClient } from '@/test/test-query-client';
import type { VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import type { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import {
  SettleTab,
  useVanSettle,
  type UseVanSettleDeps,
} from '@/features/delivery-reps/pages/van-sales-mobile/useVanSettle';

const { mockGetPendingOutbox, mockGetFailedOutbox, mockSyncAll, mockSettleTrip, mockGetTripDueByDay } =
  vi.hoisted(() => ({
    mockGetPendingOutbox: vi.fn(),
    mockGetFailedOutbox: vi.fn(),
    mockSyncAll: vi.fn(),
    mockSettleTrip: vi.fn(),
    mockGetTripDueByDay: vi.fn(),
  }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/features/delivery-reps/offline/van-sales-offline.db', () => ({
  vanOfflineDb: {
    getPendingOutbox: mockGetPendingOutbox,
    getFailedOutbox: mockGetFailedOutbox,
  },
}));

vi.mock('@/features/delivery-reps/offline/van-sync.engine', () => ({
  vanSyncEngine: {
    syncAll: mockSyncAll,
    startAutoSyncListener: vi.fn(() => () => {}),
  },
}));

vi.mock('@/features/delivery-reps/api/van-sales.api', () => ({
  vanSalesApi: {
    settleTrip: mockSettleTrip,
    getTripDueByDay: mockGetTripDueByDay,
  },
}));

vi.mock('@/features/delivery-reps/components/VanSettleTab', () => ({
  VanSettleTab: ({ onSubmitSettle }: { onSubmitSettle: () => void }) => (
    <button type="button" onClick={() => onSubmitSettle()}>
      تصفية الرحلة
    </button>
  ),
}));

function SettleHarness({ showAlert }: { showAlert: Mock<UseVanSettleDeps['showAlert']> }) {
  const queryClient = createTestQueryClient();
  const data = {
    hasActiveTrip: true,
    isBlindSettlement: false,
    trip: {
      id: 77,
      cashCollected: 0,
      expectedCashToRemit: 0,
      salesAmount: 0,
      creditSales: 0,
      returnsAmount: 0,
      cashRefunds: 0,
    },
    inventory: [],
    sales: [],
    collections: [],
    returns: [],
  } as unknown as VanActiveTripResponse;

  function Inner() {
    const settle = useVanSettle({
      session: { token: 'tok', rep: { id: 5, name: 'مندوب 1' } as unknown as DriverPortalUser },
      queryClient,
      showAlert,
      data,
      setActiveTab: vi.fn(),
      handleEndVisit: vi.fn(),
    });
    return (
      <SettleTab
        settle={settle}
        data={data}
        tripExpensesList={[]}
        tripPackagingList={[]}
        activeVisit={null}
        showAlert={showAlert}
      />
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <Inner />
    </QueryClientProvider>
  );
}

const GATE_ERROR = 'تعذر التحقق من العمليات المعلقة على الهاتف، فلم يتم إتمام التسوية';

describe('P1-48 settlement gate fails closed on offline-queue read failure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetTripDueByDay.mockResolvedValue({ ok: true, days: [], totalDue: 0 });
    mockSettleTrip.mockResolvedValue({
      ok: true,
      tripId: 77,
      status: 'settled',
      expectedCash: 0,
      countedCash: 0,
      variance: 0,
      unloadedItemsCount: 0,
    });
    mockSyncAll.mockResolvedValue({ syncedCount: 0, failedCount: 0, quarantinedCount: 0, totalPending: 0, errors: [] });
  });

  it('case 1: getPendingOutbox rejects -> error shown, settle API not called', async () => {
    mockGetPendingOutbox.mockRejectedValue(new Error('IndexedDB unavailable'));
    mockGetFailedOutbox.mockResolvedValue([]);
    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('error', expect.stringContaining(GATE_ERROR));
    });
    expect(mockSettleTrip).not.toHaveBeenCalled();
    expect(mockSyncAll).not.toHaveBeenCalled();
  });

  it('case 2: getFailedOutbox rejects -> error shown, settle API not called', async () => {
    mockGetPendingOutbox.mockResolvedValue([]);
    mockGetFailedOutbox.mockRejectedValue(new Error('IndexedDB unavailable'));
    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('error', expect.stringContaining(GATE_ERROR));
    });
    expect(mockSettleTrip).not.toHaveBeenCalled();
  });

  it('case 3: syncAll rejects while checking pending ops -> error shown, settle API not called', async () => {
    mockGetPendingOutbox.mockResolvedValue([{ clientTxId: 'tx-1', type: 'sale', status: 'pending' }]);
    mockGetFailedOutbox.mockResolvedValue([]);
    mockSyncAll.mockRejectedValue(new Error('sync engine down'));
    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('error', expect.stringContaining(GATE_ERROR));
    });
    expect(mockSyncAll).toHaveBeenCalledTimes(1);
    expect(mockSettleTrip).not.toHaveBeenCalled();
  });

  it('case 5: settle network failure shows the Arabic offline message, never "Failed to fetch"', async () => {
    mockGetPendingOutbox.mockResolvedValue([]);
    mockGetFailedOutbox.mockResolvedValue([]);
    mockSettleTrip.mockRejectedValue(new TypeError('Failed to fetch'));
    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith(
        'error',
        'التصفية تتطلب اتصالاً بالإنترنت — تحقّق من الشبكة وأعد المحاولة',
      );
    });
    expect(showAlert).not.toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Failed to fetch'),
    );
  });

  it('case 6: a non-network settle refusal keeps its server message', async () => {
    mockGetPendingOutbox.mockResolvedValue([]);
    mockGetFailedOutbox.mockResolvedValue([]);
    mockSettleTrip.mockRejectedValue(
      Object.assign(new Error('لا يمكن التصفية قبل اعتماد العجز'), { status: 422 }),
    );
    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('error', 'لا يمكن التصفية قبل اعتماد العجز');
    });
  });

  it('case 4: retry after the failure settles once the outbox reads clean', async () => {
    mockGetPendingOutbox.mockRejectedValueOnce(new Error('IndexedDB unavailable')).mockResolvedValue([]);
    mockGetFailedOutbox.mockResolvedValue([]);
    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));
    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('error', expect.stringContaining(GATE_ERROR));
    });
    expect(mockSettleTrip).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));
    await waitFor(() => {
      expect(mockSettleTrip).toHaveBeenCalledTimes(1);
    });
  });
});
