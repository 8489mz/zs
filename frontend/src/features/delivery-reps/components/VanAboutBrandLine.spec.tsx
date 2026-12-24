/*
 * WHAT THIS PINS (INV-VAN-ABOUT-BRAND-LINE, 2026-12-24 owner):
 * - «منظومة زد لإدارة التوزيع والجملة» small line at the bottom of
 *   the اليومية (settlement) tab AND on the van rep login screen;
 *   tapping opens an about sheet with the program features and NO
 *   invented contact (no phone/website constant exists yet).
 * - Route-card invoice amount renders 2 decimals (660.00), never the
 *   raw backend numeric string (660.000).
 * - Settlement formula is one tidy nowrap line with exact legs
 *   (piasters kept), not the old wrapping toFixed(0) line.
 * - Rep-screen times use western digits (1:45 ص), never
 *   Arabic-Indic (١:٤٥ ص).
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import { VanAboutBrandLine, VAN_BRAND_LINE } from './VanAboutBrandLine';
import { VanSalesLogin } from './VanSalesLogin';
import { VanSettleTab } from './VanSettleTab';
import { SettleLedger } from './van-settle/settle-ledger';
import { formatTime } from './van-settle/settle-helpers';
import { VanItineraryCustomerList } from './van-itinerary/van-itinerary-customer-list';
import { formatCurrency } from '@/lib/format';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, fallback?: string) => fallback ?? _key,
      i18n: { language: 'ar' },
    }),
  };
});

vi.mock('@/shared/api/delivery-reps.api', () => ({
  driverPortalApi: { login: vi.fn() },
}));
vi.mock('@/shared/api/driver-session-storage', () => ({
  purgeLegacyDriverLocalStorage: vi.fn(),
}));

const ARABIC_INDIC = /[٠-٩]/;

describe('VanAboutBrandLine (INV-VAN-ABOUT-BRAND-LINE)', () => {
  it('shows the subtle brand line and opens an about sheet with features and no invented contact', () => {
    render(<VanAboutBrandLine />);
    const line = screen.getByTestId('van-about-brand-line');
    expect(line.textContent).toBe(VAN_BRAND_LINE);
    expect(screen.queryByTestId('van-about-sheet')).toBeNull();

    fireEvent.click(line);
    const sheet = screen.getByTestId('van-about-sheet');
    for (const feature of ['بيع ميداني', 'خط سير وزيارات', 'GPS', 'تحصيلات', 'تصفية يومية', 'بدون إنترنت', 'طباعة بلوتوث', 'حدود ائتمان']) {
      expect(sheet.textContent).toContain(feature);
    }
    // No program contact constant exists — the sheet must not invent one.
    expect(sheet.textContent).not.toMatch(/01[0-9]{9}/);
    expect(sheet.textContent).not.toMatch(/www\.|https?:|@/);
    expect(sheet.textContent).toContain('تواصل مع إدارة منشأتك');

    fireEvent.click(screen.getByText('إغلاق'));
    expect(screen.queryByTestId('van-about-sheet')).toBeNull();
  });

  it('brand line is present on the van rep login screen and opens the sheet', () => {
    render(
      <MemoryRouter>
        <VanSalesLogin onLoginSuccess={() => {}} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId('van-about-brand-line'));
    expect(screen.getByTestId('van-about-sheet').textContent).toContain(VAN_BRAND_LINE);
  });

  it('brand line is present at the bottom of the اليومية (settlement) tab', () => {
    const { container } = render(
      <VanSettleTab
        tripData={null as any}
        sales={[]}
        collections={[]}
        returns={[]}
        expenses={[]}
        packagingMovements={[]}
        inventory={[]}
        countedCash=""
        onCountedCashChange={() => {}}
        unloadRemaining={false}
        onUnloadRemainingChange={() => {}}
        onSubmitSettle={() => {}}
        isSubmitting={false}
      />,
    );
    const line = screen.getByTestId('van-about-brand-line');
    expect(line.textContent).toBe(VAN_BRAND_LINE);
    // Bottom of the tab: nothing but the line's own wrapper after it.
    expect(container.lastElementChild?.contains(line)).toBe(true);
    fireEvent.click(line);
    expect(screen.getByTestId('van-about-sheet')).toBeTruthy();
  });
});

describe('van rep screen formatting (INV-VAN-ABOUT-BRAND-LINE)', () => {
  it('route-card invoice amount renders 2 decimals, never 660.000', () => {
    const item: any = {
      customerId: 1,
      customerName: 'محل اختبار',
      customerPhone: '',
      customerAddress: '',
      customerCode: 'C1',
      route: 'خط 1',
      visitDays: [],
      locationUrl: '',
      balance: 0,
      creditLimit: 0,
      visitStatus: 'positive',
      // Backend numeric arrives as a 3-decimal string at runtime.
      todayVisit: { id: 1, visitType: 'positive', saleDocNo: 'VAN-261224-0001', saleTotal: '660.000' },
      repeatedNegativesCount: 0,
      hasRepeatedNegativeAlert: false,
      globalSeq: 1,
    };
    render(
      <VanItineraryCustomerList
        currentPage={1}
        setCurrentPage={() => {}}
        pageSize={20}
        handlePageSizeChange={() => {}}
        setSelectedCustomerForHub={() => {}}
        isReorderingMode={false}
        elapsedVisitSeconds={0}
        formatElapsed={() => ''}
        filtered={[item]}
        allSortedCustomers={[item]}
        totalPages={1}
        startIdx={0}
        districtGroups={[{ name: 'حي', items: [item], totalCount: 1, visitedCount: 1 }]}
        moveDistrict={() => {}}
        moveCustomer={() => {}}
        getReasonLabel={() => ''}
      />,
    );
    expect(document.body.textContent).toContain('660.00');
    expect(document.body.textContent).not.toContain('660.000');
    expect(formatCurrency('660.000')).toBe('660.00');
  });

  it('settlement formula is one nowrap line with exact legs', () => {
    render(
      <SettleLedger
        salesAmount={1870.5}
        cashSales={1870.5}
        creditSales={0}
        collectionsTotal={0}
        returnsAmount={0}
        totalInstapay={0}
        cashRefunds={0}
        creditReturns={0}
        totalTripExpenses={0}
        totalDiscounts={0}
        cashCollected={1870.5}
        isBlindSettlement={false}
        t={((_key: string, fallback?: string) => fallback ?? _key) as any}
      />,
    );
    const formula = screen.getByTestId('van-settle-formula');
    expect(formula.style.whiteSpace).toBe('nowrap');
    expect(formula.textContent).toContain('كاش المبيعات (1,870.5)');
    expect(formula.textContent).toContain('التحصيلات (0)');
    expect(formula.textContent).toContain('المنصرف (0)');
  });

  it('rep-screen time uses western digits with ص/م, never Arabic-Indic', () => {
    const time = formatTime('2026-12-24T01:45:00');
    expect(time).toMatch(/\d{1,2}:\d{2}/);
    expect(time).not.toMatch(ARABIC_INDIC);
    expect(time).toContain('ص');
  });
});
