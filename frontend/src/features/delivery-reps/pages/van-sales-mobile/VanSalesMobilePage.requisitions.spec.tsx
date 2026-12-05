/*
 * New file: frontend/src/features/delivery-reps/pages/van-sales-mobile/VanSalesMobilePage.requisitions.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-LOAD-REQ-PIECES-APPROVED, rep-portal half):
 * the admin console list was fixed in Round 9 batch-1-B to read
 * approvedItems first, but the REP PORTAL list was never touched:
 * both rep-portal renderings (the requisitions sub-mode inside
 * InventoryTab and the standalone RequisitionsTab) showed only
 * `{requestedItems.length} صنف` — never a qty sum, never
 * approvedItems — so after the supervisor changed a quantity the
 * rep saw the old requested figure while the van had already
 * received the approved figure (live emad trial 2026-12-03,
 * REQ-261203-0003: rep requested 1 carton, supervisor approved 2,
 * van received 2, rep portal still showed the request).
 *
 * WHAT IS DRIVEN (real tabs, mocked api): render InventoryTab
 * (switched to its requisitions sub-mode) and RequisitionsTab with
 * one dispatched requisition whose requested items are 1 + 5 and
 * whose approved items are 2.
 * - Case 1 (both tabs): the summary shows the APPROVED figures —
 *   "1 صنف • 2 قطعة" — not the requested "2 صنف • 6 قطعة".
 * - Case 2 (both tabs): the requested figures stay visible as a
 *   secondary line, so the rep sees what changed.
 * - Case 3 (both tabs): tapping the card expands a per-line
 *   breakdown with requested / approved / dispensed qty per item
 *   (dispensed = approved once dispatched; "—" where nothing was
 *   approved or dispensed).
 * - Case 4 (both tabs): a still-pending row (approvedItems empty)
 *   falls back to the requested figures.
 *
 * NOT DRIVEN: the backend dispatch itself (proven by the
 * load-request live trial + the van-load specs); the cancel flow
 * (unchanged — still pending-only, still behind systemConfirm).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { InventoryTab, RequisitionsTab } from './useVanInventory';
import { createTestQueryClient } from '@/test/test-query-client';
import type { VanLoadRequisitionRecord } from '@/features/delivery-reps/api/van-sales/van-sales-types-b';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const dispatchedReq: VanLoadRequisitionRecord = {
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

const pendingReq: VanLoadRequisitionRecord = {
  ...dispatchedReq,
  id: 4,
  docNo: 'REQ-261203-0004',
  status: 'pending',
  approvedItems: [],
};

function renderInventoryTab(reqs: VanLoadRequisitionRecord[]) {
  const queryClient = createTestQueryClient();
  // The sub-mode lives in useVanInventory state in production; the
  // harness owns it here so the segmented-button click really switches.
  function Harness() {
    const [inventorySubMode, setInventorySubMode] = useState<'stock' | 'requisitions'>('stock');
    const invStub = {
      stockSearch: '',
      setStockSearch: vi.fn(),
      setTransferModalOpen: vi.fn(),
      inventorySubMode,
      setInventorySubMode,
      filteredInventory: [],
    };
    return (
      <QueryClientProvider client={queryClient}>
        <InventoryTab
          inv={invStub as any}
          data={undefined}
          myRequisitions={reqs}
          peerTransfers={[] as any}
          cart={[]}
          cartTotal={0}
          addToCart={vi.fn()}
          updateCartQty={vi.fn()}
          setActiveTab={vi.fn()}
          queryClient={queryClient}
          setViewMode={vi.fn()}
          showAlert={vi.fn()}
        />
      </QueryClientProvider>
    );
  }
  render(<Harness />);
  // Switch from the stock sub-mode to the requisitions sub-mode.
  fireEvent.click(screen.getAllByText('طلبات شحن السيارة')[0]);
}

function renderRequisitionsTab(reqs: VanLoadRequisitionRecord[]) {
  const queryClient = createTestQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <RequisitionsTab
        inv={{ setInventorySubMode: vi.fn() } as any}
        myRequisitions={reqs}
        setActiveTab={vi.fn()}
        queryClient={queryClient}
        setViewMode={vi.fn()}
        showAlert={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

function expandCard(docNo: string) {
  fireEvent.click(screen.getByText(`طلب شحن #${docNo}`, { exact: false }));
}

describe('rep portal load-request list shows the APPROVED qty (INV-VAN-LOAD-REQ-PIECES-APPROVED)', () => {
  it.each([
    ['InventoryTab requisitions sub-mode', renderInventoryTab],
    ['RequisitionsTab', renderRequisitionsTab],
  ])('%s: dispatched row shows approved "1 صنف • 2 قطعة", requested stays visible, tap expands the per-line breakdown', (_label, renderTab) => {
    renderTab([dispatchedReq]);

    expect(screen.getByText('1 صنف • 2 قطعة')).toBeTruthy();
    expect(screen.queryByText('2 صنف • 6 قطعة')).toBeNull();
    expect(screen.getByText('المطلوب: 2 صنف • 6 قطعة')).toBeTruthy();

    // Collapsed: no per-line breakdown yet.
    expect(screen.queryByText('اوزمو 4 صابع 20 قطعه')).toBeNull();

    expandCard('REQ-261203-0003');

    expect(screen.getByText('اوزمو 4 صابع 20 قطعه')).toBeTruthy();
    expect(screen.getByText('المطلوب: 1')).toBeTruthy();
    expect(screen.getByText('المعتمد: 2')).toBeTruthy();
    expect(screen.getByText('المصروف: 2')).toBeTruthy();
    expect(screen.getByText('صنف اختبار ب')).toBeTruthy();
    expect(screen.getByText('المطلوب: 5')).toBeTruthy();
    expect(screen.getByText('المعتمد: —')).toBeTruthy();
  });

  it.each([
    ['InventoryTab requisitions sub-mode', renderInventoryTab],
    ['RequisitionsTab', renderRequisitionsTab],
  ])('%s: pending row falls back to the requested figures', (_label, renderTab) => {
    renderTab([pendingReq]);

    expect(screen.getByText('2 صنف • 6 قطعة')).toBeTruthy();
    expect(screen.queryByText('المطلوب: 2 صنف • 6 قطعة')).toBeNull();

    expandCard('REQ-261203-0004');

    expect(screen.getByText('اوزمو 4 صابع 20 قطعه')).toBeTruthy();
    expect(screen.getByText('المطلوب: 1')).toBeTruthy();
    // Both lines were never approved and nothing was dispensed yet.
    expect(screen.getAllByText('المعتمد: —')).toHaveLength(2);
    expect(screen.getAllByText('المصروف: —')).toHaveLength(2);
  });
});
