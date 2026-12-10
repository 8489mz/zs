import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createTestQueryClient } from '@/test/test-query-client';
import type { VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import type { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import type { OfflineOutboxItem } from '@/features/delivery-reps/offline/van-offline-outbox';
import { VanFailedOutboxBanner } from '@/features/delivery-reps/components/VanFailedOutboxBanner';
import { useVanShell } from './useVanShell';
import { SettleTab, useVanSettle, type UseVanSettleDeps } from './useVanSettle';

const {
  mockGetPendingOutbox,
  mockGetPendingCount,
  mockGetFailedOutbox,
  mockRetryFailedOutboxItem,
  mockSyncAll,
  mockSettleTrip,
  mockGetTripDueByDay,
} = vi.hoisted(() => ({
  mockGetPendingOutbox: vi.fn(),
  mockGetPendingCount: vi.fn(),
  mockGetFailedOutbox: vi.fn(),
  mockRetryFailedOutboxItem: vi.fn(),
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
    getPendingCount: mockGetPendingCount,
    getFailedOutbox: mockGetFailedOutbox,
    retryFailedOutboxItem: mockRetryFailedOutboxItem,
  },
}));

vi.mock('@/features/delivery-reps/offline/van-sync.engine', () => ({
  vanSyncEngine: {
    syncAll: mockSyncAll,
    startAutoSyncListener: vi.fn(() => () => {}),
  },
}));

vi.mock('@/shared/api/delivery-reps.api', () => ({
  driverPortalApi: {
    getStoredSession: () => ({ token: 'tok', rep: { id: 5, name: 'مندوب 1' } }),
    refreshStoredSession: vi.fn().mockResolvedValue(null),
    logout: vi.fn(),
  },
}));

vi.mock('@/shared/components/system-alert', () => ({
  systemConfirm: vi.fn().mockResolvedValue(false),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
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

function makeFailedSaleItem(overrides?: Partial<OfflineOutboxItem>): OfflineOutboxItem {
  return {
    clientTxId: 'tx-failed-sale-1',
    type: 'sale',
    docNo: 'VAN-261210-0099',
    payload: {
      customerName: 'سوبر ماركت النور',
      total: 450,
    },
    createdAt: '2026-12-10T10:00:00.000Z',
    status: 'failed',
    errorMessage: 'الرصيد غير كافٍ بالمخزن المتحرك',
    lastError: 'الرصيد غير كافٍ بالمخزن المتحرك',
    attempts: 1,
    httpStatus: 409,
    quarantineReason: 'non_retryable_http',
    ...overrides,
  };
}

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

describe('Van Offline Quarantine Settlement Gate & Banner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPendingCount.mockResolvedValue(0);
    mockGetTripDueByDay.mockResolvedValue({ ok: true, days: [], totalDue: 0 });
    mockSettleTrip.mockResolvedValue({ ok: true, tripId: 77, status: 'settled', expectedCash: 0, countedCash: 0, variance: 0, unloadedItemsCount: 0 });
  });

  it('blocks trip settlement when getFailedOutbox() is non-empty even if getPendingOutbox() is completely empty', async () => {
    mockGetPendingOutbox.mockResolvedValue([]);
    mockGetFailedOutbox.mockResolvedValue([makeFailedSaleItem()]);

    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('توجد 1 عملية متعثّرة'),
      );
    });
    expect(mockSettleTrip).not.toHaveBeenCalled();
    expect(mockSyncAll).not.toHaveBeenCalled();
  });

  it('blocks trip settlement if a pending item moves into quarantine during syncAll()', async () => {
    // Before sync: 1 pending, 0 failed. After sync: 0 pending, 1 failed (quarantined).
    mockGetPendingOutbox
      .mockResolvedValueOnce([{ clientTxId: 'tx-pending-1', type: 'collection', status: 'pending' }])
      .mockResolvedValueOnce([]);
    mockGetFailedOutbox
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeFailedSaleItem({ clientTxId: 'tx-pending-1', type: 'collection' })]);
    mockSyncAll.mockResolvedValueOnce({
      syncedCount: 0,
      failedCount: 1,
      quarantinedCount: 1,
      totalPending: 1,
      errors: ['409 conflict'],
    });

    const showAlert = vi.fn<UseVanSettleDeps['showAlert']>();
    render(<SettleHarness showAlert={showAlert} />);

    fireEvent.click(screen.getByRole('button', { name: 'تصفية الرحلة' }));

    await waitFor(() => {
      expect(mockSyncAll).toHaveBeenCalledTimes(1);
      expect(showAlert).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('توجد 1 عملية متعثّرة'),
      );
    });
    expect(mockSettleTrip).not.toHaveBeenCalled();
  });

  it('renders VanFailedOutboxBanner with retry action and strictly zero delete buttons', () => {
    const onRetryItem = vi.fn();
    const item = makeFailedSaleItem();

    render(
      <VanFailedOutboxBanner
        items={[item]}
        isOnline={true}
        retryingTxId={null}
        onRetryItem={onRetryItem}
      />,
    );

    expect(screen.getByText('فاتورة بيع')).toBeTruthy();
    expect(screen.getByText('VAN-261210-0099')).toBeTruthy();
    expect(screen.getByText(/سوبر ماركت النور/)).toBeTruthy();
    expect(screen.getByText('الرصيد غير كافٍ بالمخزن المتحرك')).toBeTruthy();

    // Only a retry button exists — never a delete/discard button for cash operations
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain('إعادة المحاولة');
    expect(screen.queryByRole('button', { name: /حذف|مسح|إزالة|delete|remove/i })).toBeNull();

    fireEvent.click(buttons[0]);
    expect(onRetryItem).toHaveBeenCalledTimes(1);
    expect(onRetryItem).toHaveBeenCalledWith('tx-failed-sale-1');
  });

  it('wires useVanShell failed outbox banner retry to retryFailedOutboxItem + syncAll', async () => {
    const failedItem = makeFailedSaleItem({ clientTxId: 'tx-shell-retry-1', docNo: 'VAN-261210-0100' });
    mockGetFailedOutbox.mockResolvedValueOnce([failedItem]).mockResolvedValueOnce([]);
    mockRetryFailedOutboxItem.mockResolvedValueOnce(true);
    mockSyncAll.mockResolvedValueOnce({
      syncedCount: 1,
      failedCount: 0,
      quarantinedCount: 0,
      totalPending: 1,
      errors: [],
    });

    const queryClient = createTestQueryClient();
    function ShellBannerHarness() {
      const shell = useVanShell();
      return (
        <VanFailedOutboxBanner
          items={shell.failedOutboxItems}
          isOnline={shell.isOnline}
          retryingTxId={shell.retryingTxId}
          onRetryItem={shell.handleRetryFailedOutboxItem}
        />
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <ShellBannerHarness />
      </QueryClientProvider>,
    );

    const retryBtn = await screen.findByRole('button', { name: /إعادة المحاولة/ });
    expect(screen.getByText('VAN-261210-0100')).toBeTruthy();

    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(mockRetryFailedOutboxItem).toHaveBeenCalledWith('tx-shell-retry-1');
      expect(mockSyncAll).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('VAN-261210-0100')).toBeNull();
    });
  });
});
