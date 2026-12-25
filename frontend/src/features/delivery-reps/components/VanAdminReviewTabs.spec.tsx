import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const list = vi.fn(async () => ({
  ok: true, count: 1, pendingTotal: 500,
  items: [{ kind: 'sale', id: 7, docNo: 'VAN-1', amount: 500, paymentChannel: 'instapay', transferReference: 'REF1', customerId: 3, customerName: 'ماركت السلام', repId: 2, repName: 'حسين', tripId: 9, createdAt: '2026-12-24T10:00:00Z' }],
}));
const confirm = vi.fn(async (_kind: 'sale' | 'collection', _id: number) => ({ ok: true }));
const getLoc = vi.fn(async (_customerId: number) => ({
  customerId: 3, confirmedLat: 31.26, confirmedLng: 32.3, source: 'gps_learned', confirmedAt: null,
  observationCount: 1, observations: [{ id: 1, lat: 31.26, lng: 32.3, source: 'visit', repId: 2, saleId: null, visitId: 5, observedAt: '2026-12-24T10:00:00Z' }],
}));
const searchCustomers = vi.fn(async (_filters?: { search?: string }) => [
  { customerId: 3, customerName: 'ماركت السلام', customerCode: 'C-3', customerPhone: '01000000000', route: 'خط 1' },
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
  it('lists pending transfers and confirms one', async () => {
    wrap(<VanTransferReviewAdminTab />);
    expect(await screen.findByText(/ماركت السلام/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد المطابقة' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('sale', 7));
  });
  it('shows customer learned location (search by name, not numeric id)', async () => {
    wrap(<VanCustomerLocationAdminTab />);
    fireEvent.change(
      screen.getByPlaceholderText('ابحث باسم العميل أو الكود أو التليفون'),
      { target: { value: 'ماركت السلام' } },
    );
    const result = await screen.findByRole('button', { name: /ماركت السلام/ });
    expect(searchCustomers).toHaveBeenCalledWith({ search: 'ماركت السلام' });
    fireEvent.click(result);
    expect(await screen.findByText(/المكان المؤكد/)).toBeTruthy();
    expect(getLoc).toHaveBeenCalledWith(3);
    expect(screen.getByRole('button', { name: 'تصفير المكان المتعلم' })).toBeTruthy();
  });
});
