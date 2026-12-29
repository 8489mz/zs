import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const list = vi.fn(async () => ({
  ok: true, count: 1, pendingTotal: 500,
  items: [{ kind: 'sale', id: 7, docNo: 'VAN-1', amount: 500, paymentChannel: 'instapay', transferReference: 'REF1', customerId: 3, customerName: 'ماركت السلام', repId: 2, repName: 'حسين', tripId: 9, createdAt: '2026-12-24T15:16:52Z' }],
}));
const confirm = vi.fn(async (_kind: 'sale' | 'collection', _id: number) => ({ ok: true }));
const getLoc = vi.fn(async (_customerId: number) => ({
  customerId: 3, confirmedLat: 31.26, confirmedLng: 32.3, source: 'gps_learned', confirmedAt: null,
  observationCount: 1, observations: [{ id: 1, lat: 31.26, lng: 32.3, source: 'store_visit', repId: 2, tripId: 18, saleId: null, visitId: 5, observedAt: '2026-12-24T15:16:52Z' }],
}));
const searchCustomers = vi.fn(async (_filters?: { search?: string }) => [
  { customerId: 3, customerName: 'ماركت السلام', customerCode: 'C-3', customerPhone: '01000000000', route: 'خط 1', gpsLat: 31.26, gpsLng: 32.3, gpsLocationSource: 'gps_learned', gpsObservationCount: 4 },
  { customerId: 4, customerName: 'بقالة النور', customerCode: 'C-4', customerPhone: '01011111111', route: 'خط 2', gpsLat: null, gpsLng: null, gpsLocationSource: null, gpsObservationCount: 2 },
]);
vi.mock('../api/van-sales.api', () => ({
  vanSalesApi: {
    getSupervisorCustomerRoutes: (...a: unknown[]) => searchCustomers(...(a as [{ search?: string }])),
  },
}));
vi.mock('../api/van-sales/van-sales-admin-ops', () => ({
  vanAdminOpsApi: {
    listPendingTransferReviews: (...a: unknown[]) => list(...(a as [])),
    confirmTransferReview: (...a: unknown[]) => confirm(...(a as ['sale', number])),
    getCustomerLocation: (...a: unknown[]) => getLoc(...(a as [number])),
    resetCustomerLocation: vi.fn(async () => ({ ok: true, reset: true })),
  },
}));

import { VanTransferReviewAdminTab } from './VanTransferReviewAdminTab';
import { VanCustomerLocationAdminTab } from './VanCustomerLocationAdminTab';

const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

describe('van admin review tabs', () => {
  it('lists pending transfers with clean tenant-timezone timestamp (no seconds) and confirms one', async () => {
    const { container } = wrap(<VanTransferReviewAdminTab />);
    expect(await screen.findByText(/ماركت السلام/)).toBeTruthy();
    const text = container.textContent || '';
    // Formatted in tenant timezone without seconds (never "5:16:52 م 2026/12/24").
    expect(text).not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
    expect(text).toContain('إنستاباي');
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد المطابقة' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('sale', 7));
  });

  it('distinguishes confirmed learned locations from pending learning and formats observation timestamps without seconds', async () => {
    const { container } = wrap(<VanCustomerLocationAdminTab />);
    expect(await screen.findByText(/ماركت السلام/)).toBeTruthy();
    expect(screen.getAllByText(/موقع مؤكد/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/قيد التعلّم \(2 نقطة\)/)).toBeTruthy();

    // Filtering by learned shows only confirmed customers.
    fireEvent.click(screen.getByRole('button', { name: 'موقع مؤكد' }));
    expect(screen.queryByText(/بقالة النور/)).toBeNull();
    expect(screen.getByText(/ماركت السلام/)).toBeTruthy();

    fireEvent.change(
      screen.getByPlaceholderText('ابحث باسم العميل أو الكود أو التليفون'),
      { target: { value: 'ماركت السلام' } },
    );
    const result = await screen.findByRole('button', { name: /ماركت السلام/ });
    expect(searchCustomers).toHaveBeenCalledWith({ search: 'ماركت السلام' });
    fireEvent.click(result);
    expect(await screen.findByText(/المكان المؤكد/)).toBeTruthy();
    expect(getLoc).toHaveBeenCalledWith(3);
    expect(container.textContent || '').toContain('تسجيل وصول محل');
    expect(container.textContent || '').not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
    expect(screen.getByRole('button', { name: 'تصفير المكان المتعلم' })).toBeTruthy();
  });
});
