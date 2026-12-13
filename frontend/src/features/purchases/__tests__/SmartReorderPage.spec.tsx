import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { purchasesApi, type ReorderAnalysisResult } from '../api/purchases.api';
import { SmartReorderPage } from '../pages/SmartReorderPage';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback || _key, i18n: { language: 'ar' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../api/purchases.api', () => ({
  purchasesApi: {
    getReorderSuggestions: vi.fn(),
    generateDraftOrders: vi.fn(),
    executeInternalReplenishment: vi.fn(),
  },
}));

const MOCK_RESULT: ReorderAnalysisResult = {
  summary: {
    totalMonitoredProducts: 10,
    needsReorderCount: 2,
    outOfStockCount: 1,
    criticalCount: 1,
    warningCount: 0,
    healthyCount: 8,
    overstockedCount: 0,
    totalEstimatedProcurementCost: 3000,
    suppliersCount: 2,
    daysAnalysis: 14,
    targetCoverageDays: 30,
    warehouseTripsCount: 1,
    urgentTransferItemsCount: 1,
    coLoadTransferItemsCount: 1,
    totalTransferQty: 63,
    imminentCount: 0,
    targetCoverDays: 4,
  },
  shopLocations: [{ id: 10, name: 'صالة المحل' }],
  reserveWarehouses: [{ id: 20, name: 'المخزن الرئيسي' }],
  warehouseTrips: [
    {
      sourceWarehouseId: 20,
      sourceWarehouseName: 'المخزن الرئيسي',
      targetShopLocationId: 10,
      targetShopLocationName: 'صالة المحل',
      urgentItems: [
        {
          productId: 1,
          productName: 'شاي ليبتون',
          barcode: 'B1',
          shopLocationId: 10,
          shopLocationName: 'صالة المحل',
          sourceWarehouseId: 20,
          sourceWarehouseName: 'المخزن الرئيسي',
          reason: 'urgent',
          shopAvailQty: 0,
          shopMinQty: 10,
          sourceAvailQty: 100,
          dailyVelocity: 10,
          shopDaysOfCover: 0,
          shopHoursOfCover: 0,
          suggestedQty: 48,
          coversDays: 4.8,
          cartonName: 'كرتونة',
          cartonMultiplier: 12,
          cartonsCount: 4,
          isSplitAcrossWarehouses: false,
          isShopZero: true,
        },
      ],
      coLoadItems: [
        {
          productId: 2,
          productName: 'قهوة عميد',
          barcode: 'B2',
          shopLocationId: 10,
          shopLocationName: 'صالة المحل',
          sourceWarehouseId: 20,
          sourceWarehouseName: 'المخزن الرئيسي',
          reason: 'co_load',
          shopAvailQty: 25,
          shopMinQty: 5,
          sourceAvailQty: 100,
          dailyVelocity: 10,
          shopDaysOfCover: 2.5,
          shopHoursOfCover: 60,
          suggestedQty: 15,
          coversDays: 4,
          isSplitAcrossWarehouses: false,
          isShopZero: false,
        },
      ],
      totalItemsCount: 2,
      totalSuggestedQty: 63,
    },
  ],
  supplierGroups: [
    {
      supplierId: 5,
      supplierName: 'شركة التوريدات',
      supplierPhone: '01001234567',
      leadTimeDays: 3,
      itemsCount: 1,
      criticalCount: 1,
      totalSuggestedQty: 100,
      totalEstimatedCost: 3000,
      items: [
        {
          productId: 3,
          name: 'حليب جهينة',
          barcode: 'B3',
          categoryName: 'ألبان',
          currentStock: 2,
          minStock: 15,
          costPrice: 30,
          retailPrice: 42,
          qtySoldPeriod: 0,
          dailyRunRate: 0,
          daysRemaining: null,
          leadTimeDays: 3,
          leadTimeDemand: 0,
          safetyStock: 15,
          reorderPoint: 15,
          urgency: 'critical',
          needsReorder: true,
          suggestedQty: 100,
          estimatedTotalCost: 3000,
          supplierId: 5,
          supplierName: 'شركة التوريدات',
          supplierPhone: '01001234567',
          defaultLocationId: 10,
          incomingPoQty: 20,
        },
      ],
    },
    {
      supplierId: null,
      supplierName: 'مورد غير محدد',
      supplierPhone: '',
      leadTimeDays: 3,
      itemsCount: 1,
      criticalCount: 1,
      totalSuggestedQty: 10,
      totalEstimatedCost: 0,
      items: [
        {
          productId: 4,
          name: 'صنف بلا مورد',
          barcode: 'B4',
          categoryName: '',
          currentStock: 0,
          minStock: 5,
          costPrice: 0,
          retailPrice: 0,
          qtySoldPeriod: 0,
          dailyRunRate: 0,
          daysRemaining: null,
          leadTimeDays: 3,
          leadTimeDemand: 0,
          safetyStock: 5,
          reorderPoint: 5,
          urgency: 'out_of_stock',
          needsReorder: true,
          suggestedQty: 10,
          estimatedTotalCost: 0,
          supplierId: null,
          supplierName: 'مورد غير محدد',
          supplierPhone: '',
          defaultLocationId: null,
        },
      ],
    },
  ],
  allSuggestions: [],
};

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <SmartReorderPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('SmartReorderPage (Unified 2-Tab Hub)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(purchasesApi.getReorderSuggestions).mockResolvedValue(MOCK_RESULT);
    vi.mocked(purchasesApi.executeInternalReplenishment).mockResolvedValue({
      ok: true,
      transferId: 55,
      docNo: 'TR-261213-0055',
      status: 'received',
      itemsCount: 2,
      totalQty: 63,
    });
    vi.mocked(purchasesApi.generateDraftOrders).mockResolvedValue({
      ok: true,
      count: 1,
      skippedAlreadyInDraftCount: 0,
      createdOrders: [
        {
          id: 99,
          docNo: 'PO-261213-0099',
          orderNumber: 'PO-261213-0099',
          supplierId: 5,
          supplierName: 'شركة التوريدات',
          total: 3000,
          itemsCount: 1,
          status: 'draft',
          lifecycleStatus: 'purchase_order',
        },
      ],
    });
  });

  it('renders Warehouse Trips tab with Urgent + Co-Load items, RTL stepper [+][-], and executes transfer', async () => {
    renderPage();

    expect(await screen.findByText(/المخزن الرئيسي ← صالة المحل/)).toBeTruthy();
    expect(screen.getByText('شاي ليبتون')).toBeTruthy();
    expect(screen.getByText('قهوة عميد')).toBeTruthy();
    expect(screen.getByText('عاجل (سحب فوري)')).toBeTruthy();
    expect(screen.getByText('بالمرة من نفس المخزن')).toBeTruthy();

    // Verify RTL Stepper order: [+] comes BEFORE [-] in DOM
    const plusBtn = screen.getByLabelText('زيادة كمية شاي ليبتون');
    const minusBtn = screen.getByLabelText('إنقاص كمية شاي ليبتون');
    expect(Boolean(plusBtn.compareDocumentPosition(minusBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Execute transfer trip
    fireEvent.click(screen.getByText('اعتماد إذن التحويل وطباعة كشف التحميل'));
    await waitFor(() => {
      expect(purchasesApi.executeInternalReplenishment).toHaveBeenCalledWith(
        expect.objectContaining({ fromLocationId: 20, toLocationId: 10 }),
      );
    });
  });

  it('renders Supplier Purchases tab with dash for null daysRemaining and disables unassigned supplier checkboxes', async () => {
    renderPage();
    await screen.findByText(/المخزن الرئيسي ← صالة المحل/);

    fireEvent.click(screen.getByRole('tab', { name: /طلبات الشراء من الموردين/ }));

    expect(await screen.findByText('شركة التوريدات')).toBeTruthy();
    expect(screen.getByText('حليب جهينة')).toBeTruthy();
    expect(screen.getByText('قيد التوريد (PO): +20')).toBeTruthy();
    expect(screen.queryByText('365 يوم')).toBeNull();
    expect(screen.getByText('حدد مورد أولاً من شاشة الأصناف')).toBeTruthy();

    // Unassigned supplier checkboxes must be disabled and NOT counted in "توليد أوامر شراء لجميع المحددين (1)"
    expect(screen.getByText(/توليد أوامر شراء لجميع المحددين \(1\)/)).toBeTruthy();
  });

  it('displays Info Banner in untracked_inventory_mode and toggles optional zero/untracked filter', async () => {
    vi.mocked(purchasesApi.getReorderSuggestions).mockResolvedValue({
      ...MOCK_RESULT,
      inventoryMode: 'untracked_inventory_mode',
      untrackedInventoryMode: true,
      warehouseTrips: [],
      supplierGroups: [],
      allSuggestions: [],
      reserveWarehouses: [],
      summary: {
        ...MOCK_RESULT.summary,
        untrackedInventoryMode: true,
        excludedUntrackedZeroCount: 12,
        needsReorderCount: 0,
        outOfStockCount: 0,
        warehouseTripsCount: 0,
      },
    });

    renderPage();

    expect(
      await screen.findByText(/المنشأة تعمل حالياً بدون أرصدة مخزنية مسجلة/),
    ).toBeTruthy();

    const toggle = screen.getByLabelText(/إظهار الأصناف الصفرية\/غير المجرودة/) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText('12 مستبعدة افتراضياً')).toBeTruthy();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(purchasesApi.getReorderSuggestions).toHaveBeenLastCalledWith(
        expect.objectContaining({ includeUntrackedZeroStock: true }),
      );
    });
  });
});
