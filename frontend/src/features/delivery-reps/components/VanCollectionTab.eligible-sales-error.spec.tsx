/*
 * P1-54 (Pack 1): when fetching a customer's eligible invoices for
 * a field return failed (offline / network error), the query error
 * was dropped and the form rendered the empty state — "لا توجد
 * فواتير مرحلة سابقة لهذا العميل" — telling the rep the customer
 * has no invoices when the truth was the fetch never landed. The
 * error state is now separate, with an explicit unavailable-offline
 * notice and a retry that refetches.
 *
 * WHAT IS DRIVEN (real VanCollectionTab in return mode, mocked
 * eligible-sales API, same harness shape as VanCollectionTab.spec.tsx):
 * - Case 1: fetch rejects -> offline/error notice shown, the
 *   no-invoices text absent, retry button present; tapping retry
 *   refetches and a then-empty result shows the honest empty state.
 * - Case 2: fetch resolves empty -> no-invoices text shown, no
 *   error notice, no retry button.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VanCollectionTab } from './VanCollectionTab';
import { createTestQueryClient } from '@/test/test-query-client';

window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

const { mockGetEligibleSales, mockSubmitReturn } = vi.hoisted(() => ({
  mockGetEligibleSales: vi.fn(),
  mockSubmitReturn: vi.fn(),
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
      getCustomerEligibleSales: mockGetEligibleSales,
      submitFieldReturn: mockSubmitReturn,
    },
  };
});

vi.mock('../offline/van-sales-offline.db', () => ({
  vanOfflineDb: {
    recordOfflineReturn: vi.fn(),
  },
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const customer: any = {
  id: 3060,
  name: 'محل اختبار جملة 1',
  phone: '01122220001',
  balance: 18,
  creditLimit: 5000,
  customerCode: 'C-3060',
};

const ERROR_TEXT = 'تعذر جلب فواتير العميل السابقة';
const EMPTY_TEXT = 'لا توجد فواتير مرحلة سابقة لهذا العميل.';

function renderReturnTab() {
  const queryClient = createTestQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <VanCollectionTab
        tripId={6}
        customers={[customer]}
        colCustomerId=""
        onColCustomerChange={() => {}}
        colAmount=""
        onColAmountChange={() => {}}
        onSubmitCollection={() => {}}
        isSubmitting={false}
        initialSubMode="return"
        initialReturnCustomerId={customer.id}
      />
    </QueryClientProvider>,
  );
}

describe('P1-54 eligible-invoices error state is distinct from no-invoices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('case 1: fetch rejects -> offline notice + retry, never the no-invoices text; retry refetches', async () => {
    mockGetEligibleSales.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce([]);
    renderReturnTab();

    expect(await screen.findByText(new RegExp(ERROR_TEXT))).toBeTruthy();
    expect(screen.queryByText(EMPTY_TEXT)).toBeNull();
    expect(mockGetEligibleSales).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'إعادة المحاولة' }));

    // The retry lands an honest empty result: empty state replaces
    // the error notice.
    expect(await screen.findByText(EMPTY_TEXT)).toBeTruthy();
    expect(screen.queryByText(new RegExp(ERROR_TEXT))).toBeNull();
    expect(mockGetEligibleSales).toHaveBeenCalledTimes(2);
    expect(mockSubmitReturn).not.toHaveBeenCalled();
  });

  it('case 2: fetch resolves empty -> no-invoices text, no error notice, no retry', async () => {
    mockGetEligibleSales.mockResolvedValue([]);
    renderReturnTab();

    expect(await screen.findByText(EMPTY_TEXT)).toBeTruthy();
    expect(screen.queryByText(new RegExp(ERROR_TEXT))).toBeNull();
    expect(screen.queryByRole('button', { name: 'إعادة المحاولة' })).toBeNull();
  });
});
