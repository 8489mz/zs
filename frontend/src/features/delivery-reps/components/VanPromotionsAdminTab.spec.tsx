/*
 * New file: frontend/src/features/delivery-reps/components/VanPromotionsAdminTab.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-PROMO-CATALOG-ADMIN, P3 — supervisor-sweep
 * bug 5, live trial emad 2026-12-02): the promotions tab fetched its
 * item-picker catalog with getAvailableProducts, which calls the
 * DRIVER endpoint (/api/driver-portal/van-sales/available-products)
 * with driver auth headers — the supervisor session has no driver
 * token, so the call returned nothing and BOTH item pickers were
 * empty: no promotion could be created at all. The tab now uses the
 * admin endpoint (getAdminAvailableProducts) and both pickers are
 * searchable.
 *
 * WHAT IS DRIVEN (real admin tab, mocked api): open the create
 * dialog with two products on the admin endpoint.
 * - Case 1: the admin catalog endpoint is called, the driver
 *   endpoint is never called, both pickers render a search field,
 *   and the condition picker offers the admin catalog items.
 *
 * NOT DRIVEN: the backend admin available-products endpoint itself
 * (proven by the van-load admin specs, which drive the same
 * endpoint); the promotion create submit (out of scope for this
 * package — the pickers being empty was the blocker).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanPromotionsAdminTab } from './VanPromotionsAdminTab';
import { createTestQueryClient } from '@/test/test-query-client';

// jsdom has no Element.scrollIntoView; the shared CustomSelect calls it
// when its dropdown opens.
window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

const {
  mockFetchPromotions,
  mockGetAdminProducts,
  mockGetDriverProducts,
} = vi.hoisted(() => ({
  mockFetchPromotions: vi.fn(),
  mockGetAdminProducts: vi.fn(),
  mockGetDriverProducts: vi.fn(),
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
      fetchAdminPromotions: mockFetchPromotions,
      getAdminAvailableProducts: mockGetAdminProducts,
      getAvailableProducts: mockGetDriverProducts,
      createAdminPromotion: vi.fn(),
      updateAdminPromotion: vi.fn(),
      deleteAdminPromotion: vi.fn(),
      toggleAdminPromotionActive: vi.fn(),
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn().mockResolvedValue(true),
}));

const adminProducts = [
  { id: 1, name: 'صنف أ', barcode: '622000000001', sku: 'A1', retailPrice: 50, unit: 'قطعة', totalStock: 100, warehouseStocks: [] },
  { id: 2, name: 'صنف ب', barcode: '622000000002', sku: 'B1', retailPrice: 80, unit: 'قطعة', totalStock: 40, warehouseStocks: [] },
];

function renderTab(bogoEnabled = true) {
  const queryClient = createTestQueryClient();
  mockFetchPromotions.mockResolvedValue({ promotions: [] });
  mockGetAdminProducts.mockResolvedValue(adminProducts);
  mockGetDriverProducts.mockResolvedValue([]);
  render(
    <QueryClientProvider client={queryClient}>
      <VanPromotionsAdminTab bogoEnabled={bogoEnabled} />
    </QueryClientProvider>,
  );
}

describe('VanPromotionsAdminTab product pickers', () => {
  it('loads the picker catalog from the admin endpoint and both pickers are searchable', async () => {
    renderTab();
    fireEvent.click(screen.getByText('إضافة عرض ترويجي'));
    await waitFor(() => expect(mockGetAdminProducts).toHaveBeenCalled());
    expect(mockGetDriverProducts).not.toHaveBeenCalled();
    // Both item pickers render a search field (CustomSelect searchable):
    // a searchable picker's trigger is an input whose value is the
    // selected option's label, so the two '' options' labels identify
    // exactly the condition picker and the reward picker.
    await waitFor(() => {
      const values = [...document.querySelectorAll('input[name="custom_select_search_field"]')].map(
        (el) => (el as HTMLInputElement).value,
      );
      expect(values).toContain('اختر الصنف المطلوب...');
      expect(values).toContain('اختر صنف البونص المجاني...');
    });
    // The condition picker offers the admin catalog items.
    fireEvent.click(screen.getByDisplayValue('اختر الصنف المطلوب...'));
    await waitFor(() => expect(screen.getByText('صنف أ (50 ج.م)')).toBeTruthy());
    expect(screen.getByText('صنف ب (80 ج.م)')).toBeTruthy();
  });

  it('week-1 lock: free_bonus is disabled and the form stays on a discount reward', async () => {
    renderTab(false);
    fireEvent.click(screen.getByText('إضافة عرض ترويجي'));
    // Locked default is a discount reward, not free_bonus: no bonus
    // item picker is rendered.
    await waitFor(() => {
      expect(screen.getByDisplayValue('خصم نسبة مئوية (%)')).toBeTruthy();
    });
    expect(screen.queryByDisplayValue('اختر صنف البونص المجاني...')).toBeNull();
    // Picking free_bonus from the reward-type list is refused.
    fireEvent.click(screen.getByDisplayValue('خصم نسبة مئوية (%)'));
    await waitFor(() => expect(screen.getByText('بونص عيني مجاني (0.00 ج.م)')).toBeTruthy());
    fireEvent.click(screen.getByText('بونص عيني مجاني (0.00 ج.م)'));
    await waitFor(() => {
      expect(screen.getByDisplayValue('خصم نسبة مئوية (%)')).toBeTruthy();
    });
    expect(screen.queryByDisplayValue('اختر صنف البونص المجاني...')).toBeNull();
  });
});
