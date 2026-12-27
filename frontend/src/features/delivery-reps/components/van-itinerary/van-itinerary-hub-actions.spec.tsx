// INV-VAN-HUB-SALE-SINGLE-VISIT-START: hub sale/return/collection
// tiles must hand off ONCE to the page handler, which owns starting
// the visit. Starting the visit in the tile AND again in the page
// handler swallowed the navigation: the second start saw the GPS
// lock still held by the first and returned silently, leaving the
// rep on the route list with only the GPS toast (owner device
// 2026-12-27, بن شلبي).
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { VanItineraryHubActions } from './van-itinerary-hub-actions';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

function setup() {
  const props = {
    selectedCustomerForHub: {
      customerId: 7, customerName: 'بن شلبي', customerPhone: '', customerAddress: '',
      customerCode: 'C-3306', route: '', visitDays: [], locationUrl: '', balance: 0,
      creditLimit: 0, visitStatus: 'pending' as const, repeatedNegativesCount: 0,
      hasRepeatedNegativeAlert: false,
    },
    setSelectedCustomerForHub: vi.fn(),
    setInventoryCustomer: vi.fn(),
    setSurveyCustomer: vi.fn(),
    setSwapCustomer: vi.fn(),
    setStatementModalCust: vi.fn(),
    openNegativeVisitModal: vi.fn(),
    onSelectCustomerForSale: vi.fn(),
    onSelectCustomerForReturn: vi.fn(),
    onSelectCustomerForCollection: vi.fn(),
    activeVisit: null,
    onStartVisit: vi.fn(),
    getReasonLabel: () => '',
  };
  render(<VanItineraryHubActions {...props} />);
  return props;
}

describe('hub tiles hand off once (INV-VAN-HUB-SALE-SINGLE-VISIT-START)', () => {
  it('new sale invoice: page handler once, tile never starts the visit itself', () => {
    const p = setup();
    fireEvent.click(screen.getByText('فاتورة بيع جديدة'));
    expect(p.onSelectCustomerForSale).toHaveBeenCalledTimes(1);
    expect(p.onSelectCustomerForSale).toHaveBeenCalledWith(7);
    expect(p.onStartVisit).not.toHaveBeenCalled();
    expect(p.setSelectedCustomerForHub).toHaveBeenCalledWith(null);
  });

  it('return and collection tiles follow the same single hand-off', () => {
    const p = setup();
    fireEvent.click(screen.getByText('مرتجع بضاعة'));
    expect(p.onSelectCustomerForReturn).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('سند تحصيل نقدية'));
    expect(p.onSelectCustomerForCollection).toHaveBeenCalledTimes(1);
    expect(p.onStartVisit).not.toHaveBeenCalled();
  });
});
