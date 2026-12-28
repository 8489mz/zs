/*
 * New file: frontend/src/features/delivery-reps/components/VanTripsTab.spec.tsx
 *
 * WHAT THIS PINS (INV-MONEY-4-INDICATORS, 4b): the van-center KPI cards
 * must render the SERVER-side open-trips KPI, never a client-side sum
 * over the fetched trip list. Live case on emad 2026-12-03: the cash
 * card showed 1,260 while the open trips actually held 2,120 — the
 * client sum ran over the status-filtered, 50-row-capped page.
 *
 * WHAT IS DRIVEN (real tab, mocked api): render the tab with two open
 * trips (cash 1,060 each) and one settled trip (cash 1,260), while the
 * server KPI reports the open trips only (cash 2,120 / sales 3,000 /
 * loaded 5,000 / 2 open trips).
 * - Case 1: the cash card shows 2,120.00 (the server KPI), not
 *   3,380.00 (the client sum over the page); same for sales (3,000.00
 *   vs 3,900.00) and loaded (5,000.00 vs 6,000.00); the scope label
 *   "(الرحلات المفتوحة فقط)" is on the cards.
 * - Case 2: while the query is loading the KPI values read '—', never
 *   a flashing 0.00.
 * - Case 3 (INV-MONEY-4-INDICATORS, 4d): the second row shows the
 *   settled/all-trips KPI from the same envelope (sales 4,800.00 /
 *   cash 4,280.00, labelled "(كل الرحلات)") — the settled trip's
 *   money is visible there even though the open-only cards exclude
 *   it; the all-trips figures are deliberately not the client sums
 *   (3,900.00 / 3,380.00 / 6,000.00), which stay absent.
 *
 * NOT DRIVEN: the backend KPI itself (proven by the
 * van-trips-open-cash-kpi backend spec); the trip table rows.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanTripsTab } from './VanTripsTab';
import { createTestQueryClient } from '@/test/test-query-client';
import ar from '@/locales/ar.json';
import en from '@/locales/en.json';

const { mockListAdminTrips, mockGetTripDetails, mockGetAdminTripExpenses, mockGetAdminTripPackaging } = vi.hoisted(() => ({
  mockListAdminTrips: vi.fn(),
  mockGetTripDetails: vi.fn(),
  mockGetAdminTripExpenses: vi.fn(),
  mockGetAdminTripPackaging: vi.fn(),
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
      listAdminTrips: mockListAdminTrips,
      getTripDetails: mockGetTripDetails,
      getAdminTripExpenses: mockGetAdminTripExpenses,
      getAdminTripPackaging: mockGetAdminTripPackaging,
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn(),
}));

function trip(overrides: Record<string, unknown>) {
  return {
    id: 1,
    repId: 4,
    repName: 'محسن',
    vehiclePlate: 'س 1234',
    shiftName: 'صباحية',
    vanLocationId: 2,
    vanLocationName: 'فان 1',
    sourceWarehouseId: 1,
    sourceWarehouseName: 'المخزن الرئيسي',
    status: 'open',
    openedAt: '2026-12-03T06:00:00.000Z',
    loadedAmount: 2500,
    salesAmount: 1500,
    cashCollected: 1060,
    creditSales: 0,
    returnsAmount: 0,
    variance: 0,
    startOdometer: 1000,
    endOdometer: 1020,
    ...overrides,
  };
}

const envelope = {
  trips: [
    trip({ id: 1 }),
    trip({ id: 2, repName: 'أحمد' }),
    trip({
      id: 3,
      status: 'settled',
      closedAt: '2026-12-03T18:00:00.000Z',
      loadedAmount: 1000,
      salesAmount: 900,
      cashCollected: 1260,
    }),
  ],
  kpi: {
    scope: 'open-trips-only',
    openTripsCount: 2,
    cashCollected: 2120,
    salesAmount: 3000,
    loadedAmount: 5000,
  },
  // Deliberately NOT the client sums (3,900 / 3,380 / 6,000), so case
  // 1 can still assert those numbers are absent while case 3 asserts
  // the all-trips cards show these server figures.
  allTripsKpi: {
    scope: 'all-trips',
    tripsCount: 3,
    settledTripsCount: 1,
    cashCollected: 4280,
    salesAmount: 4800,
    loadedAmount: 7000,
  },
  dayKpi:{scope:'tenant-today',businessDay:'2026-12-25',posSalesTotal:777,posCashTotal:700,openingCash:10000,vanCashCollected:2120,dayCashTotal:12820,reps:[{repName:'سيد',sales:1111,cash:222,credit:333,transfer:444,remainingVehicle:555}]},
};

function renderTab() {
  const queryClient = createTestQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <VanTripsTab />
    </QueryClientProvider>,
  );
}

describe('VanTripsTab — server-side open-trips KPI (INV-MONEY-4-INDICATORS 4b)', () => {
  it('case 1: the cards show the server KPI, not the client sum over the page', async () => {
    mockListAdminTrips.mockResolvedValue(envelope);
    renderTab();

    await screen.findByText('2120.00');
    await screen.findByText('3000.00');
    await screen.findByText('5000.00');
    expect(screen.queryByText('3380.00')).toBeNull();
    expect(screen.queryByText('3900.00')).toBeNull();
    expect(screen.queryByText('6000.00')).toBeNull();
    expect(screen.getByText('إجمالي النقدية المحصلة (كاش) (الرحلات المفتوحة فقط)')).toBeTruthy();
    expect(screen.getByText('إجمالي مبيعات سيارات الفان (الرحلات المفتوحة فقط)')).toBeTruthy();
    expect(screen.getByText('إجمالي البضاعة المشحونة بالفان (الرحلات المفتوحة فقط)')).toBeTruthy();
  });

  it('case 2: while loading, the KPI values read —, never 0.00', async () => {
    mockListAdminTrips.mockReturnValue(new Promise(() => {}));
    renderTab();

    await screen.findByText('جاري تحميل رحلات التوزيع...');
    // 4 primary open-trip KPI cards read '—' when collapsed
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText('0.00')).toBeNull();
    // Expanding the secondary closing summary also shows '—' while loading
    fireEvent.click(screen.getByRole('button', { name: /عرض ملخص إغلاق اليوم/ }));
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(6);
    expect(screen.queryByText('0.00')).toBeNull();
  });

  it('case 3: secondary closing summary & all-trips KPI start collapsed and expand on click', async () => {
    mockListAdminTrips.mockResolvedValue(envelope);
    renderTab();

    // Primary open-only cards are immediately visible; secondary closing table starts collapsed
    await screen.findByText('2120.00');
    expect(screen.queryByText('ملخص إغلاق اليوم')).toBeNull();
    expect(screen.queryByText('إجمالي مبيعات سيارات الفان (كل الرحلات)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /عرض ملخص إغلاق اليوم/ }));

    await screen.findByText('4800.00');
    await screen.findByText('4280.00');
    expect(screen.getByText('إجمالي مبيعات سيارات الفان (كل الرحلات)')).toBeTruthy();
    expect(screen.getByText('إجمالي النقدية المحصلة (كاش) (كل الرحلات)')).toBeTruthy();
    expect(screen.getByText('1 رحلة مغلقة من أصل 3')).toBeTruthy();
    expect(screen.getByText('إجمالي مبيعات نقطة البيع اليوم')).toBeTruthy();
    expect(screen.getByText('رصيد أول اليوم (وردية الكاشير)')).toBeTruthy();
    expect(screen.getByText('إجمالي نقدية اليوم')).toBeTruthy();
    await screen.findByText(/12820\.00/);
    expect(screen.getByText('ملخص إغلاق اليوم')).toBeTruthy();
    expect(screen.getByText('باقي العربية')).toBeTruthy();
    // The open-only cards are untouched by the expanded row.
    expect(screen.queryByText('3380.00')).toBeNull();
    expect(screen.queryByText('3900.00')).toBeNull();
  });

  // INV-VAN-KPI-SCOPE-LABELS: the REAL locale values carry the scope.
  // The mocked t above returns the Arabic fallback, so cases 1/3 pass
  // even when ar.json/en.json are stale — live, the stale s0/s1/s2
  // (no scope) won over the fallback, and the all-trips cards reused
  // s10/s11, whose real values are the refresh title/spinner text.
  it('case 4: ar/en locale values carry open-only and all-trips scope, refresh keys untouched', () => {
    const arTab = ar.delivery_reps.van_trips_tab;
    const enTab = en.delivery_reps.van_trips_tab;
    expect(arTab.s0).toBe('إجمالي مبيعات سيارات الفان (الرحلات المفتوحة فقط)');
    expect(arTab.s1).toBe('إجمالي النقدية المحصلة (كاش) (الرحلات المفتوحة فقط)');
    expect(arTab.s2).toBe('إجمالي البضاعة المشحونة بالفان (الرحلات المفتوحة فقط)');
    expect(enTab.s0).toBe('Total van sales (open trips only)');
    expect(enTab.s1).toBe('Total cash collected (Cash) (open trips only)');
    expect(enTab.s2).toBe('Total goods shipped by van (open trips only)');
    expect(arTab.s115).toBe('إجمالي مبيعات سيارات الفان (كل الرحلات)');
    expect(arTab.s116).toBe('إجمالي النقدية المحصلة (كاش) (كل الرحلات)');
    expect(enTab.s115).toBe('Total van sales (all trips)');
    expect(enTab.s116).toBe('Total cash collected (Cash) (all trips)');
    expect(arTab.s10).toBe('تحديث قائمة رحلات التوزيع من السيرفر');
    expect(arTab.s11).toBe('جارٍ التحديث...');
  });

  it('case 5: open trip row shows تفاصيل beside تسوية وإغلاق in a wide-enough actions column', async () => {
    mockListAdminTrips.mockResolvedValue(envelope);
    renderTab();
    const settleButtons = await screen.findAllByRole('button', { name: 'تسوية وإغلاق' });
    expect(settleButtons.length).toBe(2);
    const actionsCell = settleButtons[0].closest('td')!;
    expect(within(actionsCell).getByRole('button', { name: /تفاصيل/ })).toBeTruthy();
    const cols = document.querySelectorAll('colgroup col');
    const actionsWidth = parseFloat((cols[cols.length - 1] as HTMLElement).style.width);
    expect(actionsWidth).toBeGreaterThanOrEqual(16);
    const total = Array.from(cols).reduce((sum, c) => sum + parseFloat((c as HTMLElement).style.width), 0);
    expect(total).toBeCloseTo(100, 5);
  });

  it('case 6: trip details modal splits into Sales & Visits tabs with quick visit filter and compact map badge', async () => {
    mockListAdminTrips.mockResolvedValue(envelope);
    mockGetAdminTripExpenses.mockResolvedValue({ expenses: [], totalExpenses: 0 });
    mockGetAdminTripPackaging.mockResolvedValue([]);
    mockGetTripDetails.mockResolvedValue({
      trip: trip({ id: 1 }),
      sales: [
        {
          id: 10,
          docNo: 'VAN-261228-0001',
          total: 150,
          paymentMethod: 'cash',
          createdAt: '2026-12-28T09:00:00.000Z',
          customerName: 'بورفؤاد',
          customerPhone: '0100',
          deliveryGpsLat: 31.261088,
          deliveryGpsLng: 32.273551,
        },
      ],
      visits: [
        {
          id: 1,
          customerId: 100,
          customerName: 'جورج ماركت',
          checkInAt: '2026-12-28T09:00:00.000Z',
          checkOutAt: '2026-12-28T09:10:00.000Z',
          dwellTimeSeconds: 600,
          isStillOpen: false,
          checkInLat: 31.261088,
          checkInLng: 32.273551,
          isGeofenceValid: false,
          geofenceDistanceMeters: null,
          isUnmappedCustomer: true,
          hasSale: true,
          saleId: 10,
          saleAmount: 150,
          noSaleReason: null,
          gpsReason: 'shop_unmapped',
        },
        {
          id: 2,
          customerId: 101,
          customerName: 'كشك الونا',
          checkInAt: '2026-12-28T09:20:00.000Z',
          checkOutAt: '2026-12-28T09:25:00.000Z',
          dwellTimeSeconds: 300,
          isStillOpen: false,
          checkInLat: 31.261088,
          checkInLng: 32.273551,
          isGeofenceValid: false,
          geofenceDistanceMeters: null,
          isUnmappedCustomer: true,
          hasSale: false,
          saleId: null,
          saleAmount: 0,
          noSaleReason: null,
          gpsReason: 'shop_unmapped',
        },
      ],
      collections: [],
      returns: [],
      vanStock: [],
    });
    renderTab();
    const detailBtns = await screen.findAllByRole('button', { name: /تفاصيل/ });
    fireEvent.click(detailBtns[0]);
    expect(await screen.findByText(/VAN-261228-0001/)).toBeTruthy();
    // Switch to Visits tab
    fireEvent.click(screen.getByRole('button', { name: /زيارات المحطات/ }));
    expect(screen.getByText('جورج ماركت')).toBeTruthy();
    expect(screen.getByText('كشك الونا')).toBeTruthy();
    // Compact GPS badge replaces raw coordinate text in visible row
    expect(screen.queryByText(/31\.26108/)).toBeNull();
    // Filter: only visits with sale
    fireEvent.click(screen.getByRole('button', { name: /بها بيع/ }));
    expect(screen.getByText('جورج ماركت')).toBeTruthy();
    expect(screen.queryByText('كشك الونا')).toBeNull();
  });
});
