/*
 * Stable clientTxId on gateway retry (week-1 van pack follow-up):
 * a 502/503/504 can mean the server COMMITTED the sale/collection
 * but the gateway lost the response. The old submit minted a fresh
 * clientTxId on every tap, so the rep's retry issued a second
 * invoice / collected twice. useVanSale and useVanCollection now
 * hold the id in useStableIdempotencyKey (the useVanSettle pattern):
 * - retry of the same basket/amount after 502, 503 or 504 reuses
 *   the exact clientTxId (backend deduplicates);
 * - the id resets only after success, or when the basket (sale) /
 *   amount (collection) changes.
 *
 * WHAT IS DRIVEN: the real useVanSale + useVanCollection hooks with
 * a mocked van API; the payload clientTxId of every attempt is
 * asserted. The offline fallback is not driven here (covered by
 * van-week1-lock.spec.ts).
 */
import { act, renderHook } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestQueryClient } from '@/test/test-query-client';
import { useVanSale } from '@/features/delivery-reps/pages/van-sales-mobile/useVanSale';
import { useVanCollection } from '@/features/delivery-reps/pages/van-sales-mobile/useVanCollection';

const { mockExecuteSale, mockRecordCollection } = vi.hoisted(() => ({
  mockExecuteSale: vi.fn(),
  mockRecordCollection: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/features/delivery-reps/api/van-sales.api', () => ({
  vanSalesApi: {
    executeSale: mockExecuteSale,
    recordCollection: mockRecordCollection,
  },
}));

vi.mock('@/features/delivery-reps/offline/van-sales-offline.db', () => ({
  vanOfflineDb: {
    getPendingCount: vi.fn().mockResolvedValue(0),
    recordOfflineSale: vi.fn(),
    recordOfflineCollection: vi.fn(),
    saveSnapshot: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/features/delivery-reps/offline/van-offline-serializers', () => ({
  assertNoSupervisorPinForOffline: vi.fn(),
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

// The tab/modal components are not rendered by the hooks under test.
vi.mock('@/features/delivery-reps/components/VanSaleTab', () => ({ VanSaleTab: () => null }));
vi.mock('@/features/delivery-reps/components/VanPreSalesTab', () => ({ VanPreSalesTab: () => null }));
vi.mock('@/features/delivery-reps/components/VanSalesHistoryTab', () => ({
  VanSalesHistoryTab: () => null,
}));
vi.mock('@/features/delivery-reps/components/VanSaleCheckoutModal', () => ({
  VanSaleCheckoutModal: () => null,
}));
vi.mock('@/features/delivery-reps/components/VanSalesReceiptModal', () => ({
  VanSalesReceiptModal: () => null,
}));
vi.mock('@/features/delivery-reps/components/VanCollectionTab', () => ({
  VanCollectionTab: () => null,
}));
vi.mock('@/features/delivery-reps/components/VanCollectionReceiptModal', () => ({
  VanCollectionReceiptModal: () => null,
}));

const data = {
  hasActiveTrip: true,
  trip: { id: 7, repName: 'مندوب 1' },
  inventory: [],
  customers: [{ id: 3, name: 'عميل 1', balance: 1000 }],
  sales: [],
  collections: [],
  returns: [],
} as any;

const session = { token: 'tok', rep: { id: 5, name: 'مندوب 1' } } as any;

function renderVanHooks() {
  const queryClient = createTestQueryClient();
  const showAlert = vi.fn();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(
    () => ({
      sale: useVanSale({
        session,
        queryClient,
        setPendingSyncCount: vi.fn(),
        showAlert,
        data,
        itinerary: [],
        activeVisit: null,
        handleEndVisit: vi.fn(),
      }),
      collection: useVanCollection({
        session,
        queryClient,
        setPendingSyncCount: vi.fn(),
        showAlert,
        data,
        allAvailableCustomers: data.customers,
        activeVisit: null,
      }),
    }),
    { wrapper },
  );
}

const salePayload = (qty = 2) => ({
  tripId: 7,
  customerId: 3,
  paymentMethod: 'cash',
  paidAmount: qty * 50,
  subtotal: qty * 50,
  discount: 0,
  items: [{ productId: 1, qty, unitPrice: 50 }],
});

const collectionPayload = (amount = 200) => ({
  tripId: 7,
  customerId: 3,
  amount,
  paymentMethod: 'cash',
});

const gatewayError = (status: number) =>
  Object.assign(new Error(`gateway ${status}`), { status });

describe('stable clientTxId on 502/503/504 retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteSale.mockResolvedValue({
      ok: true,
      docNo: 'VAN-1',
      total: 100,
      cashPaid: 100,
      creditOwed: 0,
    });
    mockRecordCollection.mockResolvedValue({
      ok: true,
      receiptNo: 'REC-1',
      amount: 200,
      customerName: 'عميل 1',
      newBalance: 800,
    });
  });

  it.each([502, 503, 504])(
    'sale: retry after %i reuses the same clientTxId',
    async (status) => {
      mockExecuteSale.mockRejectedValueOnce(gatewayError(status));
      const { result } = renderVanHooks();

      await act(async () => {
        await expect(
          result.current.sale.executeSaleMutation.mutateAsync(salePayload()),
        ).rejects.toMatchObject({ status });
      });
      await act(async () => {
        await result.current.sale.executeSaleMutation.mutateAsync(salePayload());
      });

      expect(mockExecuteSale).toHaveBeenCalledTimes(2);
      const [first, retry] = mockExecuteSale.mock.calls.map((c) => c[0].clientTxId);
      expect(first).toBeTruthy();
      expect(retry).toBe(first);
    },
  );

  it.each([502, 503, 504])(
    'collection: retry after %i reuses the same clientTxId',
    async (status) => {
      mockRecordCollection.mockRejectedValueOnce(gatewayError(status));
      const { result } = renderVanHooks();

      await act(async () => {
        await expect(
          result.current.collection.recordCollectionMutation.mutateAsync(collectionPayload()),
        ).rejects.toMatchObject({ status });
      });
      await act(async () => {
        await result.current.collection.recordCollectionMutation.mutateAsync(collectionPayload());
      });

      expect(mockRecordCollection).toHaveBeenCalledTimes(2);
      const [first, retry] = mockRecordCollection.mock.calls.map((c) => c[0].clientTxId);
      expect(first).toBeTruthy();
      expect(retry).toBe(first);
    },
  );

  it('sale: id resets after success and on basket change, not before', async () => {
    const { result } = renderVanHooks();

    // 502 holds the id; changing the basket mints a new one.
    mockExecuteSale.mockRejectedValueOnce(gatewayError(502));
    await act(async () => {
      await expect(
        result.current.sale.executeSaleMutation.mutateAsync(salePayload(2)),
      ).rejects.toMatchObject({ status: 502 });
    });
    await act(async () => {
      await result.current.sale.executeSaleMutation.mutateAsync(salePayload(3));
    });
    const [held, basketChanged] = mockExecuteSale.mock.calls.map((c) => c[0].clientTxId);
    expect(basketChanged).not.toBe(held);

    // Success cleared the id: the identical basket again is a new sale.
    await act(async () => {
      await result.current.sale.executeSaleMutation.mutateAsync(salePayload(3));
    });
    const afterSuccess = mockExecuteSale.mock.calls[2][0].clientTxId;
    expect(afterSuccess).not.toBe(basketChanged);
  });

  it('collection: id resets after success and on amount change, not before', async () => {
    const { result } = renderVanHooks();

    mockRecordCollection.mockRejectedValueOnce(gatewayError(504));
    await act(async () => {
      await expect(
        result.current.collection.recordCollectionMutation.mutateAsync(collectionPayload(200)),
      ).rejects.toMatchObject({ status: 504 });
    });
    await act(async () => {
      await result.current.collection.recordCollectionMutation.mutateAsync(collectionPayload(300));
    });
    const [held, amountChanged] = mockRecordCollection.mock.calls.map((c) => c[0].clientTxId);
    expect(amountChanged).not.toBe(held);

    await act(async () => {
      await result.current.collection.recordCollectionMutation.mutateAsync(collectionPayload(300));
    });
    const afterSuccess = mockRecordCollection.mock.calls[2][0].clientTxId;
    expect(afterSuccess).not.toBe(amountChanged);
  });
});
