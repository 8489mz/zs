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

function renderPanel(onLoadMore = vi.fn()) {
  mockWarehouses.mockResolvedValue([{ id: 4, name: 'المخزن الرئيسي', code: 'WH', locationType: 'branch_stock' }]);
  return {
    onLoadMore,
    ...render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VehicleStockPanel onLoadMore={onLoadMore} />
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
    expect(screen.queryByText(/مزامنة كل معاملات الأوفلاين/)).toBeNull();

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
    expect(screen.queryByText(/مزامنة كل معاملات الأوفلاين/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع الكل للمخزن' }));
    expect(await screen.findByText(/مزامنة كل معاملات الأوفلاين/)).toBeTruthy();
    expect(screen.getByText(/لسه ما اتزامنش مش ظاهر/)).toBeTruthy();

    // Cancel and choose partial return instead: warning goes away.
    fireEvent.click(screen.getByRole('button', { name: 'تراجع' }));
    fireEvent.click(screen.getByRole('button', { name: 'إرجاع محدد للمخزن' }));
    expect(await screen.findByText('تأكيد إرجاع أصناف محددة للمخزن')).toBeTruthy();
    expect(screen.queryByText(/مزامنة كل معاملات الأوفلاين/)).toBeNull();
  });
});
