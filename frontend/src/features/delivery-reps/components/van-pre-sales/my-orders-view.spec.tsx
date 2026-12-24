import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { MyOrdersView } from './my-orders-view';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback || _key,
    i18n: { language: 'ar' },
  }),
}));

/* R11 stray text: a bare code-comment literal sat as JSX text above
 * the reserved-orders list and rendered verbatim on the rep portal.
 * The view must render its heading and empty state with no such
 * literal in the rendered text. */
describe('MyOrdersView', () => {
  it('renders the reserved-orders heading without stray comment text', () => {
    const { container } = render(
      <MyOrdersView
        myOrders={[]}
        isMyOrdersLoading={false}
        isMyOrdersFetching={false}
        refetchMyOrders={vi.fn()}
      />,
    );

    expect(screen.getByText('سجل طلبياتي المحجوزة:')).toBeInTheDocument();
    expect(screen.getByText('لم تقم بحجز أي طلبيات مسبقة حتى الآن.')).toBeInTheDocument();
    expect(container.textContent).not.toContain('MY ORDERS SUB-TAB');
    expect(container.textContent).not.toContain('/*');
  });

  it('loaded order: Arabic status, items, and door-delivery form (INV-VAN-PRESALES-REP-DELIVERY-UI)', () => {
    const order: any = {
      id: 9,
      orderNumber: 'PS-9',
      status: 'loaded',
      paymentTerms: 'cash',
      customerName: 'عميل الحجز',
      totalAmount: 200,
      itemsCount: 1,
      createdAt: '2026-12-24T10:00:00Z',
      items: [
        {
          id: 31,
          productId: 5,
          productName: 'شوكولاتة',
          unitName: 'علبة',
          quantity: 2,
          unitMultiplier: 1,
          unitPrice: 100,
          lineTotal: 200,
        },
      ],
    };
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <MyOrdersView
          myOrders={[order]}
          isMyOrdersLoading={false}
          isMyOrdersFetching={false}
          refetchMyOrders={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText('محملة على العربية — جاهزة للتسليم')).toBeInTheDocument();
    expect(screen.getByText(/شوكولاتة/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('تسليم الطلبية للعميل'));
    expect(screen.getByText(/تسليم عند باب العميل/)).toBeInTheDocument();
    expect(screen.getByText('تأكيد التسليم وإصدار الفاتورة')).toBeInTheDocument();
  });
});
