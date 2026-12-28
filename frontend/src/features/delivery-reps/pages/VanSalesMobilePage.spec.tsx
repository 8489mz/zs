/* INV-VAN-GPS-FLAG-OFF-VISIT — the customer-pick GPS gate never consulted
 * the rep's per-rep GPS flag: picking a customer always ran the visit-start
 * GPS capture, and with no coordinates the mandatory dialog opened, so a rep
 * whose admin had switched GPS off could never select a customer at all
 * (live 2026-11-13: flag unticked and confirmed unchecked, dialog still
 * opened 3x in both pickers across two fresh sessions).
 *
 * Cases: (1) flag explicitly OFF -> picking a customer starts the visit
 * without coordinates: no GPS dialog, the customer is selected, and the
 * visit check-in goes out with no latitude/longitude. (2) flag ON +
 * geolocation unavailable -> the dialog still opens (safety property kept).
 * (3) flag missing entirely -> mandatory, same as ON (default stays
 * mandatory; only an explicit OFF opts out).
 *
 * The page is rendered for real with its data layer stubbed at the module
 * boundary, and the customer is picked through the sale tab combobox,
 * exactly as a rep does. The geolocation API is absent in this environment,
 * which is the failure the ON/missing cases pin.
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VanSalesMobilePage from './VanSalesMobilePage';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { createTestQueryClient } from '@/test/test-query-client';
import { useAuthStore } from '@/stores/auth-store';
import type { AuthUser } from '@/types/auth';

// jsdom has no Element.scrollIntoView; the shared CustomSelect calls it
// when its dropdown opens.
window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

const GPS_DIALOG_TITLE = 'تفعيل خدمة تحديد المواقع (GPS) إلزامي';
const CUSTOMER_NAME = 'محل اختبار تجريبي';
const CUSTOMER_PICKER_PLACEHOLDER = 'اختر المحل / العميل من القائمة';

const { currentRep, mockCheckInVisit, mockCheckOutVisit, mockGetActiveTrip, mockGetMyItinerary, mockRecordCollection, mockExecuteSale } = vi.hoisted(() => ({
  currentRep: { value: null as any },
  mockCheckInVisit: vi.fn(),
  mockCheckOutVisit: vi.fn(),
  mockGetActiveTrip: vi.fn(),
  mockGetMyItinerary: vi.fn().mockResolvedValue([]),
  mockRecordCollection: vi.fn(),
  mockExecuteSale: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      _key: string,
      fallback?: string | ({ defaultValue?: string } & Record<string, string | undefined>),
    ) =>
      typeof fallback === 'object'
        ? (fallback.defaultValue ?? _key).replace(
            /\{\{(\w+)\}\}/g,
            (_m, name: string) => String(fallback[name] ?? ''),
          )
        : (fallback ?? _key),
    i18n: { language: 'ar' },
  }),
  // The page's import graph loads the app i18n setup, which registers
  // this plugin at module load; the stub carries the plugin shape the
  // registry validates, and its init is a no-op.
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/shared/api/delivery-reps.api', () => ({
  driverPortalApi: {
    getStoredSession: () => ({ token: 'driver-token', rep: currentRep.value }),
    getStoredMustChangePin: () => false,
    // INV-VAN-REP-PERMISSIONS-RELOAD (5836d1d0): useVanShell reloads the
    // session from the server once when the portal opens; the stub
    // resolves null (no fresh session) so the stored session is kept
    // and these tests stay about visits, not the reload.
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
      getMyItinerary: mockGetMyItinerary,
      getDriverFuelLogs: vi.fn().mockResolvedValue([]),
      getDriverMaintenanceAlerts: vi.fn().mockResolvedValue([]),
      getWarehouses: vi.fn().mockResolvedValue([]),
      getAvailableProducts: vi.fn().mockResolvedValue([]),
      getTripExpenses: vi.fn().mockResolvedValue({ expenses: [], totalExpenses: 0 }),
      getTripPackagingMovements: vi.fn().mockResolvedValue([]),
      getPeerReps: vi.fn().mockResolvedValue([]),
      getDriverTransfers: vi.fn().mockResolvedValue([]),
      getCustomerLastSoldPrices: vi.fn().mockResolvedValue({ lastPrices: {} }),
      getCustomerSuggestedOrder: vi.fn().mockResolvedValue({ items: [] }),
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
      // INV-VAN-SALES-MOCK-IMPORT-ORIGINAL: useVanSettle's per-day due
      // query calls this whenever a trip is open; without the override
      // the spread would leave the real network call in place.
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
    purgeLegacySupervisorPins: vi.fn().mockResolvedValue({ outboxRecords: 0, metaRecords: 0, localStorageKeys: 0 }),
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

function activeTripResponse(balance = 0, inventory: any[] = []) {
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
    customers: [{ id: 1, name: CUSTOMER_NAME, phone: '01099990002', balance }],
    recentSales: [],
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

async function goToSaleTab() {
  if (!screen.queryByPlaceholderText(CUSTOMER_PICKER_PLACEHOLDER)) {
    fireEvent.click((await screen.findAllByText('فاتورة بيع'))[0]);
  }
  return screen.findByPlaceholderText(CUSTOMER_PICKER_PLACEHOLDER);
}

async function pickCustomer() {
  const picker = await goToSaleTab();
  fireEvent.click(picker);
  const option = await screen.findByText(CUSTOMER_NAME);
  fireEvent.click(option);
}

function repWithFlag(flag: boolean | undefined) {
  const rep: any = {
    id: 37,
    name: 'مندوب اختبار فان',
    phone: '01099990001',
    tenantId: 'test10k',
    isVanRep: true,
    vanLocationId: 1,
  };
  if (flag !== undefined) rep.permissions = { require_gps_on_visit: flag };
  return rep;
}

describe('VanSalesMobilePage GPS flag', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockCheckInVisit.mockResolvedValue({ ok: true, visitId: 1, customerName: CUSTOMER_NAME, geofence: null, checkInAt: '2026-11-13T07:00:00.000Z' });
    mockCheckOutVisit.mockResolvedValue({ ok: true, visitId: 1, dwellTimeSeconds: 0, dwellTimeMinutes: 0 });
    mockGetActiveTrip.mockResolvedValue(activeTripResponse());
  });

  it('(1) flag explicitly OFF: picking a customer starts the visit without GPS — no dialog, customer selected, check-in without coordinates', async () => {
    currentRep.value = repWithFlag(false);
    renderPage();
    await pickCustomer();

    // The selected-customer card renders only once the pick succeeds.
    await screen.findByText('تغيير العميل');
    expect(screen.queryByText(GPS_DIALOG_TITLE)).toBeNull();
    expect(mockCheckInVisit).toHaveBeenCalledTimes(1);
    const payload = mockCheckInVisit.mock.calls[0][0];
    expect(payload.customerId).toBe(1);
    expect(payload.customerName).toBe(CUSTOMER_NAME);
    expect(payload.latitude).toBeUndefined();
    expect(payload.longitude).toBeUndefined();
  });

  it('(2) flag ON + geolocation unavailable: the mandatory GPS dialog still opens and the customer is not selected', async () => {
    currentRep.value = repWithFlag(true);
    renderPage();
    await pickCustomer();

    await screen.findByText(GPS_DIALOG_TITLE);
    expect(screen.queryByText('تغيير العميل')).toBeNull();
    expect(mockCheckInVisit).not.toHaveBeenCalled();
  });

  it('(3) flag missing: GPS stays mandatory — the dialog opens', async () => {
    currentRep.value = repWithFlag(undefined);
    renderPage();
    await pickCustomer();

    await screen.findByText(GPS_DIALOG_TITLE);
    expect(screen.queryByText('تغيير العميل')).toBeNull();
  });
});

/* INV-VAN-COLLECTION-GUARD-CONTINUATION — the collection and invoice
 * submit guards read React state `activeVisit` only and, when no visit
 * was live, warned + called handleStartVisit WITHOUT passing the submit
 * as its onSuccess continuation — so the first attempt was always
 * discarded. Every sale auto-ENDS the visit, and the Collection tab's
 * picker never starts one, so after every sale the rep's first
 * collection attempt could never succeed (live 2026-11-13: the 288.00
 * collection after the credit sale needed a second tap).
 *
 * Cases: (1) flag OFF + a real sale completed (visit auto-ended) ->
 * the first collection attempt for the same customer succeeds.
 * (2) flag OFF + no visit at all -> the first attempt succeeds and
 * no GPS warning is shown. (3) flag ON + geolocation absent -> still
 * refused, the GPS dialog opens, nothing recorded (safety pin).
 * (4) flag ON + stubbed geolocation -> succeeds with the captured
 * coordinates sent. (5) invoice-guard parity: flag OFF + visit ended
 * after picking -> the checkout opens on the first submit attempt.
 *
 * The page is rendered for real with its data layer stubbed at the
 * module boundary; the rep drives the sale tab, the collection tab
 * and the checkout modal exactly as on the phone.
 */
const SALE_ITEM = {
  productId: 5,
  productName: 'صنف اختبار',
  barcode: '000005',
  qty: 10,
  costPrice: 50,
  retailPrice: 75,
};
const COLLECTION_AMOUNT = 240;
const STUB_LAT = 30.0444;
const STUB_LNG = 31.2357;

const mockSystemConfirm = vi.mocked(systemConfirm);

describe('VanSalesMobilePage collection/invoice submit guards', () => {
  beforeEach(() => {
    // NOTE: this describe does NOT inherit the GPS describe's
    // beforeEach — it must reset the same state itself. In
    // particular localStorage.clear() is load-bearing: the page
    // restores an active visit from 'zs_van_active_visit' on mount,
    // so a visit saved by one test would make the next test's guard
    // see a live visit and pass spuriously.
    localStorage.clear();
    vi.clearAllMocks();
    mockCheckInVisit.mockResolvedValue({ ok: true, visitId: 1, customerName: CUSTOMER_NAME, geofence: null, checkInAt: '2026-11-13T07:00:00.000Z' });
    mockCheckOutVisit.mockResolvedValue({ ok: true, visitId: 1, dwellTimeSeconds: 0, dwellTimeMinutes: 0 });
    mockRecordCollection.mockResolvedValue({
      ok: true,
      receiptNo: 'COL-261113-0001',
      amount: COLLECTION_AMOUNT,
      customerName: CUSTOMER_NAME,
      newBalance: 0,
    });
    mockExecuteSale.mockResolvedValue({
      ok: true,
      saleId: 1,
      docNo: 'VAN-261113-0001',
      total: 75,
      paymentMethod: 'cash',
      cashPaid: 75,
      creditOwed: 0,
      customerName: CUSTOMER_NAME,
      itemsCount: 1,
    });
    mockSystemConfirm.mockResolvedValue(false);
    mockGetActiveTrip.mockResolvedValue(activeTripResponse(COLLECTION_AMOUNT, [SALE_ITEM]));
  });

  afterEach(() => {
    // Case (4) stubs geolocation on the navigator; restore the
    // absent-by-default state so later tests see the real environment.
    if ((navigator as any).geolocation) {
      delete (navigator as any).geolocation;
    }
  });

  async function goToCollectionTab() {
    fireEvent.click(screen.getByText('تحصيل / مرتجع'));
    await screen.findByText('تحصيل نقدية');
  }

  async function submitCollectionFirstAttempt() {
    fireEvent.click(screen.getByText('تحصيل نقدية'));
    await screen.findByText('إثبات تحصيل النقدية');
    // INV-VAN-PAYMENT-REVERSAL-AUDIT: amount starts at zero (never
    // prefilled with the full debt) — the rep types what was paid.
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: String(COLLECTION_AMOUNT) } });
    fireEvent.click(screen.getByText('إثبات تحصيل النقدية'));
  }

  async function completeCashSale() {
    // The van-stock picker opens only on demand from the empty cart.
    fireEvent.click(await screen.findByText('فتح قائمة بضاعة السيارة للاختيار'));
    fireEvent.click(await screen.findByText('إضافة'));
    fireEvent.click(await screen.findByText('إتمام البيع والسداد (75.00 ج.م)'));
    fireEvent.click(await screen.findByText('تأكيد وإصدار الفاتورة'));
    await waitFor(() => expect(mockExecuteSale).toHaveBeenCalledTimes(1));
    // The sale auto-ends the visit: the visit bar disappears.
    await waitFor(() => expect(screen.queryByText('إنهاء الزيارة')).toBeNull());
  }

  it('(1) flag OFF + sale completed (visit auto-ended): the first collection attempt succeeds', async () => {
    currentRep.value = repWithFlag(false);
    renderPage();
    await pickCustomer();
    await completeCashSale();

    await goToCollectionTab();
    await submitCollectionFirstAttempt();

    await waitFor(() => expect(mockRecordCollection).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(GPS_DIALOG_TITLE)).toBeNull();
    const payload = mockRecordCollection.mock.calls[0][0];
    expect(payload.customerId).toBe(1);
    expect(payload.amount).toBe(COLLECTION_AMOUNT);
  });

  it('(2) flag OFF + no visit at all: the first collection attempt succeeds, no GPS warning', async () => {
    currentRep.value = repWithFlag(false);
    renderPage();
    await goToSaleTab();

    await goToCollectionTab();
    await submitCollectionFirstAttempt();

    await waitFor(() => expect(mockRecordCollection).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(GPS_DIALOG_TITLE)).toBeNull();
    expect(screen.queryByText(/يلزم تفعيل الـ GPS/)).toBeNull();
  });

  it('(3) flag ON + geolocation absent: still refused, the GPS dialog opens, nothing recorded', async () => {
    currentRep.value = repWithFlag(true);
    renderPage();
    await goToSaleTab();

    await goToCollectionTab();
    await submitCollectionFirstAttempt();

    await screen.findByText(GPS_DIALOG_TITLE);
    expect(mockRecordCollection).not.toHaveBeenCalled();
  });

  it('(4) flag ON + stubbed geolocation: succeeds with the captured coordinates sent', async () => {
    currentRep.value = repWithFlag(true);
    Object.defineProperty(window.navigator, 'geolocation', {
      value: {
        getCurrentPosition: vi.fn((onSuccess: PositionCallback) => {
          onSuccess({ coords: { latitude: STUB_LAT, longitude: STUB_LNG } } as GeolocationPosition);
        }),
      },
      configurable: true,
    });
    renderPage();
    await goToSaleTab();

    await goToCollectionTab();
    await submitCollectionFirstAttempt();

    await waitFor(() => expect(mockRecordCollection).toHaveBeenCalledTimes(1));
    const payload = mockRecordCollection.mock.calls[0][0];
    expect(payload.gpsLat).toBeCloseTo(STUB_LAT);
    expect(payload.gpsLng).toBeCloseTo(STUB_LNG);
    expect(screen.queryByText(GPS_DIALOG_TITLE)).toBeNull();
  });

  it('(5) invoice-guard parity: flag OFF + visit ended after picking — the checkout opens on the first submit', async () => {
    currentRep.value = repWithFlag(false);
    renderPage();
    await pickCustomer();
    fireEvent.click(await screen.findByText('فتح قائمة بضاعة السيارة للاختيار'));
    fireEvent.click(await screen.findByText('إضافة'));
    mockSystemConfirm.mockResolvedValue(true);
    fireEvent.click(screen.getByText('إنهاء الزيارة'));
    await waitFor(() => expect(screen.queryByText('إنهاء الزيارة')).toBeNull());
    expect(mockCheckOutVisit).toHaveBeenCalledTimes(1);
    expect(mockCheckOutVisit).toHaveBeenCalledWith(1);

    fireEvent.click(await screen.findByText('إتمام البيع والسداد (75.00 ج.م)'));
    await screen.findByText('تأكيد وإصدار الفاتورة');
  });
});

/* R10-P0-3 / C6(b) — the collection form accepted a NEGATIVE amount:
 * Number('-100') is -100 (truthy), so the old `!Number(colAmount)`
 * submit guard passed it and the proof button stayed live, and the
 * -100 payload reached the server (which refuses 400 / 422) instead of
 * being refused in the UI. The customer owes 460 here, so the valid
 * control collects 100 and the over-debt attempt collects 9999.
 *
 * Cases: (6) amount -100 -> inline non-positive error, proof disabled,
 * recordCollection never called. (7) amount 0 -> same block. (8) amount
 * 9999 vs debt 460 -> advance notice (excess 9539 becomes customer
 * credit), proof ENABLED, recordCollection called with 9999
 * (INV-VAN-COLLECTION-ADVANCE-CREDIT: over-collection is an advance
 * payment, never a block). (9) amount 100 (partial, positive) -> no
 * error, no advance notice, proof fires once, recordCollection called
 * with amount 100. (10) source pin: the submit guard in
 * useVanCollection requires a positive amount and does NOT cap at the
 * customer's remaining balance; the success message names the advance
 * credit when the new balance goes negative.
 */
describe('VanSalesMobilePage collection amount must be positive (R10-P0-3)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockCheckInVisit.mockResolvedValue({ ok: true, visitId: 1, customerName: CUSTOMER_NAME, geofence: null, checkInAt: '2026-11-13T07:00:00.000Z' });
    mockCheckOutVisit.mockResolvedValue({ ok: true, visitId: 1, dwellTimeSeconds: 0, dwellTimeMinutes: 0 });
    mockGetActiveTrip.mockResolvedValue(activeTripResponse(460));
    mockRecordCollection.mockResolvedValue({
      ok: true,
      receiptNo: 'COL-261113-0001',
      amount: 100,
      customerName: CUSTOMER_NAME,
      newBalance: 360,
    });
  });

  async function openCollectionWithCustomer() {
    currentRep.value = repWithFlag(false);
    renderPage();
    await pickCustomer();
    fireEvent.click(screen.getByText('تحصيل / مرتجع'));
    await screen.findByText('تحصيل نقدية');
    // The grid's per-customer "تحصيل نقدية" action selects the customer
    // for collection (amount starts at zero since 2026-12-26); only then
    // does the active box with the proof button render. Picking the
    // customer on the sale tab alone does NOT select it for collection.
    fireEvent.click(screen.getByText('تحصيل نقدية'));
    await screen.findByText('إثبات تحصيل النقدية');
  }

  function amountInput() {
    return screen.getByPlaceholderText('0.00');
  }

  function proofButton() {
    return screen.getByRole('button', { name: 'إثبات تحصيل النقدية' });
  }

  it('(6) amount -100 -> retained visible invalid at the input, proof disabled, recordCollection never called', async () => {
    await openCollectionWithCustomer();
    fireEvent.change(amountInput(), { target: { value: '-100' } });
    expect(screen.getByRole('alert').textContent).toContain('من غير فاصلة');
    expect((amountInput() as HTMLInputElement).value).toBe('-100');
    expect(proofButton()).toBeDisabled();
    fireEvent.click(proofButton());
    expect(mockRecordCollection).not.toHaveBeenCalled();
  });

  it('(7) amount 0 -> proof disabled, recordCollection never called', async () => {
    await openCollectionWithCustomer();
    fireEvent.change(amountInput(), { target: { value: '0' } });
    expect(proofButton()).toBeDisabled();
    fireEvent.click(proofButton());
    expect(mockRecordCollection).not.toHaveBeenCalled();
  });

  it('(8) amount 9999 vs debt 460 -> advance notice, proof enabled, records 9999 as credit', async () => {
    await openCollectionWithCustomer();
    fireEvent.change(amountInput(), { target: { value: '9999' } });
    expect(screen.getByText(/الزيادة 9539.00 ج.م هتتسجل دفعة مقدمة/)).toBeTruthy();
    expect(screen.queryByText(/يتجاوز المديونية الحالية/)).toBeNull();
    expect(proofButton()).not.toBeDisabled();
    fireEvent.click(proofButton());
    await waitFor(() => expect(mockRecordCollection).toHaveBeenCalledTimes(1));
    expect(mockRecordCollection.mock.calls[0][0].amount).toBe(9999);
    expect(mockRecordCollection.mock.calls[0][0].customerId).toBe(1);
  });

  it('(9) amount 100 (partial, positive) -> proof fires once with amount 100', async () => {
    await openCollectionWithCustomer();
    fireEvent.change(amountInput(), { target: { value: '100' } });
    expect(screen.queryByText('مبلغ التحصيل يجب أن يكون أكبر من صفر')).toBeNull();
    expect(screen.queryByText(/دفعة مقدمة/)).toBeNull();
    expect(proofButton()).not.toBeDisabled();
    fireEvent.click(proofButton());
    await waitFor(() => expect(mockRecordCollection).toHaveBeenCalledTimes(1));
    expect(mockRecordCollection.mock.calls[0][0].amount).toBe(100);
    expect(mockRecordCollection.mock.calls[0][0].customerId).toBe(1);
  });

  it('(10) source pin: submit guard requires positive amount, no balance cap, advance credit messaged', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, './van-sales-mobile/useVanCollection.tsx'),
      'utf8',
    );
    expect(src).toContain('const parsedColAmount = parseDecimalInput(colAmount);');
    expect(src).toContain('colAmountNum <= 0');
    // INV-VAN-COLLECTION-ADVANCE-CREDIT: no cap at the remaining
    // balance anywhere in the submit guard — the excess is credit.
    expect(src).not.toContain('colAmountNum > colCustomerBalance');
    expect(src).not.toContain('colCustomerBalance');
    // Negative new balance = advance payment, messaged as such.
    expect(src).toContain('nb < 0');
    expect(src).toContain('تم تسجيل دفعة مقدمة');
  });
});

describe('VanSalesMobilePage ERP link is gated on the supervisor permission (INV-VAN-ERP-LINK-GATED)', () => {
  // Live emad trial 2026-12-03: the rep portal header advertised
  // "لوحة الإدارة (ERP)" (/inventory/van-sales) to every rep, but a rep
  // session can never pass the console gates — the click bounced to
  // /login and straight back to /van-sales (a flash of an empty page).
  // The access gate itself is by-design F12; the defect is rendering
  // a door the viewer can never use.
  const ERP_LINK_TEXT = 'لوحة الإدارة (ERP)';

  function setErpUser(permissions: string[] | null) {
    if (permissions === null) {
      useAuthStore.setState({ user: null });
      return;
    }
    const user: AuthUser = {
      id: 'u-test',
      username: 'test-user',
      role: 'admin',
      permissions,
      displayName: 'Test User',
      branchIds: [],
      defaultBranchId: '',
    };
    useAuthStore.setState({ user });
  }

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockGetActiveTrip.mockResolvedValue(activeTripResponse());
    currentRep.value = repWithFlag(false);
  });

  afterEach(() => {
    useAuthStore.setState({ user: null });
  });

  it('(1) driver-portal session with no ERP user: no ERP link is rendered', async () => {
    setErpUser(null);
    renderPage();
    await goToSaleTab();
    expect(screen.queryByText(ERP_LINK_TEXT)).toBeNull();
  });

  it('(2) ERP user with deliveryRepsAdmin: the link is rendered', async () => {
    setErpUser(['deliveryRepsAdmin']);
    renderPage();
    await goToSaleTab();
    expect(screen.getByText(ERP_LINK_TEXT)).toBeTruthy();
  });

  it('(3) ERP user without the key: no ERP link is rendered', async () => {
    setErpUser(['sales']);
    renderPage();
    await goToSaleTab();
    expect(screen.queryByText(ERP_LINK_TEXT)).toBeNull();
  });
});

/* INV-VAN-MID-VISIT-SWITCH-GUARD — choosing another customer
 * silently swapped the visit: the old visit was left open AND
 * unclosable from that device (the localStorage entry was
 * overwritten, so its server visit id was lost), and the cart
 * survived the switch, so items for A could be invoiced to B.
 *
 * Cases, all with the GPS flag OFF (no geolocation in this
 * environment): (1) switch confirmed -> the old visit is checked
 * out first, the cart is cleared, the new visit starts. (2) switch
 * cancelled -> nothing changes: no check-out, no second check-in,
 * the cart survives. (3) re-picking the SAME customer asks
 * nothing. (4) the server check-out fails and the new check-in is
 * refused with 409 -> the refusal surfaces as an error toast
 * instead of a silent swallow, and the cart is still cleared.
 *
 * The page is rendered for real with its data layer stubbed at the
 * module boundary; the rep picks customers through the sale tab,
 * exactly as on the phone.
 */
const CUSTOMER_B_NAME = 'محل ثانٍ للاختبار';
const CUSTOMER_B_ID = 2;

describe('VanSalesMobilePage mid-visit customer switch (INV-VAN-MID-VISIT-SWITCH-GUARD)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockCheckInVisit.mockResolvedValue({ ok: true, visitId: 1, customerName: CUSTOMER_NAME, geofence: null, checkInAt: '2026-11-13T07:00:00.000Z' });
    mockCheckOutVisit.mockResolvedValue({ ok: true, visitId: 1, dwellTimeSeconds: 0, dwellTimeMinutes: 0 });
    mockSystemConfirm.mockResolvedValue(false);
    mockGetActiveTrip.mockResolvedValue({
      ...activeTripResponse(0, [SALE_ITEM]),
      customers: [
        { id: 1, name: CUSTOMER_NAME, phone: '01099990002', balance: 0 },
        { id: CUSTOMER_B_ID, name: CUSTOMER_B_NAME, phone: '01099990003', balance: 0 },
      ],
    });
  });

  async function startVisitWithItem() {
    currentRep.value = repWithFlag(false);
    renderPage();
    await pickCustomer();
    await screen.findByText('تغيير العميل');
    expect(mockCheckInVisit).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByText('فتح قائمة بضاعة السيارة للاختيار'));
    fireEvent.click(await screen.findByText('إضافة'));
    await screen.findByText('إتمام البيع والسداد (75.00 ج.م)');
  }

  async function switchToCustomerB() {
    fireEvent.click(screen.getByText('تغيير العميل'));
    const picker = await goToSaleTab();
    fireEvent.click(picker);
    fireEvent.click(await screen.findByText(CUSTOMER_B_NAME));
  }

  it('(1) switch confirmed: old visit checked out first, cart cleared, new visit started', async () => {
    await startVisitWithItem();
    mockSystemConfirm.mockResolvedValue(true);
    await switchToCustomerB();

    await waitFor(() => expect(mockCheckInVisit).toHaveBeenCalledTimes(2));
    expect(mockCheckOutVisit).toHaveBeenCalledTimes(1);
    expect(mockCheckOutVisit).toHaveBeenCalledWith(1);
    expect(mockCheckInVisit.mock.calls[1][0].customerId).toBe(CUSTOMER_B_ID);
    // The confirm names the old customer, the new customer and the cart clearing.
    expect(mockSystemConfirm).toHaveBeenCalledTimes(1);
    const confirmArg = mockSystemConfirm.mock.calls[0][0];
    const message = String(typeof confirmArg === 'string' ? confirmArg : confirmArg.message || '');
    expect(message).toContain(CUSTOMER_NAME);
    expect(message).toContain(CUSTOMER_B_NAME);
    expect(message).toContain('سلة');
    // The cart is empty: no checkout button for the old items.
    await waitFor(() => expect(screen.queryByText('إتمام البيع والسداد (75.00 ج.م)')).toBeNull());
  });

  it('(2) switch cancelled: nothing changes — no check-out, no second check-in, cart survives', async () => {
    await startVisitWithItem();
    mockSystemConfirm.mockResolvedValue(false);
    await switchToCustomerB();

    // Let the (declined) switch settle: the confirm resolved, and no
    // visit call follows a cancel.
    await waitFor(() => expect(mockSystemConfirm).toHaveBeenCalledTimes(1));
    expect(mockCheckOutVisit).not.toHaveBeenCalled();
    expect(mockCheckInVisit).toHaveBeenCalledTimes(1);
    expect(screen.getByText('إتمام البيع والسداد (75.00 ج.م)')).toBeTruthy();
    // The old visit banner is still live.
    expect(screen.getByText('إنهاء الزيارة')).toBeTruthy();
  });

  it('(3) re-picking the same customer asks nothing', async () => {
    await startVisitWithItem();
    fireEvent.click(screen.getByText('تغيير العميل'));
    const picker = await goToSaleTab();
    fireEvent.click(picker);
    // The selected-customer card still shows this customer's name, so
    // a plain findByText is ambiguous (card + dropdown option) — click
    // the dropdown option itself.
    await waitFor(() => expect(screen.getAllByText(CUSTOMER_NAME).length).toBeGreaterThan(1));
    const dropdownOption = screen
      .getAllByText(CUSTOMER_NAME)
      .find((el) => el.closest('.custom-combobox-option'));
    expect(dropdownOption).toBeTruthy();
    fireEvent.click(dropdownOption!);

    await waitFor(() => expect(screen.getByText('تغيير العميل')).toBeTruthy());
    expect(mockSystemConfirm).not.toHaveBeenCalled();
    expect(mockCheckInVisit).toHaveBeenCalledTimes(1);
    expect(mockCheckOutVisit).not.toHaveBeenCalled();
  });

  it('(4) check-out fails and the new check-in is refused with 409: the refusal surfaces, the cart is still cleared', async () => {
    await startVisitWithItem();
    mockSystemConfirm.mockResolvedValue(true);
    mockCheckOutVisit.mockRejectedValueOnce(new Error('network down'));
    mockCheckInVisit.mockRejectedValueOnce(
      Object.assign(new Error('لديك زيارة مفتوحة للعميل "محل اختبار تجريبي" لم تُغلق بعد'), { code: 'VAN_VISIT_ALREADY_OPEN' }),
    );
    await switchToCustomerB();

    await waitFor(() => expect(mockCheckInVisit).toHaveBeenCalledTimes(2));
    expect(mockCheckOutVisit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalled());
    expect(String(vi.mocked(toast.error).mock.calls[0][0] || '')).toContain('زيارة مفتوحة');
    // The cart is still cleared: the switch was confirmed, so A's
    // items must never reach B's invoice.
    await waitFor(() => expect(screen.queryByText('إتمام البيع والسداد (75.00 ج.م)')).toBeNull());
  });
});

/* INV-VAN-ACTIVE-VISIT-SESSION-SCOPED — live 2026-12-26: Peter's open
 * visit (Emad tenant) banner appeared for the trial rep in a DIFFERENT
 * tenant after logout/login on the same phone. The stored visit carried
 * no tenant/rep scope and the page never remounted across the session
 * switch. A stored visit may only restore for its own tenant+rep;
 * legacy unscoped entries are dropped, never adopted. */
describe('VanSalesMobilePage active visit session scope', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockGetActiveTrip.mockResolvedValue(activeTripResponse());
    currentRep.value = repWithFlag(false);
  });

  it('a stored visit from another tenant/rep never renders and is wiped', async () => {
    localStorage.setItem('zs_van_active_visit', JSON.stringify({
      customerId: 99, customerName: 'الأمراء الفيروز', startedAt: Date.now() - 60000,
      startedTimeStr: '02:36 م', tenantId: 'emad', repId: 7, visitId: 5,
    }));
    renderPage();
    await goToSaleTab();
    expect(screen.queryByText('الأمراء الفيروز')).toBeNull();
    expect(localStorage.getItem('zs_van_active_visit')).toBeNull();
  });

  it('a legacy unscoped stored visit is dropped, not adopted', async () => {
    localStorage.setItem('zs_van_active_visit', JSON.stringify({
      customerId: 99, customerName: 'الأمراء الفيروز', startedAt: Date.now() - 60000,
    }));
    renderPage();
    await goToSaleTab();
    expect(screen.queryByText('الأمراء الفيروز')).toBeNull();
    expect(localStorage.getItem('zs_van_active_visit')).toBeNull();
  });

  it('the same tenant+rep stored visit still restores', async () => {
    localStorage.setItem('zs_van_active_visit', JSON.stringify({
      customerId: 1, customerName: CUSTOMER_NAME, startedAt: Date.now() - 60000,
      startedTimeStr: '02:36 م', tenantId: 'test10k', repId: 37, visitId: 5,
    }));
    renderPage();
    expect(await screen.findByText(CUSTOMER_NAME)).toBeTruthy();
    expect(localStorage.getItem('zs_van_active_visit')).not.toBeNull();
  });
});

/* INV-VAN-REFRESH-LANDS-ROUTE — owner device 2026-12-27: refreshing
 * the rep portal (Bluefy/iPhone) landed on فاتورة بيع because the
 * initial cockpit tab was remapped to sale whenever a trip was open.
 * The route list (خط السير) is the rep home: a fresh mount/refresh
 * with an open trip lands there, and tapping خط السير while inside a
 * customer hub returns to the full route list (hub closed, search and
 * filters reset). */
describe('VanSalesMobilePage refresh lands on route (INV-VAN-REFRESH-LANDS-ROUTE)', () => {
  const ROUTE_SEARCH_PLACEHOLDER = 'بحث باسم المحل، الكود، الحي، أو الهاتف...';

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockGetActiveTrip.mockResolvedValue(activeTripResponse());
    currentRep.value = repWithFlag(false);
    mockGetMyItinerary.mockResolvedValue([
      {
        customerId: 1,
        customerName: CUSTOMER_NAME,
        customerPhone: '01099990002',
        customerAddress: '',
        customerCode: 'C-1',
        route: 'عربية 1961',
        visitDays: [],
        locationUrl: '',
        balance: 0,
        creditLimit: 20000,
        visitStatus: 'pending',
        todayVisit: null,
        repeatedNegativesCount: 0,
        hasRepeatedNegativeAlert: false,
      } as any,
    ]);
  });

  it('fresh mount with an open trip lands on خط السير, not فاتورة بيع', async () => {
    renderPage();
    await screen.findByPlaceholderText(ROUTE_SEARCH_PLACEHOLDER);
    expect(screen.queryByPlaceholderText(CUSTOMER_PICKER_PLACEHOLDER)).toBeNull();
    expect(await screen.findByText(CUSTOMER_NAME)).toBeTruthy();
  });

  it('tapping خط السير inside a customer hub returns to the full route list', async () => {
    renderPage();
    const search = await screen.findByPlaceholderText(ROUTE_SEARCH_PLACEHOLDER);
    fireEvent.change(search, { target: { value: 'تجريبي' } });
    fireEvent.click(await screen.findByText(CUSTOMER_NAME));
    // Inside the hub: route search is gone.
    await waitFor(() =>
      expect(screen.queryByPlaceholderText(ROUTE_SEARCH_PLACEHOLDER)).toBeNull(),
    );
    // Last match is the bottom-nav خط السير tab (the hub has its own back button with the same label).
    const routeTabs = screen.getAllByText('خط السير');
    fireEvent.click(routeTabs[routeTabs.length - 1]);
    const searchAfter = await screen.findByPlaceholderText(ROUTE_SEARCH_PLACEHOLDER);
    expect((searchAfter as HTMLInputElement).value).toBe('');
    expect(await screen.findByText(CUSTOMER_NAME)).toBeTruthy();
  });
});
