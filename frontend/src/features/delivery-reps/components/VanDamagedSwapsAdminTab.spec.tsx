/*
 * New file: frontend/src/features/delivery-reps/components/VanDamagedSwapsAdminTab.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL, admin half):
 * the damaged-swaps review tab must approve/reject through the new
 * admin API, and the decision must invalidate the same three queries
 * the returns tab invalidates — the swaps list, the pending-swaps
 * badge, and ['van-trip-admin-details', tripId], the query behind the
 * open trip-details dialog (VanTripsTab.tsx:46, no refetchInterval).
 * Without the details invalidation the dialog keeps its pre-decision
 * snapshot until a full page reload (the exact P10 returns bug, live
 * trial test10k 2026-11-13).
 *
 * WHAT IS DRIVEN (real admin tab, mocked api): render the swaps tab
 * with one pending swap on trip #10.
 * - Case 1: approve it -> ['van-trip-admin-details', 10] and the
 *   pending-swaps badge key are invalidated.
 * - Case 2: reject it -> the same two keys are invalidated.
 * - Case 3: an approved swap renders with no approve/reject actions
 *   (only معاينة) — a decided request cannot be decided twice.
 *
 * NOT DRIVEN: the backend approval itself (proven by the
 * van-damaged-swap-journal backend spec); the dialog's refetch (React
 * Query refetches an invalidated active query — the invalidation call
 * IS the production behaviour).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanDamagedSwapsAdminTab } from './VanDamagedSwapsAdminTab';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockListSwaps, mockApproveSwap, mockRejectSwap, mockSystemConfirm } = vi.hoisted(() => ({
  mockListSwaps: vi.fn(),
  mockApproveSwap: vi.fn(),
  mockRejectSwap: vi.fn(),
  mockSystemConfirm: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      listAdminDamagedSwaps: mockListSwaps,
      approveDamagedSwap: mockApproveSwap,
      rejectDamagedSwap: mockRejectSwap,
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: mockSystemConfirm,
}));

const pendingSwap: any = {
  id: 7,
  tripId: 10,
  repId: 4,
  repName: 'محسن',
  customerId: 3069,
  customerName: 'محل اختبار - عميل تجريبي',
  damagedProductId: 101,
  damagedProductName: 'صنف تالف أ',
  damagedQty: 1,
  damageReason: 'كسر أثناء التوزيع',
  replacementProductId: 102,
  replacementProductName: 'صنف بديل ب',
  replacementQty: 1,
  priceDifference: 0,
  status: 'pending_approval',
  notes: null,
  createdAt: '2026-12-03T10:00:00.000Z',
};

const approvedSwap: any = {
  ...pendingSwap,
  id: 8,
  status: 'approved',
};

function renderTab(swaps: any[]) {
  const queryClient = createTestQueryClient();
  const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
  mockListSwaps.mockResolvedValue(swaps);
  mockApproveSwap.mockResolvedValue({ ok: true, swapId: 7, status: 'approved' });
  mockRejectSwap.mockResolvedValue({ ok: true, swapId: 7, status: 'rejected' });
  mockSystemConfirm.mockResolvedValue(true);
  render(
    <QueryClientProvider client={queryClient}>
      <VanDamagedSwapsAdminTab />
    </QueryClientProvider>,
  );
  return { queryClient, invalidateSpy };
}

describe('VanDamagedSwapsAdminTab — supervisor approval wiring', () => {
  it('case 1: approving a swap invalidates the trip-details dialog query and the pending badge', async () => {
    const { invalidateSpy } = renderTab([pendingSwap]);
    await screen.findByText('#7');
    fireEvent.click(screen.getByRole('button', { name: 'قبول' }));
    await waitFor(() => expect(mockApproveSwap).toHaveBeenCalledWith(7));
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-trip-admin-details', 10],
      }),
    );
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-admin-pending-swaps-badge'],
      }),
    );
  });

  it('case 2: rejecting a swap invalidates the trip-details dialog query and the pending badge', async () => {
    const { invalidateSpy } = renderTab([pendingSwap]);
    await screen.findByText('#7');
    fireEvent.click(screen.getByRole('button', { name: 'رفض' }));
    await screen.findByText('تأكيد رفض الطلب');
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد رفض الطلب' }));
    await waitFor(() => expect(mockRejectSwap).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-trip-admin-details', 10],
      }),
    );
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-admin-pending-swaps-badge'],
      }),
    );
  });

  it('case 3: an approved swap renders no approve/reject actions', async () => {
    renderTab([approvedSwap]);
    await screen.findByText('#8');
    expect(screen.queryByRole('button', { name: 'قبول' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'رفض' })).toBeNull();
    expect(screen.getByRole('button', { name: 'معاينة' })).toBeTruthy();
  });
});
