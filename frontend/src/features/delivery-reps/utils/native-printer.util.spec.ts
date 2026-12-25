import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  buildReceiptPrintLines,
  buildTestReceiptLines,
  connectNativePrinter,
  getNativePrinterStatus,
  hasNativeVanPrinter,
  listNativeBondedPrinters,
  printEscPosNative,
  printPosModelNative,
  printVanSaleReceiptNative,
  resolveNativeArabicMethod,
  resolveNativePrinterAddress,
  resolveNativePrinterTransport,
  saveNativeArabicMethod,
  saveNativePrinterAddress,
  saveNativePrinterTransport,
  uint8ArrayToBase64,
  NATIVE_PRINTER_ADDRESS_KEY,
  NATIVE_PRINTER_METHOD_KEY,
  NATIVE_PRINTER_TRANSPORT_KEY,
} from './native-printer.util';
import type { VanSaleReceiptData } from './escpos-printer.util';
import { buildVanSalePosDocument, resolveVanReceiptPrintOptions } from './van-sales-receipt.utils';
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

  it('structured lines carry the same unified POS Cashier receipt content as HTML & ESC/POS bytes', () => {
    const lines = buildReceiptPrintLines(
      { ...sampleReceipt, total: 3686, customerTotalBalance: 0 },
      '80mm',
    );
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('شركة التوزيع المتحدة');
    expect(text).toContain('نوع المستند: فاتورة مبيعات | رقم الفاتورة: VAN-261201-0001');
    expect(text).toContain('شاي العروسة 250جم');
    expect(text).toContain('سكر أبيض 1كجم');
    expect(text).toContain('الإجمالي: 3,686.00 ج.م');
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
      expect(text).toContain('شركة التوزيع المتحدة');
      expect(text).toContain('هاتف: 01227170089');
      expect(text).toContain('نوع المستند: فاتورة مبيعات | رقم الفاتورة: VAN-261201-0001');
      expect(text).toContain('التاريخ: 01/12/2026 | المندوب: سيد محمد');
      expect(text).toContain('العميل: عماد فخرى | 01012345678');
      expect(text).not.toContain('(PS-1003)');
      expect(text).not.toContain('هاتف العميل:');
      expect(text).toContain('شارع طرح البحر أمام حديقة المنتزه، بورسعيد');
      expect(text).not.toContain('عنوان العميل:');
      expect(text).toContain('السيارة: س ط أ 1234');
      const meta = lines.filter((l) => l.size === 'small' && l.noWrap);
      expect(meta.length).toBeGreaterThanOrEqual(4);
      // Full-data 1..2 item receipt stays concise in every theme.
      expect(lines.length).toBeLessThanOrEqual(theme === 'boxed' ? 34 : 28);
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
    const itemLines = one.filter((l) => l.noWrap && l.text.includes('1 125.00 125.00'));
    expect(itemLines).toHaveLength(1);
    expect(itemLines[0].text.length).toBeLessThanOrEqual(48);
    expect(itemLines[0].text).toContain('…');
    expect(itemLines[0].text).toContain('1 125.00 125.00');
    expect(itemLines[0].text).not.toContain('علبة');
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
    expect(twenty.filter((l) => l.noWrap && l.text.includes('2 125.00 250.00'))).toHaveLength(20);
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
    const narrowItem = narrow.filter((l) => l.noWrap && l.text.includes('1 125.00 125.00'));
    expect(narrowItem).toHaveLength(1);
    expect(narrowItem[0].text.length).toBeLessThanOrEqual(32);
    expect(narrowItem[0].text).toContain('1 125.00 125.00');
  });

  it('item qty is a bare number, no unit word (INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH)', () => {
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
    expect(text).toContain('1 200.00 200.00');
    expect(text).toContain('3 10.00 30.00');
    expect(text).not.toContain('علبة');
    expect(text).not.toContain('3 وحدة');
  });

  it('test receipt lines are a complete printable receipt', () => {
    const lines = buildTestReceiptLines('80mm');
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('TEST-0001');
    expect(text).toContain('الإجمالي: 450.00 ج.م');
  });

  it('uint8ArrayToBase64 encodes >32KB raster payloads without mid-stream = padding (Android Base64.decode safety)', () => {
    const size = 70_000; // > 2 * 0x8000 (the old broken chunk size)
    const raw = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) raw[i] = (i * 31) & 0xff;
    const encoded = uint8ArrayToBase64(raw);
    // Padding '=' may only appear at the very end, NEVER mid-stream.
    const firstPad = encoded.indexOf('=');
    if (firstPad !== -1) {
      expect(encoded.slice(firstPad)).toMatch(/^={1,2}$/);
    }
    const decoded = atob(encoded);
    expect(decoded.length).toBe(size);
    for (let i = 0; i < size; i += 1009) {
      expect(decoded.charCodeAt(i)).toBe(raw[i]);
    }
  });

  it('printPosModelNative dispatches unified POS raster via printEscPos in raster mode and POS lines in codepage mode', async () => {
    const printEscPos = vi.fn(() => JSON.stringify({ ok: true, bytes: 1200, transport: 'classic' }));
    const printReceiptLines = vi.fn(() => JSON.stringify({ ok: true, bytes: 500, method: 'codepage', transport: 'classic' }));
    (window as unknown as { VanPrinter: unknown }).VanPrinter = {
      getStatus: vi.fn(() => JSON.stringify({ ok: true, connected: true, transport: 'classic', name: 'XP-P323B' })),
      listBondedPrinters: vi.fn(() => JSON.stringify({ ok: true, printers: [] })),
      startBleScan: vi.fn(() => JSON.stringify({ ok: true })),
      getBleScanResults: vi.fn(() => JSON.stringify({ ok: true, printers: [] })),
      connect: vi.fn(() => JSON.stringify({ ok: true })),
      disconnect: vi.fn(() => JSON.stringify({ ok: true })),
      printEscPos,
      printReceiptLines,
    };

    const { document } = buildVanSalePosDocument(
      {
        docNo: 'VAN-261224-0099',
        total: 450,
        subtotal: 450,
        discount: 0,
        paymentMethod: 'cash',
        customerName: 'عماد فخرى',
        repName: 'سيد محمد',
        warehouseName: 'رصيد الفرع الرئيسي',
        items: [{ productId: 1, name: 'شاي', qty: 1, unitName: 'علبة', unitPrice: 450, lineTotal: 450 }],
      },
      {
        settings: {
          storeName: 'عماد فخري للتوزيع',
          posReceiptTheme: 'boxed',
          vanPrintShowWarehouse: false,
        },
      },
    );

    // 1. Raster mode (default): renders Canvas -> GS v 0 -> printEscPos (not legacy printReceiptLines)
    const mockCtx = {
      font: '',
      fillStyle: '',
      strokeStyle: '',
      direction: '',
      textAlign: '',
      textBaseline: '',
      lineWidth: 1,
      measureText: vi.fn(() => ({ width: 40 })),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      fillText: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      setLineDash: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4).fill(255);
        data[0] = data[1] = data[2] = 0; // top-left pixel black so raster band emits
        return { data };
      }),
    };
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    try {
      const rasterRes = await printPosModelNative(document.model, '80mm');
      expect(rasterRes.ok).toBe(true);
      expect(rasterRes.method).toBe('raster');
      expect(printEscPos).toHaveBeenCalledTimes(1);
      expect(printReceiptLines).not.toHaveBeenCalled();
      const sentB64 = (printEscPos.mock.calls as unknown as string[][])[0][0];
      expect(sentB64.length).toBeGreaterThan(100);
      expect(sentB64.indexOf('=') === -1 || /^={1,2}$/.test(sentB64.slice(sentB64.indexOf('=')))).toBe(true);
      // Verify Classic SPP starts straight with ESC @ (no 3.5KB preamble), uses crisp m=0,
      // and streams continuous 255-row bands (no 48-row micro-banding or mid-receipt ESC J breaks).
      const decoded = Uint8Array.from(atob(sentB64), (c) => c.charCodeAt(0));
      expect(Array.from(decoded.slice(0, 2))).toEqual([0x1b, 0x40]);
      expect(Array.from(decoded.slice(2, 6))).toEqual([0x1d, 0x76, 0x30, 0x00]);
      expect(decoded[9]).toBe(0x00); // yH === 0
    } finally {
      spy.mockRestore();
    }

    // 2. Codepage mode: sends POS-model lines with +---+ boxed frame & warehouse hidden
    saveNativeArabicMethod('codepage');
    const codepageRes = await printPosModelNative(document.model, '80mm');
    expect(codepageRes.ok).toBe(true);
    expect(printReceiptLines).toHaveBeenCalledTimes(1);
    const sentLines = JSON.parse((printReceiptLines.mock.calls as unknown as string[][])[0][0]) as Array<{ text: string }>;
    const joined = sentLines.map((l) => l.text).join('\n');
    expect(joined).toContain('+----------------------------------------------+');
    expect(joined).not.toMatch(/^={8,}$/m);
    expect(joined).not.toContain('رصيد الفرع الرئيسي');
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

  // INV-VAN-RECEIPT-THEME: native/iOS lines follow the unified POS theme.
  it('ultra-compact lines drop separators and large sizes, boxed frames with +---+ rules (no ====)', () => {
    const ultra = buildReceiptPrintLines(sampleReceipt, '80mm', {
      print: resolveVanReceiptPrintOptions({ posReceiptTheme: 'ultra-compact' }),
    });
    expect(ultra.some((l) => /^-{10,}$/.test(l.text) || /^={10,}$/.test(l.text) || /^\+-+\+$/.test(l.text))).toBe(false);
    expect(ultra.some((l) => l.size === 'large')).toBe(false);
    const boxed = buildReceiptPrintLines(sampleReceipt, '80mm', {
      print: resolveVanReceiptPrintOptions({ posReceiptTheme: 'boxed' }),
    });
    expect(boxed[0].text).toBe('+----------------------------------------------+');
    expect(boxed.some((l) => /^={10,}$/.test(l.text))).toBe(false);
    const classic = buildReceiptPrintLines(sampleReceipt, '80mm', {
      print: resolveVanReceiptPrintOptions({}),
    });
    expect(classic.some((l) => /^-{10,}$/.test(l.text))).toBe(true);
    expect(classic.some((l) => l.size === 'large')).toBe(true);
  });
});
