/*
 * New file: frontend/src/features/delivery-reps/components/VanSalesHistoryTab.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-PIECE-COUNT-BASIS, part of P9): the
 * history piece total counted cartons as pieces — invoice
 * VAN-261113-0002 (2 cartons of A) contributed "2 قطعة" to the total,
 * so the day showed 21 pieces while the true piece count was 43.
 * The stored packagingBreakdown.piecesCount was built as
 * cart.reduce((s, it) => s + it.qty, 0) — raw cart qty — and the
 * no-breakdown fallback summed raw sale-item qty too, even though
 * the items carry unitMultiplier.
 *
 * WHAT IS DRIVEN (real tab, mocked vanSalesApi.getDriverSales):
 * two sales — (a) 2 cartons (qty 2, unitMultiplier 12) with NO
 * packagingBreakdown, (b) 12 pieces (qty 12, unitMultiplier 1) with
 * a stored breakdown of 12 pieces — and assert the "الطرود" total
 * is 36 pieces (24 + 12), not 14, and the per-sale line for (a)
 * reads 24 pieces, not 2.
 *
 * NOT DRIVEN: the sale-time piecesCount computation itself (pinned
 * via the receipt path in the page spec flow); already-stored
 * breakdowns keep their wrong count (prospective only).
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { vanSalesApi } from '../api/van-sales.api';
import { VanSalesHistoryTab } from './VanSalesHistoryTab';
import { VanSalesReceiptModal } from './VanSalesReceiptModal';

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

const mockSales = [
  {
    id: 1,
    docNo: 'VAN-261113-0002',
    total: 288,
    subtotal: 288,
    discount: 0,
    paymentMethod: 'cash',
    paidAmount: 288,
    remainingCredit: 0,
    createdAt: new Date().toISOString(),
    packagingBreakdown: null,
    customerId: 3060,
    customerName: 'محل اختبار جملة 1',
    itemsCount: 1,
    items: [
      { productId: 1, name: 'صنف اختبار جملة أ', qty: 2, unitPrice: 144, lineTotal: 288, unitMultiplier: 12 },
    ],
  },
  {
    id: 2,
    docNo: 'VAN-261113-0003',
    total: 288,
    subtotal: 288,
    discount: 0,
    paymentMethod: 'credit',
    paidAmount: 0,
    remainingCredit: 288,
    createdAt: new Date().toISOString(),
    packagingBreakdown: { cartonsCount: 0, piecesCount: 12, itemsCount: 1 },
    customerId: 3060,
    customerName: 'محل اختبار جملة 1',
    itemsCount: 1,
    items: [
      { productId: 2, name: 'صنف اختبار جملة ب', qty: 12, unitPrice: 24, lineTotal: 288, unitMultiplier: 1 },
    ],
  },
];

vi.mock('../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getDriverSales: vi.fn(() => Promise.resolve({ ok: true, sales: mockSales })),
    },
  };
});

function renderTab(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={queryClient}>
      <VanSalesHistoryTab tripId={6} customers={[]} onViewReceipt={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.mocked(vanSalesApi.getDriverSales).mockReset();
  vi.mocked(vanSalesApi.getDriverSales).mockResolvedValue({ ok: true, sales: mockSales } as any);
});

describe('VanSalesHistoryTab piece total', () => {
  it('counts cartons as pieces (qty x unitMultiplier), not as 1 piece', async () => {
    renderTab();
    expect(await screen.findByText('#VAN-261113-0002')).toBeTruthy();
    const parcelsLabel = screen.getByText('الطرود');
    const parcelsCell = parcelsLabel.parentElement;
    expect(parcelsCell?.textContent).toContain('36');
    expect(document.body.textContent).toContain('24 قطعة');
  });
});

describe('VanSalesHistoryTab sync status (INV-VAN-REP-RECEIPT-SYNC-STATUS)', () => {
  it('shows the system sale id and synced badge on each history row', async () => {
    renderTab();
    expect(await screen.findByText('#VAN-261113-0002')).toBeTruthy();
    expect(document.body.textContent).toContain('قيد #1');
    expect(document.body.textContent).toContain('قيد #2');
    expect(screen.getAllByText('مُرحّلة للنظام')).toHaveLength(2);
  });
});

describe('VanSalesHistoryTab refetch on entry (INV-VAN-SALES-HISTORY-REFETCH-ON-ENTRY)', () => {
  it('refetches on every tab entry instead of replaying a fresh cached list', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = renderTab(queryClient);
    expect(await screen.findByText('#VAN-261113-0002')).toBeTruthy();
    expect(vanSalesApi.getDriverSales).toHaveBeenCalledTimes(1);
    first.unmount();

    // Immediate re-entry (the tab unmounts on switch): the cached
    // list is seconds old, yet entry must ask the server again —
    // a sale issued meanwhile, or one transient empty response,
    // must not stick. RED on the old 15s staleTime: no second call.
    renderTab(queryClient);
    await waitFor(() => expect(vanSalesApi.getDriverSales).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('#VAN-261113-0002')).toBeTruthy();
  });

  it('a failed fetch shows an error with retry, never the empty-history message', async () => {
    vi.mocked(vanSalesApi.getDriverSales).mockRejectedValue(new Error('network down'));
    renderTab();
    expect(await screen.findByText('تعذر جلب سجل الفواتير')).toBeTruthy();
    expect(screen.getByText('إعادة المحاولة')).toBeTruthy();
    expect(screen.queryByText('لا توجد فواتير بيع مسجلة')).toBeNull();
  });
});

describe('VanSalesReceiptModal sync status (INV-VAN-REP-RECEIPT-SYNC-STATUS)', () => {
  const baseReceipt = {
    docNo: 'VAN-261203-0004',
    total: 860,
    paymentMethod: 'cash',
    customerName: 'عميل اختبار',
    items: [{ productId: 1, name: 'صنف اختبار', qty: 1, unitPrice: 860, lineTotal: 860 }],
  };

  it('shows the system sale id and synced badge for an online sale', () => {
    render(<VanSalesReceiptModal receipt={{ ...baseReceipt, saleId: 4242 }} onClose={() => {}} />);
    expect(document.body.textContent).toContain('رقم القيد بالنظام:');
    expect(document.body.textContent).toContain('#4242');
    expect(screen.getByText('مُرحّلة للنظام')).toBeTruthy();
  });

  it('shows pending-sync and hides the negative placeholder id for an offline sale', () => {
    render(
      <VanSalesReceiptModal
        receipt={{ ...baseReceipt, saleId: -1730000000000, isOffline: true }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText('بانتظار المزامنة')).toBeTruthy();
    expect(document.body.textContent).not.toContain('رقم القيد بالنظام:');
    expect(document.body.textContent).not.toContain('-1730000000000');
  });
});

describe('VanSalesHistoryTab reprint (INV-VAN-HISTORY-REPRINT-BLUETOOTH)', () => {
  it('reprint button says Bluetooth (not 80mm) and opens the receipt modal', async () => {
    const onViewReceipt = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <VanSalesHistoryTab tripId={6} customers={[]} onViewReceipt={onViewReceipt} />
      </QueryClientProvider>,
    );
    const buttons = await screen.findAllByText('إعادة طباعة بلوتوث');
    expect(buttons.length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('إعادة طباعة (80mm)');
    fireEvent.click(buttons[0]);
    expect(onViewReceipt).toHaveBeenCalled();
  });
});

describe('VanSalesHistoryTab western digits (INV-VAN-ABOUT-BRAND-LINE)', () => {
  it('invoice date/time use western digits, never Arabic-Indic', async () => {
    renderTab();
    expect(await screen.findByText('#VAN-261113-0002')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[٠-٩]/);
    expect(document.body.textContent).toMatch(/\d{2}\u200f?\/\d{2}\u200f?\/\d{4}/);
  });
});
