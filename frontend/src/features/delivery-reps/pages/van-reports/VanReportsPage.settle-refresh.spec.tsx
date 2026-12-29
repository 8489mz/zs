/*
 * INV-VAN-REPORTS-SETTLE-REFRESH (2026-12-23): after an admin
 * settlement the van reports must refresh with no manual refresh —
 * the settle mutation invalidates the reports overview/tab queries
 * (beating the global staleTime), so the open-trip badge disappears
 * and the "no settled trip" text is gone for an exactly-settled
 * trip. Drives the real settle modal + real reps table over one
 * shared query client; the overview query carries a 5-minute
 * staleTime like the global default.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminSettleTripModal } from '../../components/AdminSettleTripModal';
import { RepsTable } from '../../components/van-reports/reps-table';
import type { VanReportRepRow } from '../../api/van-reports.api';

const { mockGetTripDetails, mockSettleTripAdmin, mockOverview } = vi.hoisted(() => ({
  mockGetTripDetails: vi.fn(),
  mockSettleTripAdmin: vi.fn(),
  mockOverview: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('../../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getTripDetails: mockGetTripDetails,
      settleTripAdmin: mockSettleTripAdmin,
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn(async () => true),
}));

function repRow(overrides: Partial<VanReportRepRow>): VanReportRepRow {
  return {
    repId: 4,
    repName: 'محسن',
    tripCount: 1,
    hasOpenTrip: true,
    netSalesInclTax: 760,
    grossSales: 760,
    netBeforeTax: 760,
    taxAmount: 0,
    cashSales: 760,
    creditSales: 0,
    electronicSales: 0,
    unverifiedSplitAmount: 0,
    invoiceCount: 1,
    approvedReturns: 0,
    returnsPct: 0,
    pendingReturnsCount: 0,
    creditCollections: 0,
    creditCollectionsCash: 0,
    creditCollectionsElectronic: 0,
    netCreditMovement: 0,
    swapPriceDiff: 0,
    expenses: 0,
    expectedCashToHandOver: 760,
    expenseReimbursementDue: 0,
    shortage: 0,
    overage: 0,
    hasSettledTrip: false,
    visits: { total: 1, sale: 1, collectionOnly: 0, negative: 0, saleRate: 100, productiveRate: 100 },
    ...overrides,
  };
}

function ReportsHarness() {
  const overview = useQuery({
    queryKey: ['van-reports-overview', { preset: 'today' }],
    queryFn: mockOverview,
    staleTime: 5 * 60_000,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });
  if (!overview.data) return <div>loading</div>;
  return (
    <RepsTable
      reps={[overview.data]}
      totals={overview.data}
      selectedRepId={undefined}
      onSelectRep={vi.fn()}
    />
  );
}

describe('van reports refresh after admin settlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetTripDetails.mockResolvedValue({
      trip: {
        id: 11,
        repId: 4,
        repName: 'محسن',
        vehiclePlate: 'س 1234',
        sourceWarehouseName: 'المخزن الرئيسي',
        salesAmount: 760,
        cashCollected: 760,
        startOdometer: 100,
        endOdometer: 0,
        submittedPerDayCash: null,
      },
      totalExpenses: 0,
      expectedCash: 760,
      dayBuckets: [],
      vanStock: [],
      sales: [],
      collections: [],
      returns: [],
    });
    mockSettleTripAdmin.mockResolvedValue({ ok: true });
    mockOverview
      .mockResolvedValueOnce(repRow({ hasOpenTrip: true, hasSettledTrip: false }))
      .mockResolvedValue(repRow({ hasOpenTrip: false, hasSettledTrip: true }));
  });

  it('settle -> reports update with no manual refresh: badge gone, settled text correct', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ReportsHarness />
        <AdminSettleTripModal tripId={11} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/رحلة مفتوحة \/ قيد التسوية/)).toBeTruthy();
    expect(screen.getByText(/لا رحلة مسوّاة في الفترة/)).toBeTruthy();

    const checkbox = await screen.findByLabelText(/أؤكد أن جهاز المندوب متصل/);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /تأكيد التسوية وإغلاق الرحلة/ }));

    await waitFor(() => expect(mockSettleTripAdmin).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.queryByText(/رحلة مفتوحة \/ قيد التسوية/)).toBeNull();
      expect(screen.queryByText(/لا رحلة مسوّاة في الفترة/)).toBeNull();
    });
    expect(mockOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('reports overview and tab queries refetch on mount and window focus', () => {
    const page = readFileSync(path.join(__dirname, 'VanReportsPage.tsx'), 'utf8');
    const tabs = readFileSync(
      path.join(__dirname, '../../components/van-reports/reports-tabs.tsx'),
      'utf8',
    );
    for (const source of [page, tabs]) {
      expect(source).toContain('refetchOnMount: true');
      expect(source).toContain('refetchOnWindowFocus: true');
    }
  });

  // INV-VAN-REPORTS-TABLE-FIT: owner photo showed the reps summary
  // clipped with overlapping text and a horizontal scrollbar; every
  // reports table must fit its container and wrap, never force a
  // fixed minimum width wider than the card.
  it('reports tables fit without horizontal scroll or fixed min width', () => {
    for (const file of ['reps-table.tsx', 'tab-tables.tsx']) {
      const source = readFileSync(
        path.join(__dirname, '../../components/van-reports', file),
        'utf8',
      );
      expect(source).not.toContain("overflowX: 'auto'");
      expect(source).not.toMatch(/minWidth: '\d+px'/);
      expect(source).toContain("overflowWrap: 'anywhere'");
      expect(source).toMatch(/td:\s*React\.CSSProperties\s*=\s*\{[\s\S]*whiteSpace:\s*'normal'/);
    }
  });
});
