/*
 * INV-VAN-CUSTOMER-TOTAL-DEBT-VISIBLE (2026-12-23): rep B owes
 * nothing with a customer whose TOTAL debt is 100 at a 100 limit —
 * before confirmation he must see own share 0, total 100, available
 * 0, and the over-limit warning on a credit sale. Unlimited credit
 * never warns; limit 0 without the flag is no credit; a missing
 * total (old offline snapshot) reads unconfirmed.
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

describe('van customer total debt before confirmation', () => {
  it('rep B: own 0, total 100, available 0, over-limit warning pre-confirm', () => {
    render(
      <VanSaleCheckoutModal
        {...baseProps}
        customer={{ id: 9, name: 'محل البركة', balance: 0, totalCompanyBalance: 100, creditLimit: 100, creditUnlimited: false }}
      />,
    );
    expect(screen.getByText(/مديونيته معك/)).toBeTruthy();
    expect(screen.getByText(/إجمالي مديونية العميل/)).toBeTruthy();
    expect(screen.getAllByText(/100\.00/).length).toBeGreaterThan(0);
    expect(screen.getByText(/المتاح من سقف الائتمان/)).toBeTruthy();

    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    expect(screen.getByText(/رصيد العميل بعد الفاتورة سيتجاوز الحد المسموح/)).toBeTruthy();
    // Total-based after-balance: 100 + 50, never the rep share + 50.
    expect(screen.getByText(/150\.00/)).toBeTruthy();
  });

  it('unlimited: available reads unlimited and credit never exceeds', () => {
    const customer = { balance: 0, totalCompanyBalance: 100, creditLimit: 0, creditUnlimited: true };
    expect(vanCustomerCreditView(customer).unlimited).toBe(true);
    expect(vanCustomerWouldExceedCredit(customer, 100000)).toBe(false);
    render(<VanSaleCheckoutModal {...baseProps} customer={{ id: 9, name: 'محل', ...customer }} />);
    expect(screen.getByText(/ائتمان غير محدود/)).toBeTruthy();
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    expect(screen.queryByText(/رصيد العميل بعد الفاتورة سيتجاوز الحد المسموح/)).toBeNull();
  });

  it('limit 0 without the flag is no credit', () => {
    const customer = { balance: 0, totalCompanyBalance: 0, creditLimit: 0, creditUnlimited: false };
    expect(vanCustomerCreditView(customer).availableCredit).toBe(0);
    expect(vanCustomerWouldExceedCredit(customer, 1)).toBe(true);
  });

  it('missing total (old offline snapshot) reads unconfirmed', () => {
    const customer = { balance: 0, creditLimit: 100 };
    const view = vanCustomerCreditView(customer);
    expect(view.totalKnown).toBe(false);
    expect(view.availableCredit).toBeNull();
    render(<VanSaleCheckoutModal {...baseProps} customer={{ id: 9, name: 'محل', ...customer }} />);
    expect(screen.getAllByText(/غير مؤكد/).length).toBeGreaterThan(0);
  });
});
