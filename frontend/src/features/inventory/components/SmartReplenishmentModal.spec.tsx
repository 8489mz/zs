import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SmartReplenishmentModal } from './SmartReplenishmentModal';
import { inventoryReplenishmentApi } from '@/features/inventory/api/inventory-replenishment.api';

// Round 10 A12: the smart shelf was unreachable from POS — an
// out-of-stock card click only toasted. The modal now opens focused
// on that product: it calls the existing suggestions endpoint, shows
// only that product's row, its alternative warehouses with quantities,
// and the out-of-all-warehouses badge when the enterprise total is 0.

vi.mock('@/features/inventory/api/inventory-replenishment.api', () => ({
  inventoryReplenishmentApi: {
    getSuggestions: vi.fn(),
    execute: vi.fn(),
  },
}));

const catalogMock = vi.hoisted(() => ({
  locationsQuery: {
    data: [
      { id: 1, name: 'المستودع الرئيسي' },
      { id: 2, name: 'صالة المحل' },
    ],
    refetch: () => Promise.resolve({ data: [] }),
  },
}));

vi.mock('@/features/inventory/hooks/useInventoryActionCatalog', () => ({
  useInventoryActionCatalog: () => catalogMock,
}));

vi.mock('@/shared/hooks/use-location-mutations', () => ({
  useCreateLocationMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));

const getSuggestions = vi.mocked(inventoryReplenishmentApi.getSuggestions);

function suggestionItem(overrides: Record<string, unknown> = {}) {
  return {
    productId: 2,
    productName: 'صنف نافذ',
    barcode: '6220000000024',
    currentShopStock: 0,
    warehouseStock: 0,
    totalEnterpriseStock: 11,
    alternativeLocations: [
      { locationId: 7, locationName: 'مخزن ب', qty: 3 },
      { locationId: 9, locationName: 'مخزن ج', qty: 8 },
    ],
    sold48h: 4,
    dailySalesRate: 2,
    daysOfSupplyRemaining: 5,
    suggestedQty: 6,
    reorderPoint: 0,
    costPrice: 10,
    salePrice: 15,
    urgency: 'out_of_stock' as const,
    sourcedFromLocationId: 9,
    sourcedFromLocationName: 'مخزن ج',
    effectiveSourceStock: 8,
    outOfEnterpriseStock: false,
    ...overrides,
  };
}

function renderFocusedModal() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SmartReplenishmentModal
        isOpen
        onClose={vi.fn()}
        focusProductId={2}
        focusProductName="صنف نافذ"
      />
    </QueryClientProvider>,
  );
}

describe('SmartReplenishmentModal focused from POS (Round 10 A12)', () => {
  it('calls the suggestions endpoint and shows only the focused product with per-warehouse alternative quantities', async () => {
    getSuggestions.mockResolvedValue({
      fromLocation: { id: 1, name: 'المستودع الرئيسي' },
      toLocation: { id: 2, name: 'صالة المحل' },
      items: [
        suggestionItem(),
        suggestionItem({ productId: 3, productName: 'صنف آخر' }),
      ],
      totalItems: 2,
      totalSuggestedQty: 12,
      coverageHours: 48,
    });

    renderFocusedModal();

    await waitFor(
      () => expect(screen.getByText('صنف نافذ')).toBeInTheDocument(),
      { timeout: 10000 },
    );
    expect(getSuggestions).toHaveBeenCalledWith(1, 2, 2);
    // The focus filter keeps the clicked product only.
    expect(screen.queryByText('صنف آخر')).not.toBeInTheDocument();
    // Every alternative warehouse shows its own quantity.
    expect(screen.getByText('مخزن ب: 3')).toBeInTheDocument();
    expect(screen.getByText('مخزن ج: 8')).toBeInTheDocument();
    // Stock exists somewhere, so no enterprise-out badge.
    expect(screen.queryByText('نفد من كافة مخازن المؤسسة بالكامل!')).not.toBeInTheDocument();
  });

  it('shows the out-of-all-warehouses badge when the enterprise total is zero', async () => {
    getSuggestions.mockResolvedValue({
      fromLocation: { id: 1, name: 'المستودع الرئيسي' },
      toLocation: { id: 2, name: 'صالة المحل' },
      items: [
        suggestionItem({
          totalEnterpriseStock: 0,
          alternativeLocations: [],
          urgency: 'unavailable_in_source' as const,
          sourcedFromLocationId: undefined,
          sourcedFromLocationName: undefined,
          effectiveSourceStock: 0,
          suggestedQty: 0,
          outOfEnterpriseStock: true,
        }),
      ],
      totalItems: 1,
      totalSuggestedQty: 0,
      coverageHours: 48,
    });

    renderFocusedModal();

    await waitFor(
      () =>
        expect(
          screen.getByText('نفد من كافة مخازن المؤسسة بالكامل!'),
        ).toBeInTheDocument(),
      { timeout: 10000 },
    );
  });
});
