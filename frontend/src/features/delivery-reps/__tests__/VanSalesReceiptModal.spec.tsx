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
import {
  cacheVanReceiptSettings,
  __resetVanReceiptSettingsCacheStateForTests,
} from '../api/van-sales/van-receipt-settings-cache';
import { EscPosPrinterUtil } from '../utils/escpos-printer.util';
import { queryClient } from '@/app/providers';

const getActiveTripMock = vi.fn(async () => ({ hasActiveTrip: true }));
const getReceiptSettingsMock = vi.fn(async (): Promise<{ ok: boolean; receiptSettings: Record<string, unknown> }> => ({
  ok: true,
  receiptSettings: {},
}));
vi.mock('../api/van-sales.api', () => ({
  vanSalesApi: {
    getActiveTrip: () => getActiveTripMock(),
    getReceiptSettings: () => getReceiptSettingsMock(),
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
    __resetVanReceiptSettingsCacheStateForTests();
    getActiveTripMock.mockReset();
    getActiveTripMock.mockResolvedValue({ hasActiveTrip: true });
    getReceiptSettingsMock.mockReset();
    getReceiptSettingsMock.mockResolvedValue({ ok: true, receiptSettings: {} });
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
    // Degraded m=2 «فائق السرعة» toggle is removed so reps always print crisp 203x203 DPI m=0.
    expect(screen.queryByText('فائق السرعة')).toBeNull();
    expect(screen.getByText('تغيير الطابعة')).toBeTruthy();
    expect(window.localStorage.getItem('zs_van_receipt_printer_settings_open')).toBe('1');
  });

  it('one-line success, compact WhatsApp row, print buttons present', () => {
    render(<VanSalesReceiptModal receipt={receipt} onClose={() => {}} />);
    expect(screen.getByText('تم إصدار الفاتورة الميدانية بنجاح')).toBeTruthy();
    expect(screen.queryByText(/أدخل أو راجع رقم هاتف العميل/)).toBeNull();
    expect(screen.getByText('إرسال واتساب')).toBeTruthy();
    expect(screen.getByText('طباعة بلوتوث')).toBeTruthy();
    expect(screen.queryByText(/ESC\/POS \(80mm\)/)).toBeNull();
    expect(screen.queryByText(/طباعة حرارية/)).toBeNull(); // rep/mobile: no thermal button
    expect(screen.getByText('واتساب')).toBeTruthy();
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
      expect(screen.getByText('طباعة بلوتوث')).toBeTruthy();
    expect(screen.queryByText(/ESC\/POS \(80mm\)/)).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  it('Native Android APK refreshes fast /receipt-settings BEFORE EVERY print tap and honours vanPrintShowWarehouse=false immediately (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', async () => {
    localStorage.setItem('zs_driver_portal_token', 'tok');
    localStorage.setItem('zs_driver_portal_rep', JSON.stringify({ id: 4, name: 'محسن', tenantId: 't-emad' }));
    cacheVanReceiptSettings({
      brandName: 'عماد فخري للتوزيع',
      posReceiptTheme: 'classic',
      vanPrintShowWarehouse: true,
    });
    localStorage.setItem('zs_van_native_printer_method', 'codepage');

    let serverWarehouseFlag = true;
    getReceiptSettingsMock.mockImplementation(async () => ({
      ok: true,
      receiptSettings: {
        brandName: 'عماد فخري للتوزيع',
        posReceiptTheme: 'boxed',
        vanPrintShowWarehouse: serverWarehouseFlag,
      },
    }));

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
    await waitFor(() => expect(getReceiptSettingsMock).toHaveBeenCalledTimes(1));

    // Owner flips «إظهار المستودع» OFF on PC while modal is STILL open on the phone!
    serverWarehouseFlag = false;
    fireEvent.click(screen.getByText('طباعة بلوتوث'));

    await waitFor(() => {
      expect(printReceiptLines).toHaveBeenCalledTimes(1);
    });
    expect(getReceiptSettingsMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const sentLines = JSON.parse((printReceiptLines.mock.calls as unknown as string[][])[0][0]) as Array<{ text: string }>;
    const joined = sentLines.map((l) => l.text).join('\n');
    expect(joined).toContain('+----------------------------------------------+');
    expect(joined).not.toMatch(/^={8,}$/m);
    expect(joined).not.toContain('رصيد الفرع الرئيسي');
  });

  it('shows centered progress overlay during Bluetooth print while keeping button label concise (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', async () => {
    let resolvePrint!: (res: { ok: boolean; message: string }) => void;
    vi.spyOn(EscPosPrinterUtil, 'generatePosModelRasterBytes').mockResolvedValue(new Uint8Array([0x1b, 0x40]));
    vi.spyOn(EscPosPrinterUtil, 'printViaBluetooth').mockImplementation(
      (_bytes, opts) =>
        new Promise((resolve) => {
          opts?.onProgress?.(42);
          resolvePrint = resolve;
        }),
    );

    render(<VanSalesReceiptModal receipt={receipt} onClose={() => {}} />);
    fireEvent.click(screen.getByText('طباعة بلوتوث'));

    const overlay = await screen.findByTestId('van-bluetooth-print-progress-overlay');
    expect(overlay.textContent).toContain('جاري الإرسال للطابعة 42%');
    // Footer print button stays concise and never overflows with the long progress string.
    const printBtn = screen.getByRole('button', { name: 'جاري الطباعة...' });
    expect(printBtn).toBeTruthy();
    expect(printBtn.textContent).toBe('جاري الطباعة...');

    resolvePrint({ ok: true, message: 'تمت الطباعة' });
    await waitFor(() => {
      expect(screen.queryByTestId('van-bluetooth-print-progress-overlay')).toBeNull();
    });
  });

  it('iPhone Bluefy print enables ESC J whitespace skipping, 255-row bands, and smart preamble on Web Bluetooth (INV-VAN-SMOOTH-SPP-AND-BLUEFY-SPEED)', async () => {
    const genSpy = vi.spyOn(EscPosPrinterUtil, 'generatePosModelRasterBytes').mockResolvedValue(new Uint8Array([0x1b, 0x40]));
    vi.spyOn(EscPosPrinterUtil, 'printViaBluetooth').mockResolvedValue({ ok: true, message: 'تمت الطباعة' });
    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Bluefy',
      configurable: true,
    });
    try {
      render(<VanSalesReceiptModal receipt={receipt} onClose={() => {}} />);
      fireEvent.click(screen.getByText('طباعة بلوتوث'));
      await waitFor(() => expect(genSpy).toHaveBeenCalledTimes(1));
      expect(genSpy).toHaveBeenCalledWith(
        expect.anything(),
        '80mm',
        expect.objectContaining({
          includePreamble: true,
          skipWhiteRows: true,
          bandRows: 255,
        }),
      );
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
    }
  });
});
