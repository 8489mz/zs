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
 *
 * NOT DRIVEN: the backend KPI itself (proven by the
 * van-trips-open-cash-kpi backend spec); the trip table rows.
 */
import { render, screen } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanTripsTab } from './VanTripsTab';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockListAdminTrips } = vi.hoisted(() => ({
  mockListAdminTrips: vi.fn(),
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
      listAdminTrips: mockListAdminTrips,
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
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText('0.00')).toBeNull();
  });
});
