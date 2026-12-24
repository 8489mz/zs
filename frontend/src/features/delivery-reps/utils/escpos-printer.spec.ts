import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  EscPosPrinterUtil,
  resolveBluetoothPrinterWidth,
  saveBluetoothPrinterWidth,
  BLUETOOTH_PRINTER_WIDTH_KEY,
  WEB_BLUETOOTH_PRINTER_KEY,
  resolveSavedWebBluetoothPrinter,
  pixelsToRasterBytes,
  WEB_BLUETOOTH_SERVICE_UUIDS,
  WEB_BLUETOOTH_CHUNK_BYTES,
  WEB_BLUETOOTH_WRITE_CHARACTERISTIC_UUIDS,
  clearWebBluetoothSessionDevice,
  RASTER_BAND_ROWS,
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

  it('prints item count and total quantity (INV-INVOICE-PARITY-ITEM-COUNT-1)', () => {
    const text = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '80mm'));
    // Sample receipt: 2 items, quantities 1 + 2 = 3 (Quick Sell photo: 15 items / 28 qty).
    expect(text).toContain('عدد الأصناف: 2 | إجمالي الكمية: 3');
  });

  it('frames the net total and sizes separators to the paper width (INV-INVOICE-PARITY-NET-TOTAL-1)', () => {
    const wide = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '80mm'));
    expect(wide).toContain('صافي الفاتورة: 450.00 ج.م');
    expect(wide).toContain('='.repeat(48));
    const narrow = decode(EscPosPrinterUtil.generateReceiptBytes(sampleReceipt, '58mm'));
    expect(narrow).toContain('صافي الفاتورة: 450.00 ج.م');
    expect(narrow).toContain('='.repeat(32));
    expect(narrow).not.toContain('='.repeat(48));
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

    it('emits GS v 0 raster at 576 dots (80mm) and 384 dots (58mm), 16-row slices', () => {
      expect(RASTER_BAND_ROWS).toBe(16);
      for (const [widthPx, widthBytes] of [[576, 72], [384, 48]] as const) {
        const rgba = new Uint8ClampedArray(widthPx * 4).fill(255);
        rgba[3] = 255; rgba[0] = rgba[1] = rgba[2] = 0; // first pixel black
        const bytes = pixelsToRasterBytes(widthPx, 1, rgba);
        expect(Array.from(bytes.slice(0, 2))).toEqual([0x1b, 0x40]);
        expect(Array.from(bytes.slice(2, 10))).toEqual(
          [0x1d, 0x76, 0x30, 0x00, widthBytes, 0x00, 0x01, 0x00],
        );
        expect(bytes[10]).toBe(0x80);
        expect(bytes.length).toBe(2 + 8 + widthBytes + 7);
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

    it('white-row runs compress to ESC J feed instead of zero raster rows', () => {
      const widthPx = 576;
      const heightPx = 30;
      const rgba = new Uint8ClampedArray(widthPx * heightPx * 4).fill(255);
      const blackAt = (y: number) => { const i = y * widthPx * 4; rgba[i] = rgba[i+1] = rgba[i+2] = 0; rgba[i+3] = 255; };
      blackAt(0); blackAt(29); // 28 white rows between
      const bytes = pixelsToRasterBytes(widthPx, heightPx, rgba);
      const escJ = bytes.findIndex((b, i) => b === 0x1b && bytes[i+1] === 0x4a);
      expect(escJ).toBeGreaterThan(0);
      expect(bytes[escJ + 2]).toBe(28);
      expect(bytes.length).toBeLessThan(2 + 8 + 72 + 3 + 8 + 72 + 7 + 1);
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

    it('chunk ladder falls back 180 -> 128 -> 100 -> 20 on write error', async () => {
      const sizes: number[] = [];
      let failuresLeft = 3;
      const writeValueWithoutResponse = vi.fn(async (c: Uint8Array) => {
        if (failuresLeft > 0) { failuresLeft--; throw new Error('mtu'); }
        sizes.push(c.length);
      });
      const printer = {
        id: 'dev-l', name: 'XP-P323B',
        gatt: { connect: async () => ({ getPrimaryServices: async () => [{
          getCharacteristics: async () => [{
            uuid: '00002af1-0000-1000-8000-00805f9b34fb',
            properties: { write: true, writeWithoutResponse: true },
            writeValueWithoutResponse,
            writeValueWithResponse: vi.fn(async (c: Uint8Array) => { sizes.push(c.length); }),
          }],
        }] }) },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      // 500 bytes: a short payload would be one final ACK chunk and
      // never reach the WithoutResponse ladder. First attempts fail
      // at 180/128/100, then the whole payload goes in 20s.
      const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500));
      expect(res.ok).toBe(true);
      expect(failuresLeft).toBe(0);
      expect(sizes).toEqual(new Array(25).fill(20));
    });

    it('clean pause between slices resumes automatically on return, reconnecting with a fresh characteristic', async () => {
      const band = [0x1d,0x76,0x30,0x00,72,0x00,0x01,0x00, ...new Array(72).fill(0)];
      const bytes = new Uint8Array([0x1b,0x40, ...band, ...band, 0x1b,0x64,0x04,0x1d,0x56,0x42,0x00]);
      const written1: number[] = [];
      const written2: number[] = [];
      let connectCalls = 0;
      const printer: any = {
        id: 'dev-p', name: 'XP-P323B',
        gatt: {
          connected: true,
          connect: async () => {
            connectCalls++;
            printer.gatt.connected = true;
            const sink = connectCalls === 1 ? written1 : written2;
            return { getPrimaryServices: async () => [{
              getCharacteristics: async () => [{
                uuid: '00002af1-0000-1000-8000-00805f9b34fb',
                properties: { write: true, writeWithoutResponse: true },
                writeValueWithoutResponse: async (c: Uint8Array) => { sink.push(...c); },
                writeValueWithResponse: async (c: Uint8Array) => {
                  sink.push(...c);
                  if (connectCalls === 1) {
                    // Rep leaves right as slice 1 ACKs: clean boundary.
                    printer.gatt.connected = false;
                    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                    document.dispatchEvent(new Event('visibilitychange'));
                    setTimeout(() => {
                      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
                      document.dispatchEvent(new Event('visibilitychange'));
                    }, 30);
                  }
                },
              }],
            }] };
          },
          disconnect: vi.fn(),
        },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      const res = await EscPosPrinterUtil.printViaBluetooth(bytes);
      expect(res.ok).toBe(true);
      expect(res.message).toContain('تم الإرسال');
      expect(connectCalls).toBe(2); // reconnected, old handle not reused
      expect(written1.length).toBe(2 + band.length); // ESC @ + slice 1 only
      expect(written2.length).toBe(band.length + 7); // slice 2 + feed/cut
      expect(printer.gatt.disconnect).not.toHaveBeenCalled();
    });

    it('dirty mid-slice freeze flushes zero bytes + ESC @ + ESC d 3, then reprints clean automatically', async () => {
      const band = [0x1d,0x76,0x30,0x00,72,0x00,16,0x00, ...new Array(72 * 16).fill(1)];
      const bytes = new Uint8Array([0x1b,0x40, ...band, 0x1b,0x64,0x04,0x1d,0x56,0x42,0x00]);
      const written: number[] = [];
      let hideOnFirstWrite = true;
      const printer = {
        id: 'dev-d', name: 'XP-P323B',
        gatt: {
          connected: true,
          connect: async () => ({ getPrimaryServices: async () => [{
            getCharacteristics: async () => [{
              uuid: '00002af1-0000-1000-8000-00805f9b34fb',
              properties: { write: true, writeWithoutResponse: true },
              writeValueWithoutResponse: async (c: Uint8Array) => {
                written.push(...c);
                if (hideOnFirstWrite) {
                  hideOnFirstWrite = false;
                  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                  document.dispatchEvent(new Event('visibilitychange'));
                  setTimeout(() => {
                    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
                    document.dispatchEvent(new Event('visibilitychange'));
                  }, 30);
                }
              },
              writeValueWithResponse: async (c: Uint8Array) => { written.push(...c); },
            }],
          }] }),
          disconnect: vi.fn(),
        },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      const res = await EscPosPrinterUtil.printViaBluetooth(bytes);
      expect(res.ok).toBe(true);
      expect(res.message).toContain('أعدنا الطباعة نظيفة');
      // First partial chunk, then flush: 16*72 zero bytes, ESC @, ESC d 3.
      expect(written.slice(180, 180 + 72 * 16).every((b) => b === 0)).toBe(true);
      expect(written.slice(180 + 72 * 16, 180 + 72 * 16 + 5)).toEqual([0x1b, 0x40, 0x1b, 0x64, 0x03]);
      // Then the whole receipt reprinted from slice 0.
      expect(written.slice(180 + 72 * 16 + 5)).toEqual(Array.from(bytes));
    });

    it('timer drift >250ms around the pacing sleep proves a mid-slice freeze (dirty flush + reprint)', async () => {
      let now = 1_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const realSetTimeout = globalThis.setTimeout;
      let driftOnce = true;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
        if (ms === 12 && driftOnce) {
          driftOnce = false;
          now += 300; // 12ms sleep actually took 300ms: page was frozen
        }
        return realSetTimeout(fn, ms, ...args);
      }) as any);
      const written: number[] = [];
      const printer = {
        id: 'dev-t', name: 'XP-P323B',
        gatt: {
          connected: true,
          connect: async () => ({ getPrimaryServices: async () => [{
            getCharacteristics: async () => [{
              uuid: '00002af1-0000-1000-8000-00805f9b34fb',
              properties: { write: true, writeWithoutResponse: true },
              writeValueWithoutResponse: async (c: Uint8Array) => { written.push(...c); },
              writeValueWithResponse: async (c: Uint8Array) => { written.push(...c); },
            }],
          }] }),
          disconnect: vi.fn(),
        },
      };
      setBluetooth({ getDevices: async () => [printer], requestDevice: vi.fn() });
      try {
        const res = await EscPosPrinterUtil.printViaBluetooth(new Uint8Array(500).fill(7));
        expect(res.ok).toBe(true);
        expect(res.message).toContain('أعدنا الطباعة نظيفة');
        // Partial first chunk, zero flush (default 16*72), ESC @ + ESC d 3, full reprint.
        expect(written.slice(180, 180 + 72 * 16).every((b) => b === 0)).toBe(true);
        expect(written.slice(180 + 72 * 16, 180 + 72 * 16 + 5)).toEqual([0x1b, 0x40, 0x1b, 0x64, 0x03]);
        expect(written.length).toBe(180 + 72 * 16 + 5 + 500);
      } finally {
        timeoutSpy.mockRestore();
        nowSpy.mockRestore();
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
  });
});
