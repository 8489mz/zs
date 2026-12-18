import { render, screen } from '@testing-library/react';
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
});
