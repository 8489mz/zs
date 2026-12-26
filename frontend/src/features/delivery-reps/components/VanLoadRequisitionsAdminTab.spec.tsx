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
 *
 * WHAT IS PINNED HERE TOO (INV-VAN-LOAD-PERMIT-COUNTERS-FRESH, P1 #4):
 * the KPI counters (pending / dispatched / rejected / total) were stuck
 * at their mount-time values — the unfiltered stats query behind them
 * had no refetchInterval and no mutation ever invalidated its key, so
 * dispatching, rejecting, deleting, or creating a permit left the
 * counters frozen (0 on a fresh open) until a manual refresh; and the
 * total counter read the status-filtered list, so it shrank under a
 * filter. The fix: the stats query refetches every 15s, every
 * requisition mutation invalidates the stats key on success, and all
 * four counters derive from the same unfiltered stats source.
 * - Cases 1–3: dispatch / reject / delete invalidate the stats key.
 * - Case 4: review (quantities-only) invalidates the stats key too.
 * - Case 5: the KPI cards read the unfiltered stats source (2 pending
 *   / 1 dispatched / 3 rejected / 6 total from a 6-row stats set).
 * - Case 6: with a status filter applied the table shows only the
 *   filtered rows while the total and the pending card stay unfiltered.
 * - Case 7: the stats query carries refetchInterval: 15_000 (source
 *   pin — the interval itself is not observable inside a short test).
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { VanLoadRequisitionsAdminTab } from './VanLoadRequisitionsAdminTab';
import { createTestQueryClient } from '@/test/test-query-client';
import { useAdminRequisitionReview } from './van-load-requisitions/use-admin-requisition-review';
import { useRequisitionMutations } from './van-load-requisitions/use-requisition-mutations';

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
  mockReview,
  mockSystemConfirm,
} = vi.hoisted(() => ({
  mockListRequisitions: vi.fn(),
  mockGetWarehouses: vi.fn(),
  mockGetProducts: vi.fn(),
  mockDispatch: vi.fn(),
  mockReject: vi.fn(),
  mockDelete: vi.fn(),
  mockReview: vi.fn(),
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
      listAdminRequisitions: mockListRequisitions,
      getAdminWarehouses: mockGetWarehouses,
      getAdminAvailableProducts: mockGetProducts,
      dispatchRequisition: mockDispatch,
      rejectRequisition: mockReject,
      deleteRequisition: mockDelete,
      reviewRequisition: mockReview,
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

describe('load-permit counters stay fresh (INV-VAN-LOAD-PERMIT-COUNTERS-FRESH)', () => {
  const STATS_KEY = 'van-admin-load-requisitions-all-stats';

  // 2 pending + 1 dispatched + 3 rejected = 6 total, so every counter
  // has a distinct value and a filtered-list total cannot pass by luck.
  const mixedReqs: any[] = [
    { ...pendingReq, id: 11, docNo: 'REQ-261203-0011', status: 'pending' },
    { ...pendingReq, id: 12, docNo: 'REQ-261203-0012', status: 'pending' },
    { ...pendingReq, id: 13, docNo: 'REQ-261203-0013', status: 'dispatched' },
    { ...pendingReq, id: 14, docNo: 'REQ-261203-0014', status: 'rejected' },
    { ...pendingReq, id: 15, docNo: 'REQ-261203-0015', status: 'rejected' },
    { ...pendingReq, id: 16, docNo: 'REQ-261203-0016', status: 'rejected' },
  ];

  function renderTabWithMixedReqs() {
    const queryClient = createTestQueryClient();
    // The list query passes { status } (undefined when unfiltered);
    // the stats query passes nothing — both must see the full set
    // unless a real status filter is applied.
    mockListRequisitions.mockImplementation((filters?: { status?: string }) =>
      Promise.resolve(
        filters?.status ? mixedReqs.filter((r) => r.status === filters.status) : mixedReqs,
      ),
    );
    mockGetWarehouses.mockResolvedValue([]);
    mockGetProducts.mockResolvedValue([]);
    mockDispatch.mockResolvedValue({ ok: true, requisitionId: 13, tripId: 10, docNo: 'REQ-261203-0013' });
    mockReject.mockResolvedValue({ ok: true, requisitionId: 11, status: 'rejected' });
    mockDelete.mockResolvedValue({ ok: true, requisitionId: 11, docNo: 'REQ-261203-0011' });
    mockSystemConfirm.mockResolvedValue(true);
    render(
      <QueryClientProvider client={queryClient}>
        <VanLoadRequisitionsAdminTab />
      </QueryClientProvider>,
    );
  }

  const kpiCardFor = (label: string) => screen.getByText(label).closest('div') as HTMLElement;

  it('case 1: dispatching a requisition invalidates the stats key', async () => {
    const { invalidateSpy } = renderTab();
    await screen.findByText('REQ-261113-0002');
    fireEvent.click(screen.getByRole('button', { name: 'صرف' }));
    await waitFor(() => expect(mockDispatch).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [STATS_KEY] }),
    );
  });

  it('case 2: rejecting a requisition invalidates the stats key', async () => {
    const { invalidateSpy } = renderTab();
    await screen.findByText('REQ-261113-0002');
    fireEvent.click(screen.getByRole('button', { name: 'رفض' }));
    await screen.findByText('تأكيد رفض الإذن');
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد رفض الإذن' }));
    await waitFor(() => expect(mockReject).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [STATS_KEY] }),
    );
  });

  it('case 3: deleting a requisition invalidates the stats key', async () => {
    const { invalidateSpy } = renderTab();
    await screen.findByText('REQ-261113-0002');
    fireEvent.click(screen.getByTitle('حذف الطلب نهائياً'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [STATS_KEY] }),
    );
  });

  it('case 4: saving reviewed quantities invalidates the stats key', async () => {
    const queryClient = createTestQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    mockReview.mockResolvedValue({ ok: true });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useRequisitionMutations({
          selectedReq: pendingReq,
          reviewLines: [
            {
              productId: 1,
              productName: 'صنف اختبار جملة أ',
              requestedQty: 70,
              approvedQty: 70,
              warehouseAvailQty: 100,
            },
          ],
          formatReviewLinesForPayload: (lines) =>
            lines.map((l) => ({ productId: l.productId, qty: l.approvedQty })),
          adminNotes: '',
          activeWarehouseId: 1,
          adminWarehouses: [],
          rejectModalReq: null,
          rejectReasonInput: '',
          setSelectedReq: vi.fn(),
          setRejectModalReq: vi.fn(),
          setRejectReasonInput: vi.fn(),
        }),
      { wrapper },
    );
    await act(async () => {
      await result.current.reviewMutation.mutateAsync({
        id: 2,
        items: [{ productId: 1, qty: 70 }],
      });
    });
    expect(mockReview).toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [STATS_KEY] });
  });

  it('case 5: the KPI counters derive from the unfiltered stats source', async () => {
    renderTabWithMixedReqs();
    await screen.findByText('REQ-261203-0011');
    expect(kpiCardFor('طلبات قيد المراجعة والصرف').textContent).toContain('2 طلب تحميل');
    expect(kpiCardFor('طلبات تم صرفها وبدء رحلتها').textContent).toContain('1 رحلة منطلقة');
    expect(kpiCardFor('طلبات تحميل مرفوضة').textContent).toContain('3 طلب');
    expect(kpiCardFor('إجمالي أذونات التحميل المسجلة').textContent).toContain('6 إذن');
  });

  it('case 6: the total stays unfiltered when a status filter is applied', async () => {
    renderTabWithMixedReqs();
    await screen.findByText('REQ-261203-0011');
    fireEvent.click(screen.getByRole('button', { name: 'تم الصرف' }));
    // Wait for the refetch to LAND (findByText): the loading state
    // hides the old row too, so waiting on its absence races the fetch.
    await screen.findByText('REQ-261203-0013');
    expect(screen.queryByText('REQ-261203-0011')).toBeNull();
    // …while the total and the pending card still count all permits.
    expect(screen.getByText(/إجمالي السجلات:/).textContent).toContain('6');
    expect(kpiCardFor('طلبات قيد المراجعة والصرف').textContent).toContain('2 طلب تحميل');
    expect(kpiCardFor('إجمالي أذونات التحميل المسجلة').textContent).toContain('6 إذن');
  });

  it('case 7: the stats query refetches on a 15s interval (source pin)', () => {
    const src = fs.readFileSync(path.resolve(__dirname, './VanLoadRequisitionsAdminTab.tsx'), 'utf8');
    const start = src.indexOf("queryKey: ['van-admin-load-requisitions-all-stats']");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = src.slice(start, start + 400);
    expect(block).toContain('refetchInterval: 15_000');
  });
});

describe('review preview shows the issued-and-loaded line only on dispatched requisitions (INV-VAN-LOAD-REQUISITION-DISPATCHED-LINE)', () => {
  // Live emad trial 2026-12-07: opening the preview of rejected
  // REQ-261203-0004 showed "تم اعتماد وصرف البضاعة وتحميلها لسيارة
  // المندوب" above the items table — the modal rendered that line for
  // every non-pending status, so a rejected requisition claimed its
  // goods were approved, issued and loaded onto the rep's van. The
  // line keys on status === 'dispatched' only: the backend flips
  // pending -> dispatched atomically with trip_id in the same dispatch
  // transaction, and never writes 'approved' for a load requisition.
  const DISPATCHED_LINE = 'تم اعتماد وصرف البضاعة وتحميلها لسيارة المندوب';

  const baseItems = [
    {
      productId: 37730,
      productName: 'اوزمو 4 صابع 20 قطعه',
      barcode: '6220000990011',
      qty: 20,
      unit: 'قطعة',
    },
  ];

  const rejectedReq: any = {
    id: 4,
    docNo: 'REQ-261203-0004',
    repId: 41,
    repName: 'محسن',
    vehiclePlate: '',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المستودع الرئيسي',
    status: 'rejected',
    rejectionReason: 'رفض المشرف: الكمية غير متوفرة',
    requestedItems: baseItems,
    // As the backend actually returns it: approved_items was seeded
    // from the requested items at submit and reject never cleared it.
    // An empty list here hid the zero-approved-qty bug, so this
    // fixture carries the populated shape.
    approvedItems: baseItems,
    createdAt: '2026-12-03T12:00:00.000Z',
  };

  const dispatchedReq: any = {
    id: 1,
    docNo: 'REQ-261203-0001',
    repId: 41,
    repName: 'محسن',
    vehiclePlate: 'اختبار 1234',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المستودع الرئيسي',
    status: 'dispatched',
    tripId: 10,
    requestedItems: baseItems,
    approvedItems: baseItems,
    createdAt: '2026-12-03T12:00:00.000Z',
  };

  function renderTabWithReq(req: any) {
    const queryClient = createTestQueryClient();
    mockListRequisitions.mockResolvedValue([req]);
    mockGetWarehouses.mockResolvedValue([]);
    mockGetProducts.mockResolvedValue([]);
    mockDispatch.mockResolvedValue({ ok: true, requisitionId: req.id, tripId: 10, docNo: req.docNo });
    mockReject.mockResolvedValue({ ok: true, requisitionId: req.id, status: 'rejected' });
    mockDelete.mockResolvedValue({ ok: true, requisitionId: req.id, docNo: req.docNo });
    mockSystemConfirm.mockResolvedValue(true);
    render(
      <QueryClientProvider client={queryClient}>
        <VanLoadRequisitionsAdminTab />
      </QueryClientProvider>,
    );
  }

  async function openPreview(docNo: string) {
    await screen.findByText(docNo);
    fireEvent.click(screen.getByRole('button', { name: 'معاينة' }));
    await screen.findByText(`مراجعة إذن تحميل البضاعة #${docNo}`);
  }

  it('rejected REQ-261203-0004: no issued-and-loaded line, rejection reason shown', async () => {
    renderTabWithReq(rejectedReq);
    await openPreview('REQ-261203-0004');
    expect(screen.queryByText(DISPATCHED_LINE)).toBeNull();
    expect(screen.getByText('رفض المشرف: الكمية غير متوفرة')).toBeTruthy();
  });

  it('dispatched REQ-261203-0001: the issued-and-loaded line is shown', async () => {
    renderTabWithReq(dispatchedReq);
    await openPreview('REQ-261203-0001');
    expect(screen.getByText(DISPATCHED_LINE)).toBeTruthy();
    expect(screen.getByText('تم الصرف وبدء الرحلة')).toBeTruthy();
  });

  it('pending requisition: the edit hint shows and the issued-and-loaded line does not', async () => {
    renderTabWithReq(pendingReq);
    await openPreview('REQ-261113-0002');
    expect(screen.queryByText(DISPATCHED_LINE)).toBeNull();
    expect(
      screen.getByText('يمكنك تعديل الكمية المعتمدة، إضافة أصناف جديدة، أو استبعاد صنف'),
    ).toBeTruthy();
  });
});

describe('rejected requisition preview shows zero approved qty (INV-VAN-LOAD-REQUISITION-REJECTED-APPROVED-QTY-ZERO)', () => {
  // Live emad trial 2026-12-07/08: opening the preview of a rejected
  // requisition showed "المعتمد للصرف: 1 كرتونة" and a footer of
  // "1 وحدة". Root cause: the backend seeds approved_items from the
  // requested items at submit and reject never clears them, so the
  // preview fell back to approvedItems (which equal the requested
  // items) and rendered the requested qty as approved. A rejected
  // requisition approves nothing: every review line shows 0 approved
  // and the footer total is 0. The rejected fixture below carries
  // approvedItems populated exactly as the backend returns them (=
  // requested); the earlier dispatched-line fixture used
  // approvedItems: [] and so hid this bug. Pending is untouched
  // (approvedQty stays the supervisor's editable draft); dispatched
  // keeps the real approved qty.
  const cartonItem = {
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
  };

  const rejectedReq: any = {
    id: 5,
    docNo: 'REQ-261203-0005',
    repId: 41,
    repName: 'محسن',
    vehiclePlate: '',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المستودع الرئيسي',
    status: 'rejected',
    rejectionReason: 'رفض المشرف: الكمية غير متوفرة',
    requestedItems: [cartonItem],
    // As the backend actually returns it: approved_items was seeded
    // from the requested items at submit and reject never cleared it.
    approvedItems: [{ ...cartonItem }],
    createdAt: '2026-12-03T12:00:00.000Z',
  };

  const dispatchedReq: any = {
    id: 1,
    docNo: 'REQ-261203-0001',
    repId: 41,
    repName: 'محسن',
    vehiclePlate: 'اختبار 1234',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المستودع الرئيسي',
    status: 'dispatched',
    tripId: 10,
    requestedItems: [cartonItem],
    approvedItems: [{ ...cartonItem, qty: 40, cartons: 2, pieces: 0, packingText: '2 كرتونة' }],
    createdAt: '2026-12-03T12:00:00.000Z',
  };

  function renderTabWithReq(req: any) {
    const queryClient = createTestQueryClient();
    mockListRequisitions.mockResolvedValue([req]);
    mockGetWarehouses.mockResolvedValue([]);
    mockGetProducts.mockResolvedValue([]);
    mockDispatch.mockResolvedValue({ ok: true, requisitionId: req.id, tripId: 10, docNo: req.docNo });
    mockReject.mockResolvedValue({ ok: true, requisitionId: req.id, status: 'rejected' });
    mockDelete.mockResolvedValue({ ok: true, requisitionId: req.id, docNo: req.docNo });
    mockSystemConfirm.mockResolvedValue(true);
    render(
      <QueryClientProvider client={queryClient}>
        <VanLoadRequisitionsAdminTab />
      </QueryClientProvider>,
    );
  }

  async function openPreview(docNo: string) {
    await screen.findByText(docNo);
    fireEvent.click(screen.getByRole('button', { name: 'معاينة' }));
    await screen.findByText(`مراجعة إذن تحميل البضاعة #${docNo}`);
  }

  // The review table's per-line cells, in column order: item,
  // requested, available, approved (+ return action on dispatched
  // permits, INV-VAN-LOAD-REVERSAL-DOCUMENT). The footer mirrors it.
  function approvedCell(row: HTMLElement) {
    const cells = row.querySelectorAll('td');
    expect([4, 5]).toContain(cells.length);
    return cells[3];
  }

  it('rejected REQ-261203-0005: approved column and footer total are 0, requested column untouched', async () => {
    renderTabWithReq(rejectedReq);
    await openPreview('REQ-261203-0005');
    const row = screen.getByText('اوزمو 4 صابع 20 قطعه').closest('tr') as HTMLElement;
    const approved = approvedCell(row);
    expect(approved.textContent).toContain('0 قطعة');
    expect(approved.textContent).not.toContain('1 كرتونة');
    expect(approved.textContent).not.toContain('20 قطعة');
    // The rep's request is still shown as requested; only the
    // approved side is zeroed.
    const requested = row.querySelectorAll('td')[1];
    expect(requested.textContent).toContain('20 قطعة');
    expect(requested.textContent).toContain('1 كرتونة');
    const footer = screen.getByText(/إجمالي الأصناف:/).closest('tr') as HTMLElement;
    const footerApproved = approvedCell(footer);
    expect(footerApproved.textContent).toContain('0 وحدة');
    expect(footerApproved.textContent).not.toContain('1 وحدة');
  });

  it('dispatched REQ-261203-0001: the real approved qty is still shown', async () => {
    renderTabWithReq(dispatchedReq);
    await openPreview('REQ-261203-0001');
    const row = screen.getByText('اوزمو 4 صابع 20 قطعه').closest('tr') as HTMLElement;
    const approved = approvedCell(row);
    expect(approved.textContent).toContain('40 قطعة');
    expect(approved.textContent).toContain('2 كرتونة');
    const footer = screen.getByText(/إجمالي الأصناف:/).closest('tr') as HTMLElement;
    expect(approvedCell(footer).textContent).toContain('40 وحدة');
    // Return-to-warehouse button beside the dispatched line opens
    // quantity + supervisor password only (no reason field).
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع للمخزن' }));
    expect(await screen.findByText('إرجاع صنف للمخزن')).toBeTruthy();
    expect(screen.getByText('الكمية المرتجعة للمخزن')).toBeTruthy();
    expect(screen.getByText('كلمة مرور المشرف للتأكيد')).toBeTruthy();
    expect(screen.queryByText('سبب الإرجاع')).toBeNull();
  });

  it('pending requisition: the approved qty stays the supervisor draft', async () => {
    renderTab();
    await openPreview('REQ-261113-0002');
    expect(screen.getByDisplayValue('70')).toBeTruthy();
  });
});
