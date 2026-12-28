/*
 * INV-VAN-SUPERVISOR-VEHICLE-STOCK: inside إدارة الفان the
 * supervisor sees what is in each vehicle, resolves the morning
 * count (keep / return all / return part), returns part/all
 * directly when no count is owed and no trip is open, and loads
 * more on top through the load-permit screen on the same rep.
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
  it('shows vehicle stock, counts the morning goods and returns part', async () => {
    mockList.mockResolvedValue([deferredVehicle]);
    mockCount.mockResolvedValue({
      ok: true,
      shortageCost: 0,
      overageCost: 0,
      returnedItems: 1,
    });
    renderPanel();

    expect(await screen.findByText(/جرد صباحي معلّق/)).toBeTruthy();
    expect(screen.getByText(/في العربية 10/)).toBeTruthy();
    fireEvent.click(screen.getByText('عمل الجرد'));
    expect(screen.getByText(/صنف أ \(دفتري 10\)/)).toBeTruthy();
    // Load-more is locked until the count resolves.
    expect((screen.getByText('تحميل إضافي على العربية') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('المعدود صنف أ'), {
      target: { value: '9' },
    });
    fireEvent.click(screen.getByLabelText(/إرجاع جزء للمخزن/));
    fireEvent.change(screen.getByLabelText('يرجع صنف أ'), {
      target: { value: '4' },
    });
    fireEvent.click(screen.getByText('تأكيد الجرد'));

    await waitFor(() => expect(mockCount).toHaveBeenCalled());
    expect(mockCount).toHaveBeenCalledWith(101, {
      countedStock: [{ productId: 1, countedQty: 9 }],
      returnMode: 'return_part',
      returnStock: [{ productId: 1, qty: 4 }],
    });
  });

  it('returns all directly with warehouse + supervisor password, and loads more on the same rep', async () => {
    mockList.mockResolvedValue([{ ...deferredVehicle, pendingDeferredCount: null }]);
    mockReturn.mockResolvedValue({
      ok: true,
      docNo: 'VLR-261227-0001',
      returnedItems: 1,
    });
    const { onLoadMore } = renderPanel();

    expect(await screen.findByText(/في العربية 10/)).toBeTruthy();
    fireEvent.click(screen.getByText('تحميل إضافي على العربية'));
    expect(onLoadMore).toHaveBeenCalledWith(101);

    expect(screen.getByText('مخزون السيارات الحالي')).toBeTruthy();
    expect(screen.queryByLabelText('يرجع صنف أ')).toBeNull();
    fireEvent.click(screen.getByText('إرجاع الكل للمخزن'));
    expect((screen.getByLabelText('يرجع صنف أ') as HTMLInputElement).value).toBe('10');
    // No open trip: no offline-sync warning.
    expect(screen.queryByText(/مزامنة كل معاملات الأوفلاين/)).toBeNull();
    fireEvent.click(screen.getByText('إبقاء الكل في العربية'));
    expect(screen.queryByLabelText('يرجع صنف أ')).toBeNull();
  });

  it('warns about offline sync before return-all while a trip is open', async () => {
    mockList.mockResolvedValue([
      {
        ...deferredVehicle,
        pendingDeferredCount: null,
        openTrip: { tripId: 56, openedAt: '2026-12-28T08:00:00.000Z' },
      },
    ]);
    mockReturn.mockResolvedValue({ ok: true, docNo: 'VLR-261228-0001', returnedItems: 1 });
    renderPanel();

    expect(await screen.findByText(/رحلة مفتوحة #56/)).toBeTruthy();
    // Warning appears when return-all is chosen, before confirming.
    expect(screen.queryByText(/مزامنة كل معاملات الأوفلاين/)).toBeNull();
    fireEvent.click(screen.getByText('إرجاع الكل للمخزن'));
    expect(screen.getByText(/مزامنة كل معاملات الأوفلاين/)).toBeTruthy();
    expect(screen.getByText(/لسه ما اتزامنش مش ظاهر/)).toBeTruthy();
    // Return-part is not return-all: warning goes away.
    fireEvent.click(screen.getByText('إرجاع أصناف مختارة'));
    expect(screen.queryByText(/مزامنة كل معاملات الأوفلاين/)).toBeNull();
  });
});
