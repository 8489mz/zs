import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  EscPosPrinterUtil,
  resolveBluetoothPrinterWidth,
  saveBluetoothPrinterWidth,
  BLUETOOTH_PRINTER_WIDTH_KEY,
  BLUETOOTH_RASTER_MODE_KEY,
  resolveBluetoothRasterMode,
  saveBluetoothRasterMode,
  WEB_BLUETOOTH_PRINTER_KEY,
  resolveSavedWebBluetoothPrinter,
  pixelsToRasterBytes,
  WEB_BLUETOOTH_SERVICE_UUIDS,
  WEB_BLUETOOTH_CHUNK_BYTES,
  WEB_BLUETOOTH_CHUNK_PACING_MS,
  WEB_BLUETOOTH_WITH_RESPONSE_TIMEOUT_MS,
  WEB_BLUETOOTH_RECONNECT_DELAY_MS,
  WEB_BLUETOOTH_PRINT_INTERRUPTED_MESSAGE,
  WEB_BLUETOOTH_REPRINT_PREFIX_BYTES,
  WEB_BLUETOOTH_WRITE_CHARACTERISTIC_UUIDS,
  clearWebBluetoothSessionDevice,
  shouldIncludeWebBluetoothPreamble,
  RASTER_CONTINUOUS_BAND_ROWS,
  webBluetoothPrintProgressMessage,
  type VanSaleReceiptData,
} from './escpos-printer.util';

describe('EscPosPrinterUtil (Bluetooth van receipt)', () => {
  const decode = (bytes: Uint8Array) => new TextDecoder('utf-8').decode(bytes);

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

  beforeEach(() => {
    localStorage.removeItem(BLUETOOTH_PRINTER_WIDTH_KEY);
  });

  it('prints the customer balance block (INV-INVOICE-PARITY-BALANCE-BLOCK-1)', () => {
    // Quick Sell receipt photo: previous 0 / current invoice 3,686 / paid 0 / current 3,686.
    const text = decode(
      EscPosPrinterUtil.generateReceiptBytes({ ...sampleReceipt, total: 3686, customerTotalBalance: 0 }, '80mm'),
    );
    expect(text).toContain('كشف حساب العميل');
    expect(text).toContain('رصيد سابق: 0.00');
    expect(text).toContain('فاتورة حالية: 3686.00');
    expect(text).toContain('المدفوع: 0.00');
    expect(text).toContain('الرصيد الحالي: 3686.00');
  });

  it('offline/unsynced sale prints the management-review line in the ESC/POS balance statement; online prints none', () => {
    const offline = decode(
      EscPosPrinterUtil.generateReceiptBytes(
        { ...sampleReceipt, customerTotalBalance: 1200, isOffline: true },
        '80mm',
      ),
    );
    expect(offline).toContain('كشف حساب العميل');
    expect(offline).toContain('الرصيد خاضع لمراجعة الإدارة');
    const online = decode(
      EscPosPrinterUtil.generateReceiptBytes(
        { ...sampleReceipt, customerTotalBalance: 1200, isOffline: false },
        '80mm',
      ),
    );
    expect(online).toContain('كشف حساب العميل');
    expect(online).not.toContain('الرصيد خاضع لمراجعة الإدارة');
  });

  it('derives the current balance from the pre-sale balance (INV-INVOICE-PARITY-BALANCE-BLOCK-1)', () => {
    const text = decode(
      EscPosPrinterUtil.generateReceiptBytes({ ...sampleReceipt, total: 450, customerTotalBalance: 1200 }, '80mm'),
    );
    expect(text).toContain('رصيد سابق: 1200.00');
    expect(text).toContain('الرصيد الحالي: 1650.00');
    const partial = decode(
      EscPosPrinterUtil.generateReceiptBytes(
        { ...sampleReceipt, total: 450, customerTotalBalance: 1200, paidAmount: 200 },
        '80mm',
      ),
    );
    expect(partial).toContain('المدفوع: 200.00');
    expect(partial).toContain('الرصيد الحالي: 1450.00');
  });

  it('hides the balance block when no customer balance is known (INV-INVOICE-PARITY-BALANCE-BLOCK-1)', () => {
    const text = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '80mm'));
    expect(text).not.toContain('كشف حساب العميل');
    expect(text).not.toContain('رصيد سابق');
  });

  it('prints item count and total quantity from unified POS model (INV-INVOICE-PARITY-ITEM-COUNT-1)', () => {
    const text = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '80mm'));
    // Sample receipt: 2 items, quantities 1 + 2 = 3 via POS Cashier totals model.
    expect(text).toContain('الأصناف والقطع: 2 صنف  -  3');
    expect(text).not.toContain('3 وحدة');
  });

  it('frames the net total and sizes separators to the paper width (INV-INVOICE-PARITY-NET-TOTAL-1)', () => {
    const wide = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '80mm'));
    expect(wide).toContain('الإجمالي: 450.00 ج.م');
    expect(wide).toContain('-'.repeat(48));
    const narrow = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '58mm'));
    expect(narrow).toContain('الإجمالي: 450.00 ج.م');
    expect(narrow).toContain('-'.repeat(32));
    expect(narrow).not.toContain('-'.repeat(48));
  });

  it('hides consumer price and shop margin by default, shows them when the setting is on (INV-INVOICE-PARITY-CONSUMER-PRICE-1)', () => {
    const priced: VanSaleReceiptData = {
      ...sampleReceipt,
      total: 50,
      items: [{ name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, consumerPrice: 60, lineTotal: 50 }],
    };
    const hidden = decode(EscPosPrinterUtil.generateReceiptBytes(priced, '80mm'));
    expect(hidden).not.toContain('مستهلك');
    expect(hidden).not.toContain('هامش');
    const shown = decode(
      EscPosPrinterUtil.generateReceiptBytes(priced, '80mm', { showConsumerPrice: true }),
    );
    expect(shown).toContain('(مستهلك 60 هامش 10)');
  });

  it('shows no shop margin when the consumer price is not above the selling price (INV-INVOICE-PARITY-CONSUMER-PRICE-1)', () => {
    const flat: VanSaleReceiptData = {
      ...sampleReceipt,
      total: 50,
      items: [{ name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, consumerPrice: 50, lineTotal: 50 }],
    };
    const text = decode(
      EscPosPrinterUtil.generateReceiptBytes(flat, '80mm', { showConsumerPrice: true }),
    );
    expect(text).toContain('(مستهلك 50)');
    expect(text).not.toContain('هامش');
  });

  it('defaults the remembered Bluetooth width to 80mm and round-trips a saved choice (INV-INVOICE-PARITY-BLUETOOTH-WIDTH-1)', () => {
    // INV-INVOICE-PARITY-BLUETOOTH-WIDTH-1: the reps' actual printer is 80mm
    // (measured 2026-12-02 from the user's photo), so the default is 80mm;
    // the choice is remembered per device because the printer does not
    // change from sale to sale.
    expect(resolveBluetoothPrinterWidth()).toBe('80mm');
    saveBluetoothPrinterWidth('58mm');
    expect(resolveBluetoothPrinterWidth()).toBe('58mm');
    saveBluetoothPrinterWidth('80mm');
    expect(resolveBluetoothPrinterWidth()).toBe('80mm');
    localStorage.setItem(BLUETOOTH_PRINTER_WIDTH_KEY, 'nonsense');
    expect(resolveBluetoothPrinterWidth()).toBe('80mm');
  });

  it('Wave 3 #20: emits ESC/POS GS k CODE128 barcode command for the invoice number', () => {
    const bytes = EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '80mm');
    // Look for GS k 73 <len> 0x7b 0x42 followed by 'VAN-261201-0001'
    const seq = [0x1d, 0x6b, 73, 17, 0x7b, 0x42];
    const idx = bytes.findIndex((_, i) => seq.every((b, offset) => bytes[i + offset] === b));
    expect(idx).toBeGreaterThan(-1);
    const decoded = decode(bytes);
    expect(decoded).toContain('VAN-261201-0001');
  });

  describe('Web Bluetooth printer memory (INV-VAN-WEB-BLUETOOTH-PRINTER-MEMORY)', () => {
    const fakeDevice = (id: string, name: string) => {
      const writeValue = vi.fn(async () => undefined);
      return {
        id, name, writeValue,
        gatt: { connect: async () => ({ getPrimaryService: async () => ({
          getCharacteristics: async () => [{ properties: { write: true }, writeValue }],
        }) }) },
      };
    };
    const setBluetooth = (bt: any) =>
      Object.defineProperty(navigator, 'bluetooth', { value: bt, configurable: true });

    beforeEach(() => { localStorage.removeItem(WEB_BLUETOOTH_PRINTER_KEY); clearWebBluetoothSessionDevice(); });
    afterEach(() => setBluetooth(undefined));

    it('reuses the granted saved printer with no picker popup', async () => {
      const printer = fakeDevice('dev-1', 'XP-P323B');
      const requestDevice = vi.fn();
      localStorage.setItem(WEB_BLUETOOTH_PRINTER_KEY, JSON.stringify({ id: 'dev-1', name: 'XP-P323B' }));
      setBluetooth({ getDevices: async () => [printer], requestDevice });
      const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1, 2, 3]));
      expect(res.ok).toBe(true);
      expect(requestDevice).not.toHaveBeenCalled();
      expect(printer.writeValue).toHaveBeenCalled();
    });

    it('falls back to the picker when nothing is granted and saves the choice', async () => {
      const printer = fakeDevice('dev-2', 'XP-P323B');
      const requestDevice = vi.fn(async () => printer);
      setBluetooth({ getDevices: async () => [], requestDevice });
      const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]));
      expect(res.ok).toBe(true);
      expect(requestDevice).toHaveBeenCalledTimes(1);
      expect(resolveSavedWebBluetoothPrinter()).toEqual({ id: 'dev-2', name: 'XP-P323B' });
    });

    it('forcePicker (تغيير الطابعة) skips the remembered device', async () => {
      const oldPrinter = fakeDevice('dev-1', 'Old');
      const newPrinter = fakeDevice('dev-3', 'New');
      const requestDevice = vi.fn(async () => newPrinter);
      setBluetooth({ getDevices: async () => [oldPrinter], requestDevice });
      await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]), { forcePicker: true });
      expect(requestDevice).toHaveBeenCalledTimes(1);
      expect(resolveSavedWebBluetoothPrinter()?.id).toBe('dev-3');
    });
  });

  describe('Web Bluetooth raster print (INV-VAN-WEB-BLUETOOTH-RASTER-PRINT)', () => {
    const setBluetooth = (bt: any) =>
      Object.defineProperty(navigator, 'bluetooth', { value: bt, configurable: true });
    beforeEach(() => clearWebBluetoothSessionDevice());
    afterEach(() => setBluetooth(undefined));

    it('emits GS v 0 raster at 576 dots (80mm) and 384 dots (58mm)', () => {
      for (const [widthPx, widthBytes] of [[576, 72], [384, 48]] as const) {
        const rgba = new Uint8ClampedArray(widthPx * 4).fill(255);
        rgba[3] = 255; rgba[0] = rgba[1] = rgba[2] = 0; // first pixel black
        const bytes = pixelsToRasterBytes(widthPx, 1, rgba);
        // Sacrificial zero preamble: one full 48-row band of zeros
        // closes any pending GS v 0 band from an interrupted job.
        const preamble = widthBytes * 48;
        expect(bytes.slice(0, preamble).every((b) => b === 0)).toBe(true);
        expect(Array.from(bytes.slice(preamble, preamble + 2))).toEqual([0x1b, 0x40]);
        expect(Array.from(bytes.slice(preamble + 2, preamble + 10))).toEqual(
          [0x1d, 0x76, 0x30, 0x00, widthBytes, 0x00, 0x01, 0x00],
        );
        expect(bytes[preamble + 10]).toBe(0x80);
        expect(bytes.length).toBe(preamble + 2 + 8 + widthBytes + 7);
      }
    });

    it('hybrid send: 180-byte WithoutResponse chunks, final chunk ACKed as completion barrier', async () => {
      const sizes: number[] = [];
      const ackSizes: number[] = [];
      const writeValueWithResponse = vi.fn(async (c: Uint8Array) => { ackSizes.push(c.length); });
      const writeValueWithoutResponse = vi.fn(async (c: Uint8Array) => { sizes.push(c.length); });
      const printer = {
        id: 'dev-r', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{
            uuid: '00002af1-0000-1000-8000-00805f9b34fb',
            properties: { write: true, writeWithoutResponse: true },
            writeValueWithResponse, writeValueWithoutResponse,
          }],
        }] }) },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(250));
      expect(res.ok).toBe(true);
      expect(sizes).toEqual([180]);
      expect(ackSizes).toEqual([70]); // final feed/cut barrier ACK
      expect(Math.max(...sizes)).toBeLessThanOrEqual(WEB_BLUETOOTH_CHUNK_BYTES);
    });

    it('iOS/Bluefy proven send: 180-byte WithResponse chunks only, never WithoutResponse', async () => {
      const ackSizes: number[] = [];
      const writeValueWithResponse = vi.fn(async (c: Uint8Array) => { ackSizes.push(c.length); });
      const writeValueWithoutResponse = vi.fn(async () => undefined);
      const printer = { id: 'dev-ios', name: 'XP-P323B', gatt: { connect: async () => ({ getPrimaryServices: async () => [{ getCharacteristics: async () => [{ uuid: '00002af1-0000-1000-8000-00805f9b34fb', properties: { write: true, writeWithoutResponse: true }, writeValueWithResponse, writeValueWithoutResponse }] }] }) } };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      vi.stubGlobal('navigator', { ...navigator, bluetooth: (navigator as any).bluetooth, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Bluefy' });
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      try {
        const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500));
        expect(res.ok).toBe(true);
        expect(ackSizes).toEqual([180, 180, 140]);
        expect(writeValueWithoutResponse).not.toHaveBeenCalled();
        // Neon verdict: 0ms artificial delays on iOS — no 40ms band
        // delay, no 15ms pacing (only the 11s write timeout timers).
        const delays = timeoutSpy.mock.calls.map((c) => c[1]);
        expect(delays).not.toContain(40);
        expect(delays).not.toContain(15);
      } finally { timeoutSpy.mockRestore(); vi.unstubAllGlobals(); }
    });

    it('white rows stay zero raster rows — no ESC J compression (Neon verdict)', () => {
      const widthPx = 576;
      const heightPx = 30;
      const rgba = new Uint8ClampedArray(widthPx * heightPx * 4).fill(255);
      const blackAt = (y: number) => { const i = y * widthPx * 4; rgba[i] = rgba[i+1] = rgba[i+2] = 0; rgba[i+3] = 255; };
      blackAt(0); blackAt(29); // 28 white rows between
      const bytes = pixelsToRasterBytes(widthPx, heightPx, rgba);
      // No ESC J anywhere: one 30-row GS v 0 band, white rows are zeros.
      expect(bytes.some((b, i) => b === 0x1b && bytes[i+1] === 0x4a)).toBe(false);
      const preamble = 72 * 48;
      expect(Array.from(bytes.slice(preamble + 2, preamble + 10))).toEqual([0x1d, 0x76, 0x30, 0x00, 72, 0x00, 30, 0x00]);
      expect(bytes.length).toBe(preamble + 2 + 8 + 30 * 72 + 7);
      expect(bytes.slice(preamble + 10 + 72, preamble + 10 + 29 * 72).every((b) => b === 0)).toBe(true);
    });

    it('band valve: last chunk of each raster band ACKed, progress reaches 100', async () => {
      const ackSizes: number[] = [];
      const writeValueWithoutResponse = vi.fn(async () => undefined);
      const writeValueWithResponse = vi.fn(async (c: Uint8Array) => { ackSizes.push(c.length); });
      const printer = {
        id: 'dev-v', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{
            uuid: '00002af1-0000-1000-8000-00805f9b34fb',
            properties: { write: true, writeWithoutResponse: true },
            writeValueWithResponse, writeValueWithoutResponse,
          }],
        }] }) },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      // Two 1-row bands (72 width bytes) + final feed/cut.
      const band = [0x1d,0x76,0x30,0x00,72,0x00,0x01,0x00, ...new Array(72).fill(0)];
      const bytes = new Uint8Array([0x1b,0x40, ...band, ...band, 0x1b,0x64,0x04,0x1d,0x56,0x42,0x00]);
      const progress: number[] = [];
      const res = await EscPosPrinterUtil.printViaBluetooth(bytes, { onProgress: (p) => progress.push(p) });
      expect(res.ok).toBe(true);
      expect(res.message).toContain('تم الإرسال');
      expect(ackSizes.length).toBe(3); // band1 valve, band2 valve, final barrier
      expect(progress[progress.length - 1]).toBe(100);
    });

    it('write error stops immediately, disconnects, no retry on same connection; manual reprint prefixes ESC @ + ESC d 3', async () => {
      const attempts: number[] = [];
      const firstBytes: number[][] = [];
      let failSecondChunk = true;
      const writeValueWithoutResponse = vi.fn(async (c: Uint8Array) => {
        attempts.push(c.length);
        firstBytes.push(Array.from(c.slice(0, 5)));
        if (failSecondChunk && attempts.length === 2) throw new Error('gatt dropped');
      });
      const disconnect = vi.fn();
      const printer = {
        id: 'dev-e', name: 'XP-P323B',
        gatt: {
          connect: async () => ({ getPrimaryServices: async () => [{
            getCharacteristics: async () => [{
              uuid: '00002af1-0000-1000-8000-00805f9b34fb',
              properties: { write: true, writeWithoutResponse: true },
              writeValueWithoutResponse,
              writeValueWithResponse: vi.fn(async (c: Uint8Array) => { attempts.push(c.length); }),
            }],
          }] }),
          disconnect,
        },
      };
      const requestDevice = vi.fn();
      setBluetooth({ getDevices: async () => [printer], requestDevice });
      const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500));
      expect(res.ok).toBe(false);
      expect(res.interrupted).toBe(true);
      expect(res.message).toBe('انقطعت الطباعة — اضغط لإعادة الطباعة');
      expect(attempts).toEqual([180, 180]); // loop stopped: no retry, no smaller chunk, no tail
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(requestDevice).not.toHaveBeenCalled(); // no auto reprint / picker fallthrough
      // Manual reprint only: fresh connection, ESC @ + ESC d 3 first,
      // whole receipt from the start (500ms reconnect settle applies).
      failSecondChunk = false;
      attempts.length = 0;
      firstBytes.length = 0;
      const reprint = new Uint8Array([...WEB_BLUETOOTH_REPRINT_PREFIX_BYTES, ...new Uint8Array(500)]);
      const res2 = await EscPosPrinterUtil.printViaBluetooth(reprint);
      expect(res2.ok).toBe(true);
      expect(firstBytes[0]).toEqual([0x1b, 0x40, 0x1b, 0x64, 0x03]);
      expect(attempts).toEqual([180, 180, 145]);
    });

    it('hidden mid-print aborts cleanly, disconnects, mutex resets for reprint', async () => {
      let hideOnFirstWrite = true;
      const sizes: number[] = [];
      const writeValueWithoutResponse = vi.fn(async (c: Uint8Array) => {
        sizes.push(c.length);
        if (hideOnFirstWrite) {
          hideOnFirstWrite = false;
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        }
      });
      const disconnect = vi.fn();
      const printer = {
        id: 'dev-h', name: 'XP-P323B',
        gatt: {
          connect: async () => ({ getPrimaryServices: async () => [{
            getCharacteristics: async () => [{
              uuid: '00002af1-0000-1000-8000-00805f9b34fb',
              properties: { write: true, writeWithoutResponse: true },
              writeValueWithoutResponse,
            }],
          }] }),
          disconnect,
        },
      };
      const requestDevice = vi.fn();
      setBluetooth({ getDevices: async () => [printer], requestDevice });
      try {
        const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500));
        expect(res.ok).toBe(false);
        expect(res.message).toBe('انقطعت الطباعة — اضغط لإعادة الطباعة');
        expect(res.interrupted).toBe(true);
        expect(sizes).toEqual([180]); // remaining chunks never resumed
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(requestDevice).not.toHaveBeenCalled(); // no picker fallthrough
      } finally {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      }
      // Mutex/connection reset: a fresh reprint sends the whole receipt.
      sizes.length = 0;
      const res2 = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500));
      expect(res2.ok).toBe(true);
      expect(sizes).toEqual([180, 180, 140]); // no WithResponse on this fake: barrier falls back
    });

    it('slow chunks do not abort — no timer-drift detection (Neon verdict)', async () => {
      let now = Date.now() + 60_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const sizes: number[] = [];
      const writeValueWithoutResponse = vi.fn(async (c: Uint8Array) => {
        sizes.push(c.length);
        now += 5000; // 5s per chunk would trip any gap/drift guard
      });
      const printer = {
        id: 'dev-g', name: 'XP-P323B',
        gatt: {
          connect: async () => ({ getPrimaryServices: async () => [{
            getCharacteristics: async () => [{
              uuid: '00002af1-0000-1000-8000-00805f9b34fb',
              properties: { write: true, writeWithoutResponse: true },
              writeValueWithoutResponse,
            }],
          }] }),
          disconnect: vi.fn(),
        },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      try {
        const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500));
        expect(res.ok).toBe(true);
        expect(sizes).toEqual([180, 180, 140]);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('WithResponse timeout is 11s, then disconnect + 500ms before reconnect, no bytes after timeout', async () => {
      expect(WEB_BLUETOOTH_WITH_RESPONSE_TIMEOUT_MS).toBe(11000);
      expect(WEB_BLUETOOTH_CHUNK_PACING_MS).toBe(15);
      expect(WEB_BLUETOOTH_RECONNECT_DELAY_MS).toBe(500);
      expect(WEB_BLUETOOTH_PRINT_INTERRUPTED_MESSAGE).toBe('انقطعت الطباعة — اضغط لإعادة الطباعة');
      expect(Array.from(WEB_BLUETOOTH_REPRINT_PREFIX_BYTES)).toEqual([0x1b, 0x40, 0x1b, 0x64, 0x03]);
      vi.useFakeTimers();
      try {
        let hang = true;
        let connects = 0;
        const disconnect = vi.fn();
        const writeValueWithResponse = vi.fn(async (_c: Uint8Array) => {
          if (hang) return new Promise<void>(() => undefined);
        });
        const printer = {
          id: 'dev-t', name: 'XP-P323B',
          gatt: {
            connect: async () => {
              connects++;
              return { getPrimaryServices: async () => [{
                getCharacteristics: async () => [{
                  uuid: '00002af1-0000-1000-8000-00805f9b34fb',
                  properties: { write: true, writeWithoutResponse: true },
                  writeValueWithResponse,
                  writeValueWithoutResponse: vi.fn(async () => undefined),
                }],
              }] };
            },
            disconnect,
          },
        };
        setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
        let settled = false;
        const pending = EscPosPrinterUtil.printViaBluetooth(new Uint8Array(10));
        pending.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(3500); // old timeout: still waiting
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(7500); // past 11s: interrupted
        const res = await pending;
        expect(res.ok).toBe(false);
        expect(res.interrupted).toBe(true);
        expect(res.message).toBe('انقطعت الطباعة — اضغط لإعادة الطباعة');
        expect(writeValueWithResponse).toHaveBeenCalledTimes(1); // nothing sent after timeout
        expect(disconnect).toHaveBeenCalledTimes(1);
        // Reconnect blocked for 500ms after the disconnect.
        hang = false;
        const reprint = EscPosPrinterUtil.printViaBluetooth(new Uint8Array(10));
        await vi.advanceTimersByTimeAsync(499);
        expect(connects).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        const res2 = await reprint;
        expect(res2.ok).toBe(true);
        expect(connects).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('session singleton: second print skips picker even without getDevices (Bluefy)', async () => {
      const writeValue = vi.fn(async () => undefined);
      const printer = {
        id: 'dev-b', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{ uuid: '0000ff02-0000-1000-8000-00805f9b34fb', properties: { write: true }, writeValue }],
        }] }) },
      };
      const requestDevice = vi.fn(async () => printer);
      setBluetooth({ requestDevice }); // no getDevices — Bluefy
      await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]));
      await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]));
      expect(requestDevice).toHaveBeenCalledTimes(1);
    });

    it('acceptAllDevices is primary; Neon UUID table complete, lowercase', async () => {
      for (const uuid of [
        '000018f0-0000-1000-8000-00805f9b34fb',
        'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
        '49535343-fe7d-4ae5-8fa9-9fafd205e455',
        '38eb4a80-c570-11e3-9507-0002a5d5c51b',
        '0000ff00-0000-1000-8000-00805f9b34fb',
        '0000ffe0-0000-1000-8000-00805f9b34fb',
        '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
      ]) expect(WEB_BLUETOOTH_SERVICE_UUIDS).toContain(uuid);
      for (const uuid of [
        '00002af1-0000-1000-8000-00805f9b34fb',
        'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
        '49535343-8841-43f4-a8d4-ecbe34729bb3',
        '38eb4a82-c570-11e3-9507-0002a5d5c51b',
        '0000ff02-0000-1000-8000-00805f9b34fb',
        '0000ffe1-0000-1000-8000-00805f9b34fb',
        '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
      ]) expect(WEB_BLUETOOTH_WRITE_CHARACTERISTIC_UUIDS).toContain(uuid);
      expect([...WEB_BLUETOOTH_SERVICE_UUIDS, ...WEB_BLUETOOTH_WRITE_CHARACTERISTIC_UUIDS]
        .every((u) => u === u.toLowerCase())).toBe(true);
      const writeValue = vi.fn(async () => undefined);
      const printer = {
        id: 'dev-f', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{ uuid: '00002af1-0000-1000-8000-00805f9b34fb', properties: { write: true }, writeValue }],
        }] }) },
      };
      const requestDevice = vi.fn(
        async (_options: { acceptAllDevices?: boolean; optionalServices?: unknown }) => printer,
      );
      setBluetooth({ getDevices: async () => [], requestDevice });
      const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]));
      expect(res.ok).toBe(true);
      expect(requestDevice).toHaveBeenCalledTimes(1);
      expect(requestDevice.mock.calls[0][0].acceptAllDevices).toBe(true);
      expect(requestDevice.mock.calls[0][0].optionalServices).toEqual(WEB_BLUETOOTH_SERVICE_UUIDS);
    });

    it('wake lock: screen held during print, released after, re-acquired on visibility return', async () => {
      expect(webBluetoothPrintProgressMessage(42)).toBe('جاري الإرسال للطابعة 42% — ما تخرجش من المتصفح لحد ما يخلص');
      const sentinels: any[] = [];
      const wakeRequest = vi.fn(async () => {
        const listeners: Record<string, () => void> = {};
        const sentinel = {
          released: false,
          release: vi.fn(async () => { sentinel.released = true; listeners.release?.(); }),
          addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; },
          fireRelease: () => { sentinel.released = true; listeners.release?.(); },
        };
        sentinels.push(sentinel);
        return sentinel;
      });
      Object.defineProperty(navigator, 'wakeLock', { value: { request: wakeRequest }, configurable: true });
      let finishWrite!: () => void;
      const writeValue = vi.fn(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
      const printer = {
        id: 'dev-w', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{ uuid: '00002af1-0000-1000-8000-00805f9b34fb', properties: { write: true }, writeValue }],
        }] }) },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      try {
        const pending = EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]));
        await vi.waitFor(() => expect(writeValue).toHaveBeenCalled());
        expect(wakeRequest).toHaveBeenCalledTimes(1);
        expect(wakeRequest).toHaveBeenCalledWith('screen');
        expect(sentinels[0].release).not.toHaveBeenCalled();
        // System releases the lock (page hid during picker/connect,
        // before bytes flowed); returning visible re-acquires it.
        sentinels[0].fireRelease();
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.waitFor(() => expect(wakeRequest).toHaveBeenCalledTimes(2));
        finishWrite();
        const res = await pending;
        expect(res.ok).toBe(true);
        expect(sentinels[1].release).toHaveBeenCalledTimes(1);
      } finally {
        Object.defineProperty(navigator, 'wakeLock', { value: undefined, configurable: true });
      }
    });

    it('wake lock unsupported or rejected never blocks the print', async () => {
      const writeValue = vi.fn(async () => undefined);
      const printer = {
        id: 'dev-w2', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{ uuid: '00002af1-0000-1000-8000-00805f9b34fb', properties: { write: true }, writeValue }],
        }] }) },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      Object.defineProperty(navigator, 'wakeLock', { value: undefined, configurable: true });
      expect((await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]))).ok).toBe(true);
      Object.defineProperty(navigator, 'wakeLock', {
        value: { request: vi.fn(async () => { throw new Error('not allowed'); }) },
        configurable: true,
      });
      try {
        expect((await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1]))).ok).toBe(true);
        expect(writeValue).toHaveBeenCalledTimes(2);
      } finally {
        Object.defineProperty(navigator, 'wakeLock', { value: undefined, configurable: true });
      }
    });

    it('locks crisp 203x203 DPI m=0 default (auto-healing legacy fast storage) and preserves native GS k barcode (INV-VAN-PRINT-CLARITY-AND-OFFLINE-CREDIT)', async () => {
      localStorage.removeItem(BLUETOOTH_RASTER_MODE_KEY);
      expect(BLUETOOTH_RASTER_MODE_KEY).toBe('zs_van_bluetooth_raster_mode_v2');
      // Even if a rep device previously stored 'fast' in v1 or v2, resolve always self-heals to crisp 'high'.
      localStorage.setItem('zs_van_bluetooth_raster_mode', 'fast');
      localStorage.setItem(BLUETOOTH_RASTER_MODE_KEY, 'fast');
      expect(resolveBluetoothRasterMode()).toBe('high');
      saveBluetoothRasterMode('fast');
      expect(resolveBluetoothRasterMode()).toBe('high');

      const { buildVanSalePosDocument } = await import('./van-sales-receipt.utils');
      const { document } = buildVanSalePosDocument(
        {
          docNo: 'VAN-261224-0077',
          total: 250,
          subtotal: 250,
          discount: 0,
          paymentMethod: 'cash',
          customerName: 'عماد فخرى',
          repName: 'سيد محمد',
          items: [{ productId: 1, name: 'شاي', qty: 1, unitName: 'علبة', unitPrice: 250, lineTotal: 250 }],
        },
        { settings: { storeName: 'عماد فخري', posReceiptTheme: 'boxed', printShowInvoiceBarcode: true } },
      );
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
          // Mark first 2 rows & last 2 rows black so height is full even under m=2 average-luminance merge
          for (const rowY of [0, 1, h - 2, h - 1]) {
            const off = rowY * w * 4;
            data[off] = data[off + 1] = data[off + 2] = 0;
          }
          return { data };
        }),
      };
      const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
        mockCtx as unknown as CanvasRenderingContext2D,
      );
      try {
        // Default call uses crisp 203x203 DPI m=0 with native GS k barcode
        const defaultHighBytes = await EscPosPrinterUtil.generatePosModelRasterBytes(document.model, '80mm');
        const optionalFastBytes = await EscPosPrinterUtil.generatePosModelRasterBytes(document.model, '80mm', { rasterMode: 'fast' });
        const preamble = 72 * 48;
        expect(defaultHighBytes.slice(0, preamble).every((b) => b === 0)).toBe(true);
        expect(Array.from(defaultHighBytes.slice(preamble, preamble + 2))).toEqual([0x1b, 0x40]);
        // Default high mode emits GS v 0 m=0, optional fast mode emits m=2
        expect(Array.from(defaultHighBytes.slice(preamble + 2, preamble + 7))).toEqual([0x1d, 0x76, 0x30, 0x00, 72]);
        expect(Array.from(optionalFastBytes.slice(preamble + 2, preamble + 7))).toEqual([0x1d, 0x76, 0x30, 0x02, 72]);
        // Optional fast mode stays ~50% smaller than high mode
        expect(optionalFastBytes.length).toBeLessThan(defaultHighBytes.length * 0.65);
        // Native GS k 73 Code128 barcode is appended on BOTH modes (~20 bytes instead of ~2.8KB raster bars)
        const barcodeMarker = [0x1d, 0x6b, 73];
        expect(defaultHighBytes.some((_, i) => barcodeMarker.every((b, o) => defaultHighBytes[i + o] === b))).toBe(true);
        expect(optionalFastBytes.some((_, i) => barcodeMarker.every((b, o) => optionalFastBytes[i + o] === b))).toBe(true);
        // Android Classic SPP mode skips Bluefy zero preamble and uses ESC J white-row skipping
        const classicBytes = await EscPosPrinterUtil.generatePosModelRasterBytes(document.model, '80mm', {
          includePreamble: false,
          skipWhiteRows: true,
        });
        expect(Array.from(classicBytes.slice(0, 2))).toEqual([0x1b, 0x40]);
        expect(classicBytes.some((b, i) => b === 0x1b && classicBytes[i + 1] === 0x4a)).toBe(true);
        expect(classicBytes.length).toBeLessThan(defaultHighBytes.length - preamble);
        expect(mockCtx.strokeRect).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('optional m=2 fast mode uses average-luminance merge (preserves 2px borders without OR-closing 1px white glyph holes or inverted headers)', () => {
      const widthPx = 576;
      const heightPx = 4;
      const rgba = new Uint8ClampedArray(widthPx * heightPx * 4).fill(255);
      const setBlack = (x: number, y: number) => {
        const i = (y * widthPx + x) * 4;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
        rgba[i + 3] = 255;
      };
      // Rows 0 & 1: 2px solid black border at x=0 (mean lum = 0 < 115 -> stays black)
      setBlack(0, 0);
      setBlack(0, 1);
      // Rows 2 & 3: inverted white-on-black header stroke at x=0 (y=2 black, y=3 white -> mean lum = 127.5 >= 115 -> stays white!)
      // while adjacent solid black background at x=1 (y=2 black, y=3 black -> mean lum = 0 < 115 -> stays black)
      setBlack(0, 2);
      setBlack(1, 2);
      setBlack(1, 3);

      const bytes = pixelsToRasterBytes(widthPx, heightPx, rgba, {
        verticalDoubleHeight: true,
        includePreamble: false,
      });
      // top=0, bottom=3 -> step 2 -> 2 packed rows with m=0x02
      expect(Array.from(bytes.slice(0, 10))).toEqual([0x1b, 0x40, 0x1d, 0x76, 0x30, 0x02, 72, 0x00, 2, 0x00]);
      // Packed row 0 (y=0..1): x=0 solid 2px border preserved (bit 0x80)
      expect(bytes[10]).toBe(0x80);
      // Packed row 1 (y=2..3): x=0 white glyph hole NOT swallowed to black (0x80 clear), x=1 solid black preserved (bit 0x40)
      expect(bytes[10 + 72]).toBe(0x40);
    });

    it('caches live GATT writeChar across repeat prints on connected printer, short-circuits known services, and invalidates on disconnect (INV-VAN-PRINT-CLARITY-AND-OFFLINE-CREDIT)', async () => {
      const writeValueWithResponse = vi.fn(async () => undefined);
      const unrelatedGetChars = vi.fn(async () => [{ uuid: '00002a00-0000-1000-8000-00805f9b34fb', properties: {} }]);
      const printerGetChars = vi.fn(async () => [{
        uuid: '00002af1-0000-1000-8000-00805f9b34fb',
        properties: { write: true, writeWithoutResponse: true },
        writeValueWithResponse,
        writeValueWithoutResponse: writeValueWithResponse,
      }]);
      const getPrimaryServices = vi.fn(async () => [
        { uuid: '00001800-0000-1000-8000-00805f9b34fb', getCharacteristics: unrelatedGetChars },
        { uuid: '000018f0-0000-1000-8000-00805f9b34fb', getCharacteristics: printerGetChars },
      ]);
      const connect = vi.fn(async () => {
        printer.gatt.connected = true;
        return { getPrimaryServices };
      });
      const listeners: Record<string, Array<() => void>> = {};
      const printer = {
        id: 'dev-cache',
        name: 'XP-P323B',
        addEventListener: (ev: string, fn: () => void) => { (listeners[ev] ||= []).push(fn); },
        gatt: { connected: false, connect, disconnect: () => { printer.gatt.connected = false; } },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });

      // Print #1: prioritizes known Xprinter service 18f0 -> 2af1 and skips scanning unrelated 1800 service!
      expect((await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1, 2, 3]))).ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(getPrimaryServices).toHaveBeenCalledTimes(1);
      expect(printerGetChars).toHaveBeenCalledTimes(1);
      expect(unrelatedGetChars).not.toHaveBeenCalled();

      // Print #2 while still connected: reuses cached writeChar in 0ms (NO reconnect, NO service scan!)
      expect((await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([4, 5, 6]))).ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(getPrimaryServices).toHaveBeenCalledTimes(1);

      // Disconnect event invalidates cached writeChar -> Print #3 rediscovers cleanly
      printer.gatt.connected = false;
      for (const fn of listeners.gattserverdisconnected || []) fn();
      expect((await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([7, 8, 9]))).ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(getPrimaryServices).toHaveBeenCalledTimes(2);
    });

    it('streams 255-row firmware-safe continuous GS v 0 bands (yH=0) for short and long 25-30 item receipts without 48-row micro-breaks (INV-VAN-SMOOTH-SPP-AND-BLUEFY-SPEED)', () => {
      expect(RASTER_CONTINUOUS_BAND_ROWS).toBe(255);
      const widthPx = 576;
      // Simulate a tall 25-30 item receipt (2500px high, all rows non-white)
      const heightPx = 2500;
      const rgba = new Uint8ClampedArray(widthPx * heightPx * 4).fill(255);
      for (let y = 0; y < heightPx; y++) {
        const off = y * widthPx * 4;
        rgba[off] = rgba[off + 1] = rgba[off + 2] = 0;
      }
      const bytes = pixelsToRasterBytes(widthPx, heightPx, rgba, {
        includePreamble: false,
        skipWhiteRows: false,
        bandRows: RASTER_CONTINUOUS_BAND_ROWS,
      });
      // Starts immediately with ESC @ (no 3.5KB zero preamble) and has ZERO ESC J mid-stream breaks
      expect(Array.from(bytes.slice(0, 2))).toEqual([0x1b, 0x40]);
      expect(bytes.some((b, i) => b === 0x1b && bytes[i + 1] === 0x4a)).toBe(false);

      // Parse every GS v 0 header: must be <= 255 rows (yH === 0x00) and sum to exact 2500 rows (zero tail truncation)
      const bandHeights: number[] = [];
      let pos = 2;
      while (pos + 8 <= bytes.length && bytes[pos] === 0x1d && bytes[pos + 1] === 0x76 && bytes[pos + 2] === 0x30) {
        expect(bytes[pos + 3]).toBe(0x00); // crisp m=0
        const wBytes = bytes[pos + 4] | (bytes[pos + 5] << 8);
        const yL = bytes[pos + 6];
        const yH = bytes[pos + 7];
        expect(yH).toBe(0x00); // firmware-safe single-byte height
        expect(yL).toBeLessThanOrEqual(255);
        bandHeights.push(yL);
        pos += 8 + wBytes * yL;
      }
      // 2500 / 255 = 9 full 255-row bands + 1 trailing 205-row band = 10 bands total (vs 53 bands at 48 rows!)
      expect(bandHeights).toEqual([255, 255, 255, 255, 255, 255, 255, 255, 255, 205]);
      expect(bandHeights.reduce((a, b) => a + b, 0)).toBe(heightPx);
    });

    it('smart Web Bluetooth preamble runs on cold connect, error/disconnect, forcePicker, and manualReprint, and skips 3.5KB zeros on clean live repeat prints (INV-VAN-SMOOTH-SPP-AND-BLUEFY-SPEED)', async () => {
      // Cold state before any print -> full 3.5KB preamble required
      expect(shouldIncludeWebBluetoothPreamble()).toBe(true);

      const writeValueWithResponse = vi.fn(async () => undefined);
      const listeners: Record<string, Array<() => void>> = {};
      const printer = {
        id: 'dev-smart-pre',
        name: 'XP-P323B',
        addEventListener: (ev: string, fn: () => void) => { (listeners[ev] ||= []).push(fn); },
        gatt: {
          connected: false,
          connect: vi.fn(async () => {
            printer.gatt.connected = true;
            return {
              getPrimaryServices: async () => [{
                uuid: '000018f0-0000-1000-8000-00805f9b34fb',
                getCharacteristics: async () => [{
                  uuid: '00002af1-0000-1000-8000-00805f9b34fb',
                  properties: { write: true },
                  writeValueWithResponse,
                }],
              }],
            };
          }),
          disconnect: () => { printer.gatt.connected = false; },
        },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });

      // Print #1 succeeds -> live connected session now clean
      expect((await EscPosPrinterUtil.printViaBluetooth(new Uint8Array([1, 2, 3]))).ok).toBe(true);
      expect(shouldIncludeWebBluetoothPreamble()).toBe(false);
      // Explicit printer change or manual reprint ALWAYS keeps full 3.5KB recovery preamble
      expect(shouldIncludeWebBluetoothPreamble({ forcePicker: true })).toBe(true);
      expect(shouldIncludeWebBluetoothPreamble({ manualReprint: true })).toBe(true);

      // Disconnect immediately resets clean state -> full preamble restored
      printer.gatt.connected = false;
      for (const fn of listeners.gattserverdisconnected || []) fn();
      expect(shouldIncludeWebBluetoothPreamble()).toBe(true);
    });
  });
});
