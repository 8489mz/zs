/*
 * Pins INV-WAREHOUSE-VALUE-ONE-SOURCE on the frontend: the warehouses
 * list and the warehouse detail show the SAME server number from the
 * advanced-overview payload. The mocked catalog would make a browser
 * sum say 99,900 (100 units x cost 999); both screens must show the
 * server total 1,190 instead, so the detail total can never drift
 * from the list again.
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi } from 'vitest';
import { formatCurrency } from '@/lib/format';
import { WarehousesGridPage } from './pages/WarehousesGridPage';
import { WarehouseDetailsPage } from './pages/WarehouseDetailsPage';

const SERVER_TOTAL = 1190;

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn(), useParams: () => ({ id: '1' }) };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('@/features/inventory/hooks/useInventoryActionCatalog', () => ({
  useInventoryActionCatalog: () => ({
    locationsQuery: {
      data: [
        {
          id: 1,
          name: 'المخزن الرئيسي',
          code: 'WH-1',
          branchName: 'الرئيسي',
          branchId: 1,
          locationType: 'branch_stock',
        },
      ],
      refetch: vi.fn(),
    },
    branchesQuery: { data: [] },
    productsQuery: {
      data: [{ id: 1, name: 'صنف', barcode: '1', categoryId: 10, costPrice: 999, stockQty: 100 }],
      isLoading: false,
    },
    locationStocksQuery: {
      data: [{ productId: '1', locationId: '1', qty: 100 }],
      isLoading: false,
    },
  }),
}));

vi.mock('@/features/inventory/api/inventory.api', () => ({
  inventoryApi: {
    advancedOverview: vi.fn(() =>
      Promise.resolve({
        totalGlobalValue: SERVER_TOTAL,
        locations: [{ id: '1', name: 'المخزن الرئيسي', totalValue: SERVER_TOTAL, categories: [] }],
      }),
    ),
  },
}));

vi.mock('@/shared/api/catalog', () => ({
  catalogApi: { categories: vi.fn(() => Promise.resolve([])) },
}));

vi.mock('@/shared/hooks/use-location-mutations', () => ({
  useCreateLocationMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useUpdateLocationMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useDeleteLocationMutation: () => ({ isPending: false, mutate: vi.fn() }),
}));

vi.mock('@/shared/hooks/use-catalog-queries', () => ({
  useSettingsQuery: () => ({ data: undefined }),
}));

vi.mock('@/app/router/route-prefetch', () => ({
  prefetchRouteData: vi.fn(),
}));

vi.mock('@/shared/components/ProductCardModal', () => ({
  ProductCardModal: () => null,
}));

vi.mock('../components/AssignProductsModal', () => ({
  AssignProductsModal: () => null,
}));

function renderPage(page: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>{page}</QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('warehouse value: one server source', () => {
  it('list shows the server total', async () => {
    renderPage(<WarehousesGridPage />);
    expect(await screen.findAllByText(formatCurrency(SERVER_TOTAL))).not.toHaveLength(0);
    expect(screen.queryByText(formatCurrency(99900))).not.toBeInTheDocument();
  });

  it('detail shows the same server total, not a browser sum', async () => {
    renderPage(<WarehouseDetailsPage />);
    expect(await screen.findByText(formatCurrency(SERVER_TOTAL))).toBeInTheDocument();
    expect(screen.queryByText(formatCurrency(99900))).not.toBeInTheDocument();
  });
});
