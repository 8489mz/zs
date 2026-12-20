/*
 * Week-1 feature lock in the van admin console: Pre-Sales is
 * default-off server-side, so while it is not explicitly enabled
 * the admin nav must not offer the Pre-Sales tab at all, and the
 * Pre-Sales tab itself (deep link) must render a locked notice
 * with no orders/actions and fire no admin query. Enabling it in
 * settings brings both back.
 */
import { render, screen } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { createTestQueryClient } from '@/test/test-query-client';
import { AdminNavTabs } from '@/features/delivery-reps/pages/van-admin/admin-nav-tabs';
import { VanPreSalesAdminTab } from '../../components/VanPreSalesAdminTab';

const { mockListPreSales } = vi.hoisted(() => ({ mockListPreSales: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../api/van-sales.api', () => ({
  vanSalesApi: {
    listAdminPreSalesOrders: mockListPreSales,
    getAdminPreSalesOrderDetails: vi.fn(),
    approveAdminPreSalesOrder: vi.fn(),
    rejectAdminPreSalesOrder: vi.fn(),
    consolidateAdminPreSalesOrdersToRequisition: vi.fn(),
    convertAdminPreSalesOrderToInvoice: vi.fn(),
  },
}));

vi.mock('../../components/van-presales/pre-sales-kpi-cards', () => ({
  PreSalesKpiCards: () => null,
}));
vi.mock('../../components/van-presales/pre-sales-filter-bar', () => ({
  PreSalesFilterBar: () => null,
}));
vi.mock('../../components/van-presales/pre-sales-orders-table', () => ({
  PreSalesOrdersTable: () => null,
}));
vi.mock('../../components/van-presales/pre-sales-order-details', () => ({
  PreSalesOrderDetails: () => null,
}));
vi.mock('../../components/van-presales/pre-sales-consolidate-dialog', () => ({
  PreSalesConsolidateDialog: () => null,
}));
vi.mock('../../components/van-presales/pre-sales-reject-dialog', () => ({
  PreSalesRejectDialog: () => null,
}));

const navProps = {
  activeTab: 'trips' as const,
  pendingRequisitions: [],
  pendingReturns: [],
  pendingSwaps: [],
  pendingShortagesCount: 0,
  setActiveTab: vi.fn(),
  setSearchParams: vi.fn(),
  suspicionEventsCount: 0,
  isRepsLoading: false,
  vanDrivers: [],
};

describe('van admin week-1 Pre-Sales lock', () => {
  it('nav hides the Pre-Sales tab while locked, shows it when enabled', () => {
    const { rerender } = render(<AdminNavTabs {...navProps} preSalesEnabled={false} />);
    expect(screen.queryByText('طلبيات وحجوزات الميدان')).toBeNull();
    expect(screen.getByText('رحلات التوزيع')).toBeTruthy();

    rerender(<AdminNavTabs {...navProps} preSalesEnabled />);
    expect(screen.getByText('طلبيات وحجوزات الميدان')).toBeTruthy();
  });

  it('Pre-Sales tab renders a locked notice and fires no query while locked', () => {
    mockListPreSales.mockClear();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VanPreSalesAdminTab reps={[]} preSalesEnabled={false} />
      </QueryClientProvider>,
    );
    expect(screen.getByText('البيع المسبق (Pre-Sales) معطّل حالياً')).toBeTruthy();
    expect(mockListPreSales).not.toHaveBeenCalled();
  });
});
