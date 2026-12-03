/*
 * New file: frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-ADMIN-INVALIDATIONS, part of P10): dispatching,
 * rejecting, or deleting a load requisition invalidated only the
 * requisitions list (and the trips list on dispatch) — never
 * ['van-admin-pending-requisitions-badge'], the query behind the
 * pending-loads counter (useVanSalesAdmin.ts:18, rendered at
 * VanSalesAdminManagementPage.tsx:281). Only the manual-refresh
 * handlers invalidated it, so the counter stayed stale until the admin
 * pressed refresh (live trial test10k 2026-11-13).
 *
 * WHAT IS DRIVEN (real admin tab, mocked api): render the requisitions
 * tab with one pending requisition.
 * - Case 1: dispatch it -> the pending-requisitions badge key is invalidated.
 * - Case 2: reject it -> the badge key is invalidated.
 * - Case 3: delete it -> the badge key is invalidated.
 *
 * NOT DRIVEN: the backend dispatch itself (proven by the load-request
 * live trial + the van-load specs); the badge's refetch (React Query
 * refetches an invalidated active query — the invalidation call IS the
 * production behaviour). Review (quantities-only, no status change)
 * correctly does NOT touch the badge and is not pinned here.
 *
 * WHAT IS PINNED HERE TOO (INV-VAN-LOAD-REVIEW-PAYLOAD-MINIMAL):
 * the review payload the supervisor sends on approve + dispatch must
 * carry ONLY productId + qty per item — the exact shape the review
 * DTO declares. The review lines carry display fields (productName,
 * barcode, cartons, pieces, cartonMultiplier, packagingUnitName,
 * unitName, isWeight, packingText) the global validation pipe
 * rejects (live emad trial 2026-12-03: first approve + dispatch of
 * REQ-261203-0001 failed with "الحقل approvedItems > productName
 * غير مسموح إرساله"; the retry succeeded only because it reached
 * the id-only dispatch path without the review call). The payload
 * builder must strip every display field.
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanLoadRequisitionsAdminTab } from './VanLoadRequisitionsAdminTab';
import { createTestQueryClient } from '@/test/test-query-client';
import { useAdminRequisitionReview } from './van-load-requisitions/use-admin-requisition-review';

// jsdom has no Element.scrollIntoView; the shared CustomSelect calls it
// when its dropdown opens.
window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

const {
  mockListRequisitions,
  mockGetWarehouses,
  mockGetProducts,
  mockDispatch,
  mockReject,
  mockDelete,
  mockSystemConfirm,
} = vi.hoisted(() => ({
  mockListRequisitions: vi.fn(),
  mockGetWarehouses: vi.fn(),
  mockGetProducts: vi.fn(),
  mockDispatch: vi.fn(),
  mockReject: vi.fn(),
  mockDelete: vi.fn(),
  mockSystemConfirm: vi.fn(),
}));

vi.mock('react-i18next', () => ({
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
      listAdminRequisitions: mockListRequisitions,
      getAdminWarehouses: mockGetWarehouses,
      getAdminAvailableProducts: mockGetProducts,
      dispatchRequisition: mockDispatch,
      rejectRequisition: mockReject,
      deleteRequisition: mockDelete,
      reviewRequisition: vi.fn(),
    },
  };
});

vi.mock('@/shared/hooks/use-catalog-queries', () => ({
  useSettingsQuery: () => ({ data: { paperSize: 'a4' } }),
}));

vi.mock('./DriverNewLoadRequisitionView', () => ({
  DriverNewLoadRequisitionView: () => null,
}));

vi.mock('@/lib/small-receipt-printer', () => ({
  printSmallReceiptDocument: vi.fn(),
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: mockSystemConfirm,
}));

const pendingReq: any = {
  id: 2,
  docNo: 'REQ-261113-0002',
  repId: 38,
  repName: 'مندوب اختبار جملة',
  vehiclePlate: '',
  sourceWarehouseId: 1,
  sourceWarehouseName: 'المستودع الرئيسي',
  status: 'pending',
  requestedItems: [
    {
      productId: 1,
      productName: 'صنف اختبار جملة أ',
      barcode: '6220000990011',
      qty: 70,
      unit: 'قطعة',
    },
  ],
  approvedItems: [],
  createdAt: '2026-11-13T10:00:00.000Z',
};

function renderTab() {
  const queryClient = createTestQueryClient();
  const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
  mockListRequisitions.mockResolvedValue([pendingReq]);
  mockGetWarehouses.mockResolvedValue([]);
  mockGetProducts.mockResolvedValue([]);
  mockDispatch.mockResolvedValue({ ok: true, requisitionId: 2, tripId: 6, docNo: 'REQ-261113-0002' });
  mockReject.mockResolvedValue({ ok: true, requisitionId: 2, status: 'rejected' });
  mockDelete.mockResolvedValue({ ok: true, requisitionId: 2, docNo: 'REQ-261113-0002' });
  mockSystemConfirm.mockResolvedValue(true);
  render(
    <QueryClientProvider client={queryClient}>
      <VanLoadRequisitionsAdminTab />
    </QueryClientProvider>,
  );
  return { queryClient, invalidateSpy };
}

describe('VanLoadRequisitionsAdminTab — pending badge invalidation (P10)', () => {
  it('case 1: dispatching a requisition invalidates the pending-requisitions badge', async () => {
    const { invalidateSpy } = renderTab();
    await screen.findByText('REQ-261113-0002');
    fireEvent.click(screen.getByRole('button', { name: 'صرف' }));
    await waitFor(() => expect(mockDispatch).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-admin-pending-requisitions-badge'],
      }),
    );
  });

  it('case 2: rejecting a requisition invalidates the pending-requisitions badge', async () => {
    const { invalidateSpy } = renderTab();
    await screen.findByText('REQ-261113-0002');
    fireEvent.click(screen.getByRole('button', { name: 'رفض' }));
    await screen.findByText('تأكيد رفض الإذن');
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد رفض الإذن' }));
    await waitFor(() => expect(mockReject).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-admin-pending-requisitions-badge'],
      }),
    );
  });

  it('case 3: deleting a requisition invalidates the pending-requisitions badge', async () => {
    const { invalidateSpy } = renderTab();
    await screen.findByText('REQ-261113-0002');
    fireEvent.click(screen.getByTitle('حذف الطلب نهائياً'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['van-admin-pending-requisitions-badge'],
      }),
    );
  });
});

describe('review payload carries only productId + qty (INV-VAN-LOAD-REVIEW-PAYLOAD-MINIMAL)', () => {
  // The live requisition shape: the server enriches every item with
  // display fields, so the review lines carry them all — the payload
  // builder must strip them before the review call.
  const reviewReqFixture: any = {
    id: 9,
    docNo: 'REQ-261203-0001',
    repId: 41,
    repName: 'محسن',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المستودع الرئيسي',
    status: 'pending',
    notes: '',
    requestedItems: [
      {
        productId: 37730,
        productName: 'اوزمو 4 صابع 20 قطعه',
        barcode: '6220000990011',
        qty: 20,
        cartons: 1,
        pieces: 0,
        cartonMultiplier: 20,
        packagingUnitName: 'كرتونة',
        unitName: 'قطعة',
        isWeight: false,
        packingText: '1 كرتونة',
      },
    ],
    approvedItems: [],
  };

  it('formatReviewLinesForPayload strips every display field the review DTO rejects', () => {
    const { result } = renderHook(() =>
      useAdminRequisitionReview([], {
        setSelectedReq: vi.fn(),
        setSelectedSourceWarehouseId: vi.fn(),
        setAdminNotes: vi.fn(),
        setIsAddProductOpen: vi.fn(),
        setProductSearch: vi.fn(),
      }),
    );
    act(() => {
      result.current.openReviewModal(reviewReqFixture);
    });
    const payload = result.current.formatReviewLinesForPayload(result.current.reviewLines);
    expect(payload).toHaveLength(1);
    expect(payload[0]).toEqual({ productId: 37730, qty: 20 });
    expect(Object.keys(payload[0]).sort()).toEqual(['productId', 'qty']);
  });
});

describe('requisitions list shows the APPROVED qty, not the requested qty (INV-VAN-LOAD-REQ-PIECES-APPROVED)', () => {
  // Live emad trial 2026-12-03: REQ-261203-0003 — the rep requested 1 carton,
  // the supervisor approved 2, the van received 2, but the list column still
  // said "1 قطعة" because it summed requestedItems and never read
  // approvedItems (the details dialog, the dispatch payload and the printout
  // already read approved first).
  const approvedReq: any = {
    id: 3,
    docNo: 'REQ-261203-0003',
    repId: 41,
    repName: 'محسن',
    vehiclePlate: 'اختبار 1234',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المستودع الرئيسي',
    status: 'dispatched',
    requestedItems: [
      { productId: 37730, productName: 'اوزمو 4 صابع 20 قطعه', barcode: '6220000990011', qty: 1 },
      { productId: 37731, productName: 'صنف اختبار ب', barcode: '6220000990012', qty: 5 },
    ],
    approvedItems: [
      { productId: 37730, productName: 'اوزمو 4 صابع 20 قطعه', barcode: '6220000990011', qty: 2 },
    ],
    createdAt: '2026-12-03T12:00:00.000Z',
  };

  function renderTabWithReqs(reqs: any[]) {
    const queryClient = createTestQueryClient();
    mockListRequisitions.mockResolvedValue(reqs);
    mockGetWarehouses.mockResolvedValue([]);
    mockGetProducts.mockResolvedValue([]);
    mockDispatch.mockResolvedValue({ ok: true, requisitionId: 3, tripId: 10, docNo: 'REQ-261203-0003' });
    mockReject.mockResolvedValue({ ok: true, requisitionId: 3, status: 'rejected' });
    mockDelete.mockResolvedValue({ ok: true, requisitionId: 3, docNo: 'REQ-261203-0003' });
    mockSystemConfirm.mockResolvedValue(true);
    render(
      <QueryClientProvider client={queryClient}>
        <VanLoadRequisitionsAdminTab />
      </QueryClientProvider>,
    );
  }

  it('dispatched row shows the approved pieces (2) and approved line count (1)', async () => {
    renderTabWithReqs([approvedReq]);
    const row = (await screen.findByText('REQ-261203-0003')).closest('tr') as HTMLElement;
    expect(within(row).getByText('2 قطعة')).toBeTruthy();
    expect(within(row).getByText('1 صنف')).toBeTruthy();
    expect(within(row).queryByText('6 قطعة')).toBeNull();
    expect(within(row).queryByText('2 صنف')).toBeNull();
  });

  it('pending row still shows the requested qty while nothing is approved', async () => {
    renderTab();
    const row = (await screen.findByText('REQ-261113-0002')).closest('tr') as HTMLElement;
    expect(within(row).getByText('70 قطعة')).toBeTruthy();
    expect(within(row).getByText('1 صنف')).toBeTruthy();
  });
});
