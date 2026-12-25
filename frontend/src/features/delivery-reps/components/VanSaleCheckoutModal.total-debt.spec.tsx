/*
 * Cross-rep debt privacy (2026-12-25, supersedes total-debt-visible):
 * rep B owes nothing with a customer whose total debt (another
 * rep's) fills the 100 limit — before confirmation he sees own
 * share 0 and available 0 with the over-limit warning, and NEVER
 * the total/other-rep amount. Unlimited credit never warns; limit
 * 0 without the flag is no credit; missing available credit (old
 * offline snapshot) reads unconfirmed.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VanSaleCheckoutModal } from './VanSaleCheckoutModal';
import { vanCustomerCreditView, vanCustomerWouldExceedCredit } from '../utils/van-customer-credit';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

const baseProps = {
  open: true,
  onClose: () => {},
  cartTotal: 50,
  cartItemsCount: 1,
  cartTotalPieces: 1,
  cartonsCount: '0',
  onCartonsCountChange: () => {},
  deliveryProofPhoto: '',
  onDeliveryProofPhotoChange: () => {},
  isSubmitting: false,
  onConfirmCheckout: vi.fn(),
};

describe('van customer cross-rep debt privacy before confirmation', () => {
  it('rep B: own 0, available 0, total hidden, over-limit warning pre-confirm', () => {
    render(
      <VanSaleCheckoutModal
        {...baseProps}
        customer={{ id: 9, name: 'محل البركة', balance: 0, availableCredit: 0, creditLimit: 100, creditUnlimited: false }}
      />,
    );
    expect(screen.getByText(/مديونيته معك/)).toBeTruthy();
    expect(screen.queryByText(/إجمالي المديونية/)).toBeNull();
    expect(screen.getByText(/المتاح من السقف/)).toBeTruthy();

    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    expect(screen.getByText(/العميل عدى سقف الائتمان — البيع الآجل مقفول/)).toBeTruthy();
    // Own-share after-balance: 0 + 50, never the hidden total + 50.
    expect(screen.queryByText(/150\.00/)).toBeNull();
    expect(screen.getAllByText(/50\.00/).length).toBeGreaterThan(0);
  });

  it('unlimited: available reads unlimited and credit never exceeds', () => {
    const customer = { balance: 0, availableCredit: null, creditLimit: 0, creditUnlimited: true };
    expect(vanCustomerCreditView(customer).unlimited).toBe(true);
    expect(vanCustomerWouldExceedCredit(customer, 100000)).toBe(false);
    render(<VanSaleCheckoutModal {...baseProps} customer={{ id: 9, name: 'محل', ...customer }} />);
    expect(screen.getByText(/ائتمان غير محدود/)).toBeTruthy();
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    expect(screen.queryByText(/العميل عدى سقف الائتمان — البيع الآجل مقفول/)).toBeNull();
  });

  it('limit 0 without the flag is no credit', () => {
    const customer = { balance: 0, availableCredit: 0, creditLimit: 0, creditUnlimited: false };
    expect(vanCustomerCreditView(customer).availableCredit).toBe(0);
    expect(vanCustomerWouldExceedCredit(customer, 1)).toBe(true);
  });

  it('missing available credit (old offline snapshot) reads unconfirmed', () => {
    const customer = { balance: 0, creditLimit: 100 };
    const view = vanCustomerCreditView(customer);
    expect(view.totalKnown).toBe(false);
    expect(view.availableCredit).toBeNull();
    render(<VanSaleCheckoutModal {...baseProps} customer={{ id: 9, name: 'محل', ...customer }} />);
    expect(screen.getAllByText(/غير مؤكد/).length).toBeGreaterThan(0);
  });
});
