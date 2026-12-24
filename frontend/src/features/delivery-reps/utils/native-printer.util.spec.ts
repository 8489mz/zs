import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  buildReceiptPrintLines,
  buildTestReceiptLines,
  connectNativePrinter,
  getNativePrinterStatus,
  hasNativeVanPrinter,
  listNativeBondedPrinters,
  printEscPosNative,
  printVanSaleReceiptNative,
  resolveNativeArabicMethod,
  resolveNativePrinterAddress,
  resolveNativePrinterTransport,
  saveNativeArabicMethod,
  saveNativePrinterAddress,
  saveNativePrinterTransport,
  NATIVE_PRINTER_ADDRESS_KEY,
  NATIVE_PRINTER_METHOD_KEY,
  NATIVE_PRINTER_TRANSPORT_KEY,
} from './native-printer.util';
import type { VanSaleReceiptData } from './escpos-printer.util';
import { resolveVanReceiptPrintOptions } from './van-sales-receipt.utils';
import { isVanRepShell, clearVanRepShellFlag } from '@/lib/van-rep-shell';

const sampleReceipt: VanSaleReceiptData = {
  companyName: 'شركة التوزيع المتحدة',
  invoiceNo: 'VAN-261201-0001',
  repName: 'سيد محمد',
  customerName: 'عماد فخرى',
  customerPhone: '01012345678',
  dateStr: '01/12/2026',
  items: [
    { name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, lineTotal: 50 },
    { name: 'سكر أبيض 1كجم', qty: 2, unitPrice: 200, lineTotal: 400 },
  ],
  subtotal: 450,
  discount: 0,
  total: 450,
  paymentMethod: 'credit',
};

describe('native van printer bridge (INV-VANREP-PRINTER-BRIDGE-1)', () => {
  beforeEach(() => {
    localStorage.removeItem(NATIVE_PRINTER_TRANSPORT_KEY);
    localStorage.removeItem(NATIVE_PRINTER_METHOD_KEY);
    localStorage.removeItem(NATIVE_PRINTER_ADDRESS_KEY);
    delete (window as unknown as { VanPrinter?: unknown }).VanPrinter;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports no native bridge in a plain browser', () => {
    expect(hasNativeVanPrinter()).toBe(false);
    expect(printVanSaleReceiptNative(sampleReceipt)).toEqual(
      expect.objectContaining({ ok: false, error: 'native-bridge-absent' }),
    );
    expect(listNativeBondedPrinters()).toEqual([]);
  });

  it('defaults to auto transport, raster Arabic, 80mm width', () => {
    expect(resolveNativePrinterTransport()).toBe('auto');
    expect(resolveNativeArabicMethod()).toBe('raster');
    expect(resolveNativePrinterAddress()).toBeNull();
  });

  it('remembers transport, method and printer address', () => {
    saveNativePrinterTransport('classic');
    saveNativeArabicMethod('codepage');
    saveNativePrinterAddress('AA:BB:CC:DD:EE:FF');
    expect(resolveNativePrinterTransport()).toBe('classic');
    expect(resolveNativeArabicMethod()).toBe('codepage');
    expect(resolveNativePrinterAddress()).toBe('AA:BB:CC:DD:EE:FF');
  });

  it('structured lines carry the same receipt content as the ESC/POS bytes', () => {
    const lines = buildReceiptPrintLines(
      { ...sampleReceipt, total: 3686, customerTotalBalance: 0 },
      '80mm',
    );
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('شركة التوزيع المتحدة');
    expect(text).toContain('فاتورة مبيعات #VAN-261201-0001');
    expect(text).not.toContain('نوع المستند:');
    expect(text).not.toContain('رقم الفاتورة:');
    expect(text).toContain('تفصيل المدفوعات');
    expect(text).toContain('شاي العروسة 250جم');
    expect(text).toContain('سكر أبيض 1كجم');
    expect(text).toContain('صافي الفاتورة: 3686.00 ج.م');
    expect(text).toContain('كشف حساب العميل');
    expect(text).toContain('رصيد سابق: 0.00');
    expect(text).toContain('الرصيد الحالي: 3686.00');
    // No tenant footer set: no hardcoded thanks line; branding stays, small.
    expect(text).not.toContain('شكراً لتعاملكم معنا');
    const branding = lines.find((l) => l.text === 'منظومة زد لإدارة التوزيع والجملة');
    expect(branding?.size).toBe('small');
    // INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH: 80mm rules are 36 chars so
    // the native raster renderer never wraps them onto a second line.
    expect(lines.some((l) => l.text === '-'.repeat(36))).toBe(true);
    expect(lines.some((l) => /^[=-]{37,}$/.test(l.text))).toBe(false);
  });

  it('compresses meta in every theme incl. boxed: paired small lines, toggles respected', () => {
    const data = {
      ...sampleReceipt,
      companyPhone: '01227170089',
      companyAddress: 'بير مجدي، بورسعيد',
      taxNumber: '123-456-789',
      warehouseName: 'رصيد الفرع الرئيسي',
      customerCode: 'PS-1003',
      customerAddress: 'شارع طرح البحر أمام حديقة المنتزه، بورسعيد',
      vehiclePlate: 'س ط أ 1234',
      customerTotalBalance: 0,
    };
    for (const theme of ['classic', 'boxed', 'ultra-compact'] as const) {
      const lines = buildReceiptPrintLines(data, '80mm', {
        print: resolveVanReceiptPrintOptions({ posReceiptTheme: theme }),
      });
      const text = lines.map((l) => l.text).join('\n');
      expect(text).toContain('شركة التوزيع المتحدة | هاتف: 01227170089');
      expect(text).toContain('فاتورة مبيعات #VAN-261201-0001 | 01/12/2026');
      expect(text).toContain('العميل: عماد فخرى (PS-1003) | المندوب: سيد محمد');
      expect(text).toContain('هاتف: 01012345678 | السيارة: س ط أ 1234');
      expect(text).toContain('العنوان: شارع طرح البحر أمام حديقة المنتزه، بورسعيد');
      expect(text).not.toContain('نوع المستند:');
      expect(text).not.toContain('رقم الفاتورة:');
      expect(text).not.toContain('الكود:');
      const meta = lines.filter((l) => l.size === 'small' && l.noWrap);
      expect(meta.length).toBeGreaterThanOrEqual(4);
      // Full-data 1..2 item receipt stays short in every theme
      // (boxed adds only its frame rules over classic).
      expect(lines.length).toBeLessThanOrEqual(theme === 'boxed' ? 28 : 25);
    }
    const off = buildReceiptPrintLines(data, '80mm', {
      print: resolveVanReceiptPrintOptions({
        posReceiptTheme: 'boxed',
        vanPrintShowWarehouse: false,
        vanPrintShowCustomerAddress: false,
        printShowCustomer: false,
      }),
    }).map((l) => l.text).join('\n');
    expect(off).not.toContain('رصيد الفرع الرئيسي');
    expect(off).not.toContain('شارع طرح البحر');
    expect(off).not.toContain('العميل: عماد فخرى');
  });

  it('one line per item: 20 items add 20 lines, long name ellipsizes with qty/price/total kept (INV-VAN-RECEIPT-ONE-LINE-ITEM)', () => {
    const longName = 'باونتي - تويكس- فلوتس رول 2 صابع 12 قطعه';
    const one = buildReceiptPrintLines(
      {
        ...sampleReceipt,
        items: [{ name: longName, qty: 1, unitName: 'علبة', unitPrice: 125, lineTotal: 125 }],
        total: 125,
        customerTotalBalance: 0,
      },
      '80mm',
    );
    const itemLines = one.filter((l) => l.noWrap && l.text.includes('1علبة'));
    expect(itemLines).toHaveLength(1);
    expect(itemLines[0].text.length).toBeLessThanOrEqual(48);
    expect(itemLines[0].text).toContain('…');
    expect(itemLines[0].text).toContain('1علبة 125 125');
    const twenty = buildReceiptPrintLines(
      {
        ...sampleReceipt,
        items: Array.from({ length: 20 }, (_, i) => ({
          name: `${longName} ${i + 1}`,
          qty: 2,
          unitName: 'علبة',
          unitPrice: 125,
          lineTotal: 250,
        })),
        total: 5000,
        customerTotalBalance: 0,
      },
      '80mm',
    );
    expect(twenty.filter((l) => l.noWrap && l.text.includes('2علبة'))).toHaveLength(20);
    // Exactly 19 more printed lines than the 1-item invoice.
    expect(twenty.length - one.length).toBe(19);
    const narrow = buildReceiptPrintLines(
      {
        ...sampleReceipt,
        items: [{ name: longName, qty: 1, unitName: 'علبة', unitPrice: 125, lineTotal: 125 }],
        total: 125,
      },
      '58mm',
    );
    const narrowItem = narrow.filter((l) => l.noWrap && l.text.includes('1علبة'));
    expect(narrowItem).toHaveLength(1);
    expect(narrowItem[0].text.length).toBeLessThanOrEqual(32);
    expect(narrowItem[0].text).toContain('1علبة 125 125');
  });

  it('item qty always carries its unit, generic وحدة when unknown (INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH)', () => {
    const lines = buildReceiptPrintLines(
      {
        ...sampleReceipt,
        items: [
          { name: 'باتر بايتس هيمتو', qty: 1, unitName: 'علبة', unitPrice: 200, lineTotal: 200 },
          { name: 'صنف بلا وحدة', qty: 3, unitPrice: 10, lineTotal: 30 },
        ],
        total: 230,
      },
      '80mm',
    );
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('1علبة 200 200');
    expect(text).toContain('3وحدة 10 30');
    expect(text).not.toMatch(/إجمالي الكمية: 4\s*$/m);
  });

  it('test receipt lines are a complete printable receipt', () => {
    const lines = buildTestReceiptLines('80mm');
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('TEST-0001');
    expect(text).toContain('صافي الفاتورة: 450.00 ج.م');
  });

  it('calls the bridge for status, connect and raw print', () => {
    const bridge = {
      getStatus: vi.fn(() =>
        JSON.stringify({
          ok: true,
          connected: true,
          transport: 'classic',
          address: 'AA:BB:CC:DD:EE:FF',
          name: 'MTP-80',
        }),
      ),
      listBondedPrinters: vi.fn(() =>
        JSON.stringify({
          ok: true,
          printers: [
            {
              name: 'MTP-80',
              address: 'AA:BB:CC:DD:EE:FF',
              transport: 'classic',
            },
          ],
        }),
      ),
      startBleScan: vi.fn(() => JSON.stringify({ ok: true, scanning: true })),
      getBleScanResults: vi.fn(() =>
        JSON.stringify({ ok: true, printers: [] }),
      ),
      connect: vi.fn(() =>
        JSON.stringify({
          ok: true,
          transport: 'classic',
          address: 'AA:BB:CC:DD:EE:FF',
        }),
      ),
      disconnect: vi.fn(() => JSON.stringify({ ok: true })),
      printEscPos: vi.fn(() => JSON.stringify({ ok: true, bytes: 12 })),
      printReceiptLines: vi.fn(() =>
        JSON.stringify({ ok: true, bytes: 900, method: 'raster' }),
      ),
    };
    (window as unknown as { VanPrinter: unknown }).VanPrinter = bridge;

    expect(hasNativeVanPrinter()).toBe(true);
    expect(getNativePrinterStatus()).toEqual(
      expect.objectContaining({
        ok: true,
        connected: true,
        transport: 'classic',
        name: 'MTP-80',
      }),
    );
    expect(listNativeBondedPrinters()).toEqual([
      { name: 'MTP-80', address: 'AA:BB:CC:DD:EE:FF', transport: 'classic' },
    ]);
    const connected = connectNativePrinter('AA:BB:CC:DD:EE:FF', 'classic');
    expect(connected.ok).toBe(true);
    expect(bridge.connect).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 'classic');
    expect(resolveNativePrinterAddress()).toBe('AA:BB:CC:DD:EE:FF');

    const raw = printEscPosNative(new Uint8Array([0x1b, 0x40]));
    expect(raw.ok).toBe(true);
    expect(bridge.printEscPos).toHaveBeenCalledOnce();

    const printed = printVanSaleReceiptNative(sampleReceipt, '80mm');
    expect(printed.ok).toBe(true);
    expect(printed.method).toBe('raster');
    const printCalls = bridge.printReceiptLines.mock
      .calls as unknown as string[][];
    const sentLines = JSON.parse(printCalls[0][0]) as { text: string }[];
    expect(sentLines.map((l) => l.text).join('\n')).toContain(
      'VAN-261201-0001',
    );
    expect(printCalls[0][1]).toBe('80mm');
    expect(printCalls[0][2]).toBe('raster');
  });

  it('returns printer-not-connected when no printer was ever remembered', () => {
    const bridge = {
      getStatus: vi.fn(() => JSON.stringify({ ok: true, connected: false })),
      listBondedPrinters: vi.fn(() =>
        JSON.stringify({ ok: true, printers: [] }),
      ),
      startBleScan: vi.fn(() => JSON.stringify({ ok: true })),
      getBleScanResults: vi.fn(() =>
        JSON.stringify({ ok: true, printers: [] }),
      ),
      connect: vi.fn(() => JSON.stringify({ ok: true })),
      disconnect: vi.fn(() => JSON.stringify({ ok: true })),
      printEscPos: vi.fn(() => JSON.stringify({ ok: true })),
      printReceiptLines: vi.fn(() => JSON.stringify({ ok: true })),
    };
    (window as unknown as { VanPrinter: unknown }).VanPrinter = bridge;
    expect(printVanSaleReceiptNative(sampleReceipt)).toEqual(
      expect.objectContaining({ ok: false, error: 'printer-not-connected' }),
    );
    expect(bridge.printReceiptLines).not.toHaveBeenCalled();
  });
});

describe('van-rep shell flag (INV-VANREP-SHELL-1)', () => {
  beforeEach(() => {
    clearVanRepShellFlag();
    delete (window as unknown as { VanPrinter?: unknown }).VanPrinter;
    window.history.replaceState({}, '', '/van-sales');
  });

  it('is off in the plain SaaS build', () => {
    expect(isVanRepShell()).toBe(false);
  });

  it('turns on from the APK query marker and persists', () => {
    window.history.replaceState({}, '', '/van-sales?van-rep-shell=1');
    expect(isVanRepShell()).toBe(true);
    window.history.replaceState({}, '', '/dashboard');
    expect(isVanRepShell()).toBe(true);
    clearVanRepShellFlag();
    expect(isVanRepShell()).toBe(false);
  });

  it('stays locked via the native VanPrinter.isVanRepOnly bridge even when localStorage is cleared', () => {
    (window as unknown as { VanPrinter: { isVanRepOnly: () => boolean } }).VanPrinter = {
      isVanRepOnly: () => true,
    };
    clearVanRepShellFlag();
    window.history.replaceState({}, '', '/dashboard');
    expect(isVanRepShell()).toBe(true);
  });

  // INV-VAN-RECEIPT-THEME: native/iOS lines follow the theme.
  it('ultra-compact lines drop separators and large sizes, boxed frames with rules', () => {
    const ultra = buildReceiptPrintLines(sampleReceipt, '80mm', {
      print: resolveVanReceiptPrintOptions({ posReceiptTheme: 'ultra-compact' }),
    });
    expect(ultra.some((l) => /^-{10,}$/.test(l.text) || /^={10,}$/.test(l.text))).toBe(false);
    expect(ultra.some((l) => l.size === 'large')).toBe(false);
    const boxed = buildReceiptPrintLines(sampleReceipt, '80mm', {
      print: resolveVanReceiptPrintOptions({ posReceiptTheme: 'boxed' }),
    });
    expect(boxed[0].text).toMatch(/^={10,}$/);
    const classic = buildReceiptPrintLines(sampleReceipt, '80mm', {
      print: resolveVanReceiptPrintOptions({}),
    });
    expect(classic.some((l) => /^-{10,}$/.test(l.text))).toBe(true);
    expect(classic.some((l) => l.size === 'large')).toBe(true);
  });
});
