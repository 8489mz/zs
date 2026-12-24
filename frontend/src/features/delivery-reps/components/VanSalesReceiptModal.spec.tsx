/*
 * INV-VAN-RECEIPT-MODAL-COMPACT (2026-12-24, owner Sunmi V2 Pro
 * photos): the receipt modal needed 3 scrolls. Printer setup is
 * collapsed behind «إعدادات الطابعة» (default closed, remembered),
 * success header is one small line, WhatsApp is one row, print
 * buttons stay in the sticky footer.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VanSalesReceiptModal } from './VanSalesReceiptModal';
import type { VanSaleReceiptData } from '../utils/van-sales-receipt.utils';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

const receipt: VanSaleReceiptData = {
  docNo: 'VAN-261224-0004',
  saleId: 16701,
  total: 1010,
  paymentMethod: 'cash',
  customerName: 'سوبرماركت النور',
  customerPhone: '01012345001',
  customerCode: 'PS-1001',
  repName: 'محسن',
  items: [
    { productId: 1, name: 'اوزمو 4 صابع 20 قطعه', qty: 1, unitName: 'علبة', unitPrice: 860, lineTotal: 860 },
    { productId: 2, name: 'اوريو مغطس 20 جنيه 9 قطع', qty: 1, unitName: 'علبة', unitPrice: 150, lineTotal: 150 },
  ],
  subtotal: 1010,
  discount: 0,
};

describe('VanSalesReceiptModal compact layout', () => {
  beforeEach(() => window.localStorage.clear());

  it('printer setup collapsed by default, opens on toggle, choice remembered', () => {
    render(<VanSalesReceiptModal receipt={receipt} onClose={() => {}} />);
    expect(screen.queryByText('مقاس طابعة البلوتوث:')).toBeNull();
    expect(screen.queryByText('تغيير الطابعة')).toBeNull();
    fireEvent.click(screen.getByText('إعدادات الطابعة'));
    expect(screen.getByText('مقاس طابعة البلوتوث:')).toBeTruthy();
    expect(screen.getByText('تغيير الطابعة')).toBeTruthy();
    expect(window.localStorage.getItem('zs_van_receipt_printer_settings_open')).toBe('1');
  });

  it('one-line success, WhatsApp row without long explanation, print buttons present', () => {
    render(<VanSalesReceiptModal receipt={receipt} onClose={() => {}} />);
    expect(screen.getByText('تم إصدار الفاتورة الميدانية بنجاح')).toBeTruthy();
    expect(screen.queryByText(/أدخل أو راجع رقم هاتف العميل/)).toBeNull();
    expect(screen.getByText('إرسال واتساب')).toBeTruthy();
    expect(screen.getByText(/بلوتوث ESC\/POS/)).toBeTruthy();
    expect(screen.queryByText(/طباعة حرارية/)).toBeNull(); // rep/mobile: no thermal button
    expect(screen.getByText('مشاركة واتساب')).toBeTruthy();
    expect(screen.getByText('إغلاق')).toBeTruthy();
  });

  it('thermal button only on clear desktop (cashier-for-rep)', () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('min-width: 1024px'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    })) as unknown as typeof window.matchMedia;
    try {
      render(<VanSalesReceiptModal receipt={receipt} onClose={() => {}} />);
      expect(screen.getByText(/طباعة حرارية/)).toBeTruthy();
      expect(screen.getByText(/بلوتوث ESC\/POS/)).toBeTruthy();
    } finally {
      window.matchMedia = original;
    }
  });
});
