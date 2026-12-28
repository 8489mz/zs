/* INV-VAN-SUGGESTED-ORDER-UNIT — "repeat the usual order" dropped
 * the previous order's unit: handleLoadSuggestedOrder added every
 * suggested line to the cart in the default sale unit and capped the
 * quantity with Math.min(van stock in pieces, suggested qty in the
 * sale unit), so a usual order of 2 cartons became 2 PIECES in the
 * cart (150.00 instead of 1800.00 at 75.00 a piece, 12 pieces a
 * carton), and a usual order of 5 cartons against 24 pieces on the
 * van was capped to 5 pieces instead of the 2 cartons the van can
 * actually fill. The suggested-order endpoint already returns the
 * previous line's unitName and unitMultiplier per item; the tab
 * ignored both.
 *
 * Cases, all with the GPS flag OFF (no geolocation in this
 * environment) and a real page render with the data layer stubbed
 * at the module boundary, driven exactly as a rep drives it:
 * (1) previous order 2 cartons, van stock 24 pieces -> the cart
 * holds 2 cartons at the carton price (900.00 a carton, 1800.00
 * total), not 2 pieces. (2) previous order 5 cartons, van stock
 * 24 pieces -> the cap is computed in the sale unit, so only the
 * 2 cartons the van can fill are added (1800.00), not 5 pieces.
 * (3) previous order 2 cartons, van stock 5 pieces (less than one
 * full carton) -> nothing is added and the missing-stock warning
 * fires, naming the product and the van qty; the cart stays empty
 * instead of silently adding pieces. (4) a second press with the
 * usual order already in the cart -> an explicit info toast says
 * so and the cart is not doubled (pre-fix this press was a silent
 * no-op). (5) van stock 0 (the product is absent from the trip
 * inventory) -> the warning names the product with van qty 0 and
 * the cart stays empty. (6) the suggested-order request fails
 * (403) -> the error toast fires, the cart stays empty and the
 * button is re-enabled for a retry.
 *
 * The page is rendered for real with its data layer stubbed at the
 * module boundary; the rep picks the customer through the sale tab
 * combobox and taps the repeat-usual-order button exactly as on
 * the phone. The mock for getCustomerSuggestedOrder matches the
 * real return shape (van-sales-fraud-promotions.ts:41).
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import VanSalesMobilePage from './VanSalesMobilePage';
import { toast } from '@/shared/components/system-alert';
import { createTestQueryClient } from '@/test/test-query-client';

// jsdom has no Element.scrollIntoView; the shared CustomSelect calls it
// when its dropdown opens.
window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

const CUSTOMER_NAME = 'محل اختبار تجريبي';
const CUSTOMER_PICKER_PLACEHOLDER = 'اختر المحل / العميل من القائمة';
const PRODUCT_NAME = 'صنف اختبار';
const PIECE_PRICE = 75;
const CARTON_MULTIPLIER = 12;
const CARTON_PRICE = PIECE_PRICE * CARTON_MULTIPLIER;

const { currentRep, mockCheckInVisit, mockCheckOutVisit, mockGetActiveTrip, mockGetCustomerSuggestedOrder, mockExecuteSale, mockRecordCollection } = vi.hoisted(() => ({
  currentRep: { value: null as any },
  mockCheckInVisit: vi.fn(),
  mockCheckOutVisit: vi.fn(),
  mockGetActiveTrip: vi.fn(),
  mockGetCustomerSuggestedOrder: vi.fn(),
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

vi.mock('@/shared/api/delivery-reps.api', () => ({
  driverPortalApi: {
    getStoredSession: () => ({ token: 'driver-token', rep: currentRep.value }),
    getStoredMustChangePin: () => false,
    refreshStoredSession: vi.fn().mockResolvedValue(null),
    logout: vi.fn(),
  },
}));

vi.mock('../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getActiveTrip: mockGetActiveTrip,
      listMyRequisitions: vi.fn().mockResolvedValue([]),
      getMyItinerary: vi.fn().mockResolvedValue([]),
      getDriverFuelLogs: vi.fn().mockResolvedValue([]),
      getDriverMaintenanceAlerts: vi.fn().mockResolvedValue([]),
      getWarehouses: vi.fn().mockResolvedValue([]),
      getAvailableProducts: vi.fn().mockResolvedValue([]),
      getTripExpenses: vi.fn().mockResolvedValue({ expenses: [], totalExpenses: 0 }),
      getTripPackagingMovements: vi.fn().mockResolvedValue([]),
      getPeerReps: vi.fn().mockResolvedValue([]),
      getDriverTransfers: vi.fn().mockResolvedValue([]),
      getCustomerLastSoldPrices: vi.fn().mockResolvedValue({ lastPrices: {} }),
      getCustomerSuggestedOrder: mockGetCustomerSuggestedOrder,
      checkInVisit: mockCheckInVisit,
      checkOutVisit: mockCheckOutVisit,
      openTrip: vi.fn(),
      settleTrip: vi.fn(),
      recordCollection: mockRecordCollection,
      executeSale: mockExecuteSale,
      cancelMyRequisition: vi.fn(),
      // INV-VAN-SALES-MOCK-IMPORT-ORIGINAL: the page renders VanSaleTab,
      // whose 250ms promo timer calls this whenever the cart is
      // non-empty; the stub matches the real return shape
      // (van-sales-fraud-promotions.ts:124) and keeps the path hermetic.
      evaluateCartPromotions: vi.fn().mockResolvedValue({
        ok: true,
        appliedPromotions: [],
        bonusItemsToAdd: [],
        totalPromotionalDiscount: 0,
        upsellNudges: [],
      }),
      getTripDueByDay: vi.fn().mockResolvedValue({
        ok: true,
        tripId: 0,
        businessDay: null,
        timezone: '',
        days: [],
        totalDue: 0,
      }),
    },
  };
});

vi.mock('../offline/van-sales-offline.db', () => ({
  vanOfflineDb: {
    getPendingCount: vi.fn().mockResolvedValue(0),
    getOfflineActiveTrip: vi.fn().mockResolvedValue(null),
    getPendingOutbox: vi.fn().mockResolvedValue([]),
    getItinerary: vi.fn().mockResolvedValue([]),
    saveSnapshot: vi.fn().mockResolvedValue(undefined),
    saveItinerary: vi.fn().mockResolvedValue(undefined),
    saveRequisitionCatalog: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../offline/van-sync.engine', () => ({
  vanSyncEngine: {
    startAutoSyncListener: vi.fn().mockReturnValue(() => {}),
    syncAll: vi.fn().mockResolvedValue({ syncedCount: 0, failedCount: 0, errors: [] }),
  },
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn().mockResolvedValue(false),
}));

// Van stock is counted in PIECES (INV-VAN-PIECE-COUNT-BASIS); the
// item carries both sale units so the cart can switch between them.
function saleItem(vanQtyPieces: number) {
  return {
    productId: 5,
    productName: PRODUCT_NAME,
    barcode: '000005',
    qty: vanQtyPieces,
    costPrice: 50,
    retailPrice: PIECE_PRICE,
    availableUnits: [
      { id: 1, name: 'قطعة', multiplier: 1, isBase: true },
      { id: 2, name: 'كرتونة', multiplier: CARTON_MULTIPLIER, isBase: false },
    ],
  };
}

function activeTripResponse(inventory: any[] = []) {
  return {
    hasActiveTrip: true,
    trip: {
      id: 5,
      repId: 37,
      repName: 'مندوب اختبار فان',
      vanLocationId: 1,
      vanLocationName: 'سيارة مندوب: مندوب اختبار فان',
      sourceWarehouseId: 1,
      sourceWarehouseName: 'الفرع الرئيسي',
      status: 'open',
      openedAt: '2026-11-13T07:00:00.000Z',
      loadedAmount: 0,
      salesAmount: 0,
      cashCollected: 0,
      creditSales: 0,
      returnsAmount: 0,
    },
    inventory,
    customers: [{ id: 1, name: CUSTOMER_NAME, phone: '01099990002', balance: 0 }],
    recentSales: [],
  };
}

// The suggested-order payload in the real return shape: the previous
// order's line qty is expressed in its sale unit (cartons here), with
// that unit's name and conversion factor alongside.
function suggestedOrderResponse(suggestedQtyCartons: number, availableVanQty: number) {
  return {
    ok: true,
    customerId: 1,
    lastOrderDocNo: 'VAN-261113-0001',
    lastOrderDate: '2026-11-13T07:00:00.000Z',
    hasPreviousOrders: true,
    items: [
      {
        productId: 5,
        productName: PRODUCT_NAME,
        suggestedQty: suggestedQtyCartons,
        unitPrice: CARTON_PRICE,
        unitName: 'كرتونة',
        unitMultiplier: CARTON_MULTIPLIER,
        barcode: '000005',
        availableVanQty,
        isAvailableInVan: availableVanQty > 0,
      },
    ],
  };
}

function renderPage() {
  const queryClient = createTestQueryClient();
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <VanSalesMobilePage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

async function pickCustomer() {
  // INV-VAN-REFRESH-LANDS-ROUTE: the portal lands on خط السير now.
  fireEvent.click((await screen.findAllByText('فاتورة بيع'))[0]);
  const picker = await screen.findByPlaceholderText(CUSTOMER_PICKER_PLACEHOLDER);
  fireEvent.click(picker);
  const option = await screen.findByText(CUSTOMER_NAME);
  fireEvent.click(option);
}

async function loadSuggestedOrder() {
  fireEvent.click(await screen.findByText('تكرار الطلب المعتاد'));
}

function repWithGpsOff() {
  return {
    id: 37,
    name: 'مندوب اختبار فان',
    phone: '01099990001',
    tenantId: 'test10k',
    isVanRep: true,
    vanLocationId: 1,
    permissions: { require_gps_on_visit: false },
  };
}

describe('VanSalesMobilePage repeat usual order keeps the previous order unit (INV-VAN-SUGGESTED-ORDER-UNIT)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockCheckInVisit.mockResolvedValue({ ok: true, visitId: 1, customerName: CUSTOMER_NAME, geofence: null, checkInAt: '2026-11-13T07:00:00.000Z' });
    mockCheckOutVisit.mockResolvedValue({ ok: true, visitId: 1, dwellTimeSeconds: 0, dwellTimeMinutes: 0 });
    currentRep.value = repWithGpsOff();
  });

  it('(1) previous order of 2 cartons: the cart holds 2 cartons at the carton price, not 2 pieces', async () => {
    mockGetActiveTrip.mockResolvedValue(activeTripResponse([saleItem(24)]));
    mockGetCustomerSuggestedOrder.mockResolvedValue(suggestedOrderResponse(2, 24));
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    await loadSuggestedOrder();

    expect(mockGetCustomerSuggestedOrder).toHaveBeenCalledWith(1);
    // 2 cartons x 900.00 a carton — 2 pieces would total 150.00.
    await screen.findByText('إتمام البيع والسداد (1800.00 ج.م)');
    expect(screen.getByDisplayValue('كرتونة (12)')).toBeTruthy();
    expect(screen.getByText('900.00 ج.م / كرتونة')).toBeTruthy();
    // The stepper itself shows the quantity in the sale unit: 2.
    // INV-VAN-TYPED-QTY: the qty is a typed input, so read its value.
    const stepper = screen.getByTitle('زيادة الكمية').parentElement;
    const qtyInput = stepper?.querySelector<HTMLInputElement>(
      'input[data-van-qty-input="true"]',
    );
    expect(qtyInput?.value).toBe('2');
  });

  it('(2) previous order of 5 cartons against 24 pieces on the van: the cap is computed in cartons, so 2 cartons are added', async () => {
    mockGetActiveTrip.mockResolvedValue(activeTripResponse([saleItem(24)]));
    mockGetCustomerSuggestedOrder.mockResolvedValue(suggestedOrderResponse(5, 24));
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    await loadSuggestedOrder();

    // 24 pieces fill 2 cartons — the old mixed-unit cap added 5 pieces (375.00).
    await screen.findByText('إتمام البيع والسداد (1800.00 ج.م)');
    expect(screen.queryByText('إتمام البيع والسداد (375.00 ج.م)')).toBeNull();
    expect(screen.getByDisplayValue('كرتونة (12)')).toBeTruthy();
  });

  it('(3) previous order of 2 cartons against 5 pieces on the van: less than one full carton is not added, and the missing-stock warning fires', async () => {
    mockGetActiveTrip.mockResolvedValue(activeTripResponse([saleItem(5)]));
    mockGetCustomerSuggestedOrder.mockResolvedValue(suggestedOrderResponse(2, 5));
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    await loadSuggestedOrder();

    await waitFor(() => expect(vi.mocked(toast.warning)).toHaveBeenCalled());
    // The warning names the line the van cannot fill and its van
    // qty, not a bare count.
    expect(vi.mocked(toast.warning)).toHaveBeenCalledWith(expect.stringContaining(`${PRODUCT_NAME} (متاح بالسيارة: 5)`));
    // The cart stays empty: no checkout button at all — the old code
    // silently added 2 pieces instead.
    expect(screen.queryByText(/إتمام البيع والسداد/)).toBeNull();
  });

  it('(4) second press with the usual order already in the cart: explicit info toast, cart not doubled', async () => {
    mockGetActiveTrip.mockResolvedValue(activeTripResponse([saleItem(24)]));
    mockGetCustomerSuggestedOrder.mockResolvedValue(suggestedOrderResponse(2, 24));
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    await loadSuggestedOrder();
    await screen.findByText('إتمام البيع والسداد (1800.00 ج.م)');

    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.info).mockClear();
    vi.mocked(toast.warning).mockClear();
    await loadSuggestedOrder();

    // Pre-fix this press added nothing and said nothing.
    await waitFor(() => expect(vi.mocked(toast.info)).toHaveBeenCalledWith('الطلب المعتاد موجود بالسلة بالفعل'));
    expect(vi.mocked(toast.success)).not.toHaveBeenCalledWith(expect.stringContaining('تم إدراج'));
    expect(vi.mocked(toast.warning)).not.toHaveBeenCalled();
    expect(screen.getByText('إتمام البيع والسداد (1800.00 ج.م)')).toBeTruthy();
  });

  it('(5) van stock 0: the warning names the product with van qty 0 and the cart stays empty', async () => {
    // The active-trip inventory filters qty > 0, so a product with
    // no van stock is absent from it entirely.
    mockGetActiveTrip.mockResolvedValue(activeTripResponse([]));
    mockGetCustomerSuggestedOrder.mockResolvedValue(suggestedOrderResponse(1, 0));
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    await loadSuggestedOrder();

    await waitFor(() => expect(vi.mocked(toast.warning)).toHaveBeenCalled());
    expect(vi.mocked(toast.warning)).toHaveBeenCalledWith(expect.stringContaining(`${PRODUCT_NAME} (متاح بالسيارة: 0)`));
    expect(vi.mocked(toast.success)).not.toHaveBeenCalledWith(expect.stringContaining('تم إدراج'));
    expect(screen.queryByText(/إتمام البيع والسداد/)).toBeNull();
  });

  it('(6) suggested-order request fails with 403: error toast, empty cart, button re-enabled', async () => {
    mockGetActiveTrip.mockResolvedValue(activeTripResponse([saleItem(24)]));
    mockGetCustomerSuggestedOrder.mockRejectedValue(
      Object.assign(new Error('هذا العميل غير مسند إليك'), { status: 403 }),
    );
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    await loadSuggestedOrder();

    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalledWith('هذا العميل غير مسند إليك'));
    expect(screen.queryByText(/إتمام البيع والسداد/)).toBeNull();
    const button = (await screen.findByText('تكرار الطلب المعتاد')).closest('button');
    expect(button?.disabled).toBe(false);
  });
});
