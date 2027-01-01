/*
 * INV-VAN-SUPERVISOR-VEHICLE-STOCK: inside إدارة الفان ← التشغيل اليومي
 * the supervisor inspects vehicle stock in a structured table, auto-lands
 * in count mode when a morning count is pending, uses DecimalTextInput
 * for all count/return quantities, and confirms keep/partial/full returns
 * through a confirmation modal showing the target warehouse and totals.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VehicleStockPanel } from './vehicle-stock-panel';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockList, mockCount, mockReturn, mockWarehouses } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockCount: vi.fn(),
  mockReturn: vi.fn(),
  mockWarehouses: vi.fn(),
}));

vi.mock('../../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      listVehicleStock: mockList,
      resolveVehicleStockCount: mockCount,
      returnVehicleStock: mockReturn,
      getAdminWarehouses: mockWarehouses,
    },
  };
});

const deferredVehicle = {
  repId: 101,
  repName: 'الزيكو',
  vehiclePlate: '1961',
  vanLocationId: 7,
  vanLocationName: 'سيارة مندوب: الزيكو (1961)',
  openTrip: null,
  pendingDeferredCount: {
    tripId: 55,
    deferredAt: '2026-12-26T22:00:00.000Z',
    sourceWarehouseId: 4,
    items: [{ productId: 1, productName: 'صنف أ', expectedQty: 10 }],
  },
  items: [
    {
      productId: 1,
      productName: 'صنف أ',
      qty: 10,
      costPrice: 10,
      retailPrice: 20,
    },
  ],
  totalQty: 10,
  totalRetailValue: 200,
};

function renderPanel(onLoadMore = vi.fn(), onReviewPendingApprovals = vi.fn()) {
  mockWarehouses.mockResolvedValue([{ id: 4, name: 'المخزن الرئيسي', code: 'WH', locationType: 'branch_stock' }]);
  return {
    onLoadMore,
    onReviewPendingApprovals,
    ...render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VehicleStockPanel
          onLoadMore={onLoadMore}
          onReviewPendingApprovals={onReviewPendingApprovals}
        />
      </QueryClientProvider>,
    ),
  };
}

describe('VehicleStockPanel', () => {
  it('auto-opens in count mode when a morning count is pending, computes diff, and confirms partial return', async () => {
    mockList.mockResolvedValue([deferredVehicle]);
    mockCount.mockResolvedValue({
      ok: true,
      shortageCost: 0,
      overageCost: 0,
      returnedItems: 1,
    });
    renderPanel();

    // Auto-opens on count mode with pending morning count alert banner
    expect(await screen.findByText(/جرد معلق/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('جرد صباحي معلق');
    expect((screen.getByRole('button', { name: /تحميل إضافي على العربية/ }) as HTMLButtonElement).disabled).toBe(true);

    // Count input is DecimalTextInput (type="text", data-decimal-input="true")
    const countInput = screen.getByLabelText('المعدود صنف أ') as HTMLInputElement;
    expect(countInput.getAttribute('data-decimal-input')).toBe('true');

    // Quick match button fills book qty
    fireEvent.click(screen.getByRole('button', { name: /مطابقة الكل للدفتري/ }));
    expect(countInput.value).toBe('10');
    expect(screen.getByText('مطابق (0)')).toBeTruthy();

    // Adjust counted to 9 -> shows red deficit badge
    fireEvent.change(countInput, { target: { value: '9' } });
    expect(screen.getByText('عجز (-1)')).toBeTruthy();

    // Switch to return mode and set partial return qty = 4
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع للمخزن' }));
    const returnInput = screen.getByLabelText('يرجع صنف أ') as HTMLInputElement;
    expect(returnInput.getAttribute('data-decimal-input')).toBe('true');
    fireEvent.change(returnInput, { target: { value: '4' } });

    // Open confirmation dialog from sticky footer and confirm
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع محدد للمخزن' }));
    expect(await screen.findByText('تأكيد إرجاع أصناف محددة للمخزن')).toBeTruthy();
    expect(screen.getByText('المخزن الرئيسي')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد الجرد والتنفيذ' }));

    await waitFor(() => expect(mockCount).toHaveBeenCalled());
    expect(mockCount).toHaveBeenCalledWith(101, {
      countedStock: [{ productId: 1, countedQty: 9 }],
      returnMode: 'return_part',
      returnStock: [{ productId: 1, qty: 4 }],
    });
  });

  it('surfaces non-blocking overdue badge and warning banner when deferred count exceeds threshold days', async () => {
    mockList.mockResolvedValue([
      {
        ...deferredVehicle,
        pendingDeferredCount: {
          ...deferredVehicle.pendingDeferredCount,
          deferredAgeDays: 4,
          isOverdue: true,
          alertThresholdDays: 2,
        },
      },
    ]);
    renderPanel();

    expect(await screen.findByText('جرد معلق · متأخر 4 يوم')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('متأخر منذ 4 يوم');
    expect(screen.getByRole('alert').textContent).toContain('جرد صباحي معلق');
  });

  it('defaults to browse mode with no pending count, loads more on rep, and executes full return via confirmation modal', async () => {
    mockList.mockResolvedValue([{ ...deferredVehicle, pendingDeferredCount: null }]);
    mockReturn.mockResolvedValue({
      ok: true,
      docNo: 'VLR-261227-0001',
      returnedItems: 1,
    });
    const { onLoadMore } = renderPanel();

    expect(await screen.findByText('عهدة مفتوحة')).toBeTruthy();
    // Browse mode shows no input boxes initially
    expect(screen.queryByLabelText('يرجع صنف أ')).toBeNull();
    expect(screen.queryByLabelText('المعدود صنف أ')).toBeNull();

    // Load more is enabled and calls onLoadMore with repId
    fireEvent.click(screen.getByRole('button', { name: /تحميل إضافي على العربية/ }));
    expect(onLoadMore).toHaveBeenCalledWith(101);

    // Full return from sticky footer populates all qty & opens confirmation modal
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع الكل للمخزن' }));
    expect(await screen.findByText('تأكيد إرجاع كامل البضاعة للمخزن')).toBeTruthy();
    expect((screen.getByLabelText('يرجع صنف أ') as HTMLInputElement).value).toBe('10');
    // No open trip: no offline-sync warning.
    expect(screen.queryByText(/مزامنة كافة معاملات الأوفلاين/)).toBeNull();

    fireEvent.change(screen.getByLabelText(/كلمة مرور المشرف/), { target: { value: 'secret123' } });
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد التنفيذ' }));

    await waitFor(() => expect(mockReturn).toHaveBeenCalled());
    const lastCall = mockReturn.mock.calls[mockReturn.mock.calls.length - 1];
    const callArg = lastCall?.[1] as Record<string, unknown>;
    expect(mockReturn).toHaveBeenCalledWith(
      101,
      expect.objectContaining({
        warehouseId: 4,
        returnAll: true,
        supervisorPassword: 'secret123',
      }),
    );
    expect(callArg.items).toBeUndefined();
  });

  it('warns about offline sync before return-all while a trip is open and flags inactive reps', async () => {
    mockList.mockResolvedValue([
      {
        ...deferredVehicle,
        repActive: false,
        pendingDeferredCount: null,
        openTrip: { tripId: 56, openedAt: '2026-12-28T08:00:00.000Z' },
      },
    ]);
    mockReturn.mockResolvedValue({ ok: true, docNo: 'VLR-261228-0001', returnedItems: 1 });
    renderPanel();

    expect(await screen.findByText(/رحلة مفتوحة #56/)).toBeTruthy();
    expect(screen.getByText(/مندوب موقوف/)).toBeTruthy();
    // Warning appears when return-all confirmation opens, before confirming.
    expect(screen.queryByText(/مزامنة كافة معاملات الأوفلاين/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع الكل للمخزن' }));
    expect(await screen.findByText(/مزامنة كافة معاملات الأوفلاين/)).toBeTruthy();
    expect(screen.getByText(/غير متزامنة لن تظهر/)).toBeTruthy();

    // Cancel and choose partial return instead: warning goes away.
    fireEvent.click(screen.getByRole('button', { name: 'تراجع' }));
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع محدد للمخزن' }));
    expect(await screen.findByText('تأكيد إرجاع أصناف محددة للمخزن')).toBeTruthy();
    expect(screen.queryByText(/مزامنة كافة معاملات الأوفلاين/)).toBeNull();
  });

  it('shows proactive pending approvals alert banner with direct navigation button', async () => {
    mockList.mockResolvedValue([
      {
        ...deferredVehicle,
        pendingDeferredCount: null,
        pendingApprovals: { returns: 2, swaps: 0 },
      },
    ]);
    const { onReviewPendingApprovals } = renderPanel();

    expect(await screen.findByText(/يوجد 2 مرتجع ميداني بانتظار الاعتماد/)).toBeTruthy();
    expect(screen.queryByText(/0 استبدال/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /مراجعة المرتجعات والتالف \(2\)/ }));
    expect(onReviewPendingApprovals).toHaveBeenCalledWith('returns');
  });

  it('merges live items cumulatively during deferred count, warns on openTrip return-all, and displays 0 when counted 0', async () => {
    mockList.mockResolvedValue([
      {
        ...deferredVehicle,
        openTrip: { tripId: 58, openedAt: '2026-12-28T08:00:00.000Z' },
        pendingDeferredCount: {
          tripId: 55,
          deferredAt: '2026-12-26T22:00:00.000Z',
          sourceWarehouseId: 4,
          // Stale 1-item snapshot predating a new load of product 2
          items: [{ productId: 1, productName: 'صنف أ', expectedQty: 10 }],
        },
        items: [
          { productId: 1, productName: 'صنف أ', qty: 8, costPrice: 10, retailPrice: 20 },
          { productId: 2, productName: 'صنف ب', qty: 5, costPrice: 15, retailPrice: 30 },
        ],
        totalQty: 13,
        totalRetailValue: 310,
      },
    ]);
    mockCount.mockResolvedValue({ ok: true, shortageCost: 155, overageCost: 0, returnedItems: 0 });
    renderPanel();

    // Both cumulative items appear (1 from snapshot updated to live qty 8 + 1 newly loaded item)
    expect(await screen.findByLabelText('المعدود صنف أ')).toBeTruthy();
    expect(screen.getByLabelText('المعدود صنف ب')).toBeTruthy();

    // Switching to return mode before counting shows inline match-all guidance
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع للمخزن' }));
    expect(screen.getByText(/يلزم استكمال عدّ 2 صنف/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'جرد' }));

    // Count both as 0 (total shortage) and choose return-all
    fireEvent.change(screen.getByLabelText('المعدود صنف أ'), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('المعدود صنف ب'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع الكل للمخزن' }));

    // Confirmation dialog warns about openTrip offline sync AND displays 0 قطعة (not book qty 13)
    expect(await screen.findByText('تأكيد إرجاع كامل البضاعة للمخزن')).toBeTruthy();
    expect(screen.getByText(/مزامنة كافة معاملات الأوفلاين/)).toBeTruthy();
    expect(screen.getAllByText(/0 قطعة/).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: 'تأكيد الجرد والتنفيذ' }));
    await waitFor(() => expect(mockCount).toHaveBeenCalled());
    expect(mockCount).toHaveBeenCalledWith(101, {
      countedStock: [
        { productId: 1, countedQty: 0 },
        { productId: 2, countedQty: 0 },
      ],
      returnMode: 'return_all',
      returnStock: undefined,
    });
  });
});
