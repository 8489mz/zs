/*
 * INV-VAN-RECEIPT-MODAL-COMPACT (2026-12-24, owner Sunmi V2 Pro
 * photos): the receipt modal needed 3 scrolls. Printer setup is
 * collapsed behind «إعدادات الطابعة» (default closed, remembered),
 * success header is one small line, WhatsApp is one row, print
 * buttons stay in the sticky footer.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VanSalesReceiptModal } from '../components/VanSalesReceiptModal';
import type { VanSaleReceiptData } from '../utils/van-sales-receipt.utils';
import { cacheVanReceiptSettings } from '../api/van-sales/van-receipt-settings-cache';
import { queryClient } from '@/app/providers';

const getActiveTripMock = vi.fn(async () => ({ hasActiveTrip: true }));
vi.mock('../api/van-sales.api', () => ({
  vanSalesApi: {
    getActiveTrip: () => getActiveTripMock(),
  },
}));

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
  warehouseName: 'رصيد الفرع الرئيسي',
  items: [
    { productId: 1, name: 'اوزمو 4 صابع 20 قطعه', qty: 1, unitName: 'علبة', unitPrice: 860, lineTotal: 860 },
    { productId: 2, name: 'اوريو مغطس 20 جنيه 9 قطع', qty: 1, unitName: 'علبة', unitPrice: 150, lineTotal: 150 },
  ],
  subtotal: 1010,
  discount: 0,
};

describe('VanSalesReceiptModal compact layout & unified POS print', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    queryClient.clear();
    getActiveTripMock.mockReset();
    getActiveTripMock.mockResolvedValue({ hasActiveTrip: true });
    delete (window as unknown as { VanPrinter?: unknown }).VanPrinter;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as { VanPrinter?: unknown }).VanPrinter;
  });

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
    // Owner 2026-12-24: Bluetooth + WhatsApp + close on ONE row.
    const footer = screen.getByText('إغلاق').closest('.standard-dialog-footer') as HTMLElement;
    expect(footer.style.flexWrap).toBe('nowrap');
  });

  it('dialog shell respects Android nav-bar safe area (dvh, short-screen rule)', () => {
    const css = readFileSync(join(process.cwd(), 'src/styles/partials/global-dialog-shell.css'), 'utf8');
    expect(css).toContain('height: 100dvh');
    expect(css).toContain('max-height: calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)');
    expect(css).toContain('max-height: calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 76px)');
    expect(css).toContain('padding-bottom: env(safe-area-inset-bottom, 0px)');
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

  it('Native Android APK refreshes active-trip receipt settings BEFORE printing and honours vanPrintShowWarehouse=false through POS model (INV-VAN-RECEIPT-UNIFIED-POS-MODEL)', async () => {
    // Seed stale settings where warehouse was ON; active-trip refresh flips it OFF and sets boxed theme.
    localStorage.setItem('zs_driver_portal_token', 'tok');
    localStorage.setItem('zs_driver_portal_rep', JSON.stringify({ id: 4, name: 'محسن', tenantId: 't-emad' }));
    cacheVanReceiptSettings({
      brandName: 'عماد فخري للتوزيع',
      posReceiptTheme: 'classic',
      vanPrintShowWarehouse: true,
    });
    // Use codepage mode in jsdom so we can inspect the exact POS-model lines delivered to VanPrinter.
    localStorage.setItem('zs_van_native_printer_method', 'codepage');

    getActiveTripMock.mockImplementation(async () => {
      cacheVanReceiptSettings({
        brandName: 'عماد فخري للتوزيع',
        posReceiptTheme: 'boxed',
        vanPrintShowWarehouse: false,
      });
      return { hasActiveTrip: true };
    });

    const printReceiptLines = vi.fn(() => JSON.stringify({ ok: true, bytes: 420, method: 'codepage', transport: 'classic' }));
    const printEscPos = vi.fn(() => JSON.stringify({ ok: true, bytes: 900, transport: 'classic' }));
    (window as unknown as { VanPrinter: unknown }).VanPrinter = {
      getStatus: vi.fn(() => JSON.stringify({ ok: true, connected: true, transport: 'classic', address: 'AA:BB:CC:DD:EE:FF', name: 'XP-P323B' })),
      listBondedPrinters: vi.fn(() => JSON.stringify({ ok: true, printers: [] })),
      startBleScan: vi.fn(() => JSON.stringify({ ok: true })),
      getBleScanResults: vi.fn(() => JSON.stringify({ ok: true, printers: [] })),
      connect: vi.fn(() => JSON.stringify({ ok: true })),
      disconnect: vi.fn(() => JSON.stringify({ ok: true })),
      printEscPos,
      printReceiptLines,
    };

    render(<VanSalesReceiptModal receipt={receipt} warehouseName="رصيد الفرع الرئيسي" onClose={() => {}} />);

    // Pre-warm refresh fires on mount; clicking Print uses the refreshed settings with zero stale warehouse.
    fireEvent.click(screen.getByText(/بلوتوث ESC\/POS/));

    await waitFor(() => {
      expect(printReceiptLines).toHaveBeenCalledTimes(1);
    });
    expect(getActiveTripMock).toHaveBeenCalledTimes(1);
    const sentLines = JSON.parse((printReceiptLines.mock.calls as unknown as string[][])[0][0]) as Array<{ text: string }>;
    const joined = sentLines.map((l) => l.text).join('\n');
    expect(joined).toContain('+----------------------------------------------+');
    expect(joined).not.toMatch(/^={8,}$/m);
    expect(joined).not.toContain('رصيد الفرع الرئيسي');
  });
});
