/*
 * INV-VAN-ADMIN-SETTLE-OFFLINE-SYNC-CONFIRM (2026-12-23): admin
 * settlement is blocked until the admin ticks the confirmation that
 * the driver's device is online and all offline transactions have
 * synced; the tick resets when the trip changes / the modal reopens.
 * Drives the real modal with a mocked api.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminSettleTripModal } from './AdminSettleTripModal';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockGetTripDetails, mockSettleTripAdmin } = vi.hoisted(() => ({
  mockGetTripDetails: vi.fn(),
  mockSettleTripAdmin: vi.fn(),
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
      getTripDetails: mockGetTripDetails,
      settleTripAdmin: mockSettleTripAdmin,
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn(async () => true),
}));

function details(tripId: number) {
  return {
    trip: {
      id: tripId,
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
  };
}

function renderModal(tripId: number | null) {
  const client = createTestQueryClient();
  const ui = (id: number | null) => (
    <QueryClientProvider client={client}>
      <AdminSettleTripModal tripId={id} onClose={vi.fn()} />
    </QueryClientProvider>
  );
  const result = render(ui(tripId));
  return { ...result, rerenderTrip: (id: number | null) => result.rerender(ui(id)) };
}

describe('AdminSettleTripModal offline-sync confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetTripDetails.mockImplementation(async (id: number) => details(id));
    mockSettleTripAdmin.mockResolvedValue({ ok: true });
  });

  it('unticked: confirm shows the blocked message and calls no API; ticked: exactly one settle call', async () => {
    renderModal(11);
    const checkbox = await screen.findByLabelText(/أؤكد أن جهاز المندوب متصل/);
    expect((checkbox as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /تأكيد التسوية وإغلاق الرحلة/ }));
    expect(await screen.findByText(/لا يمكن التسوية قبل التأكيد/)).toBeTruthy();
    expect(mockSettleTripAdmin).not.toHaveBeenCalled();

    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /تأكيد التسوية وإغلاق الرحلة/ }));
    await waitFor(() => expect(mockSettleTripAdmin).toHaveBeenCalledTimes(1));
    expect(mockSettleTripAdmin.mock.calls[0][0]).toBe(11);
  });

  it('resets the tick when the trip changes and when the modal reopens', async () => {
    const { rerenderTrip } = renderModal(11);
    const checkbox = await screen.findByLabelText(/أؤكد أن جهاز المندوب متصل/);
    fireEvent.click(checkbox);
    expect((checkbox as HTMLInputElement).checked).toBe(true);

    rerenderTrip(22);
    await waitFor(() => {
      const next = screen.getByLabelText(/أؤكد أن جهاز المندوب متصل/) as HTMLInputElement;
      expect(next.checked).toBe(false);
    });

    const second = screen.getByLabelText(/أؤكد أن جهاز المندوب متصل/);
    fireEvent.click(second);
    expect((second as HTMLInputElement).checked).toBe(true);
    rerenderTrip(null);
    rerenderTrip(22);
    await waitFor(() => {
      const reopened = screen.getByLabelText(/أؤكد أن جهاز المندوب متصل/) as HTMLInputElement;
      expect(reopened.checked).toBe(false);
    });
  });
});
