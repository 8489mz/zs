/**
 * ESC/POS Mobile Thermal Printer Utility for Van Sales & Field Delivery
 * Supports portable belt-clip 58mm/80mm Bluetooth printers and Sunmi/iMin POS terminals.
 */

import {
  deriveVanSaleBalanceBlock,
  formatVanReceiptItemLine,
  formatVanReceiptTotalQty,
  pairVanReceiptLines,
  resolveVanReceiptPrintOptions,
  vanOfflineBalanceReviewLine,
  type VanReceiptPrintOptions,
} from './van-sales-receipt.utils';
import { escapeHtml, openSafePrintDocument } from '@/shared/utils/safe-print';

export type BluetoothPrinterWidth = '58mm' | '80mm';

// INV-INVOICE-PARITY-BLUETOOTH-WIDTH-1: the Bluetooth paper width the rep's
// printer uses, remembered per device (localStorage, same pattern as the
// van itinerary page size). Default 80mm — the reps' actual printer is
// 80mm (measured 2026-12-02 from the user's photo: paper ≈ 3.6
// thumb-widths, ≈ 8 cm). A remembered choice beats asking every sale
// because the physical printer does not change from sale to sale.
export const BLUETOOTH_PRINTER_WIDTH_KEY = 'zs_van_bluetooth_printer_width';
export const DEFAULT_BLUETOOTH_PRINTER_WIDTH: BluetoothPrinterWidth = '80mm';

export function resolveBluetoothPrinterWidth(): BluetoothPrinterWidth {
  if (typeof localStorage === 'undefined') return DEFAULT_BLUETOOTH_PRINTER_WIDTH;
  try {
    const raw = localStorage.getItem(BLUETOOTH_PRINTER_WIDTH_KEY);
    return raw === '58mm' || raw === '80mm' ? raw : DEFAULT_BLUETOOTH_PRINTER_WIDTH;
  } catch {
    return DEFAULT_BLUETOOTH_PRINTER_WIDTH;
  }
}

// INV-VAN-WEB-BLUETOOTH-PRINTER-MEMORY: Chrome remembers granted Web
// Bluetooth devices per origin; the rep picks the belt printer once and
// later prints reuse it via getDevices() with no picker popup. The saved
// id/name only selects among already-granted devices — it grants nothing.
export const WEB_BLUETOOTH_PRINTER_KEY = 'zs_van_web_bluetooth_printer';

export interface SavedWebBluetoothPrinter { id?: string; name?: string }

export function resolveSavedWebBluetoothPrinter(): SavedWebBluetoothPrinter | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(WEB_BLUETOOTH_PRINTER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && (parsed.id || parsed.name) ? parsed : null;
  } catch { return null; }
}

export function saveWebBluetoothPrinter(device: { id?: string; name?: string }): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(WEB_BLUETOOTH_PRINTER_KEY, JSON.stringify({ id: device.id, name: device.name }));
  } catch { /* ignore storage errors */ }
}

export function saveBluetoothPrinterWidth(width: BluetoothPrinterWidth): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(BLUETOOTH_PRINTER_WIDTH_KEY, width);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

// Single stored thermal width preference (default 80mm) shared by the
// Bluetooth/ESC-POS path and every HTML thermal print surface, so one
// remembered choice drives all of them.
export type ThermalPrinterWidth = BluetoothPrinterWidth;

export function resolveThermalPrinterWidth(): ThermalPrinterWidth {
  return resolveBluetoothPrinterWidth();
}

export function saveThermalPrinterWidth(width: ThermalPrinterWidth): void {
  saveBluetoothPrinterWidth(width);
}

export function resolveThermalPrinterWidthMm(): 58 | 80 {
  return resolveThermalPrinterWidth() === '58mm' ? 58 : 80;
}

export interface VanSaleReceiptItem {
  name: string;
  qty: number;
  unitPrice: number;
  lineTotal: number;
  unitName?: string;
  isBonus?: boolean;
  consumerPrice?: number | null;
}

export interface VanSaleReceiptData {
  companyName?: string;
  companyAddress?: string;
  companyPhone?: string;
  logoData?: string;
  taxNumber?: string;
  customerCode?: string;
  vehiclePlate?: string;
  warehouseName?: string;
  invoiceNo: string;
  tripId?: number | null;
  repName: string;
  customerName: string;
  customerPhone?: string;
  customerAddress?: string;
  dateStr: string;
  items: VanSaleReceiptItem[];
  subtotal: number;
  discount: number;
  total: number;
  paymentMethod: string;
  paidAmount?: number;
  cashPaid?: number;
  customerTotalBalance?: number;
  remainingBalance?: number;
  // Queued offline/unsynced sale: the printed balance statement
  // carries the management-review line (owner Neon 2026-12-24).
  isOffline?: boolean;
  qrCodeData?: string;
}

// INV-VAN-WEB-BLUETOOTH-RASTER-PRINT: belt printers have no Arabic
// shaping/codepage, so raw UTF-8 text prints broken/reversed. The Web
// Bluetooth path renders the receipt to Canvas (same renderer as the
// iOS share PNG) and sends 1-bit GS v 0 raster at the paper dot width.
// Neon UUID table (owner-relayed 2026-12-24): every common BLE ESC/POS
// printer family. acceptAllDevices is primary because Chinese printers
// often do not advertise their service UUID, so filters hide them.
export const WEB_BLUETOOTH_SERVICE_UUIDS = [
  '000018f0-0000-1000-8000-00805f9b34fb', // Xprinter
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Rongta / Star
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Bixolon / Sewoo / TSC
  '38eb4a80-c570-11e3-9507-0002a5d5c51b', // Zebra (BLE service; CPCL/ZPL not spoken here)
  '0000ff00-0000-1000-8000-00805f9b34fb', // Gprinter / Hoin / Goojprt / MTP-II / PT-210
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 cheap Chinese
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART
  '0000fff0-0000-1000-8000-00805f9b34fb',
];
export const WEB_BLUETOOTH_WRITE_CHARACTERISTIC_UUIDS = [
  '00002af1-0000-1000-8000-00805f9b34fb',
  'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
  '49535343-8841-43f4-a8d4-ecbe34729bb3',
  '38eb4a82-c570-11e3-9507-0002a5d5c51b',
  '0000ff02-0000-1000-8000-00805f9b34fb',
  '0000ffe1-0000-1000-8000-00805f9b34fb',
  '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
];
export const WEB_BLUETOOTH_CHUNK_BYTES = 100;
export const WEB_BLUETOOTH_FALLBACK_CHUNK_BYTES = 20;
export const RASTER_BAND_ROWS = 48;

/** RGBA pixels -> ESC/POS GS v 0 raster bands (1-bit, black = 1).
 * Neon pacing spec: 48-row bands, white top/bottom margins trimmed,
 * hard threshold <128 (no dithering), ESC @ start, ESC d 4 feed + cut. */
export function pixelsToRasterBytes(
  widthPx: number,
  heightPx: number,
  rgba: Uint8ClampedArray,
): Uint8Array {
  const widthBytes = Math.ceil(widthPx / 8);
  const isBlack = (x: number, y: number): boolean => {
    const i = (y * widthPx + x) * 4;
    const lum = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    return rgba[i + 3] > 128 && lum < 128;
  };
  let top = 0;
  let bottom = heightPx - 1;
  const rowHasBlack = (y: number): boolean => {
    for (let x = 0; x < widthPx; x++) if (isBlack(x, y)) return true;
    return false;
  };
  while (top < heightPx && !rowHasBlack(top)) top++;
  while (bottom > top && !rowHasBlack(bottom)) bottom--;
  const out: number[] = [0x1b, 0x40]; // ESC @ init
  for (let y0 = top; y0 <= bottom; y0 += RASTER_BAND_ROWS) {
    const rows = Math.min(RASTER_BAND_ROWS, bottom - y0 + 1);
    // GS v 0 m xL xH yL yH (little-endian width-bytes / rows)
    out.push(0x1d, 0x76, 0x30, 0x00, widthBytes & 0xff, (widthBytes >> 8) & 0xff, rows & 0xff, (rows >> 8) & 0xff);
    for (let y = y0; y < y0 + rows; y++) {
      for (let xb = 0; xb < widthBytes; xb++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const x = xb * 8 + bit;
          if (x < widthPx && isBlack(x, y)) byte |= 0x80 >> bit;
        }
        out.push(byte);
      }
    }
  }
  out.push(0x1b, 0x64, 0x04, 0x1d, 0x56, 0x42, 0x00); // ESC d 4 feed + partial cut
  return new Uint8Array(out);
}

// Session singleton: Bluefy has no getDevices(), so the picked device is
// kept in module memory for the SPA session; repeat prints skip the picker.
let webBluetoothSessionDevice: any = null;
let webBluetoothPrintInFlight = false;

export function clearWebBluetoothSessionDevice(): void {
  webBluetoothSessionDevice = null;
}

export class EscPosPrinterUtil {
  // ESC/POS Command Constants
  static readonly ESC = 0x1b;
  static readonly GS = 0x1d;
  static readonly LF = 0x0a;

  /**
   * Generates formatted ESC/POS byte commands for a 58mm or 80mm thermal receipt
   */
  static generateReceiptBytes(
    data: VanSaleReceiptData,
    width: BluetoothPrinterWidth = '58mm',
    options: { showConsumerPrice?: boolean; print?: VanReceiptPrintOptions } = {},
  ): Uint8Array {
    const print = options.print ?? resolveVanReceiptPrintOptions();
    // INV-INVOICE-PARITY-NET-TOTAL-1: separators span the full paper width —
    // 48 chars on 80mm, 32 on 58mm (the old code printed 32-char separators
    // even on 80mm paper).
    const charsPerLine = width === '80mm' ? 48 : 32;
    const sep = '-'.repeat(charsPerLine);
    const dbl = '='.repeat(charsPerLine);
    // INV-INVOICE-PARITY-CONSUMER-PRICE-1: same setting as the HTML receipt
    // (printShowConsumerPriceOnReceipt), resolved by the caller; default OFF.
    const showConsumerPrice = options.showConsumerPrice === true;
    const bytes: number[] = [];

    const pushBytes = (...vals: number[]) => bytes.push(...vals);
    const pushText = (text: string) => {
      // Encode string to UTF-8
      const enc = new TextEncoder().encode(text);
      for (const b of enc) bytes.push(b);
    };
    const pushLine = (text = '') => {
      pushText(text);
      bytes.push(EscPosPrinterUtil.LF);
    };

    // 1. Initialize Printer (ESC @)
    pushBytes(0x1b, 0x40);

    // 2. Center Align (ESC a 1)
    pushBytes(0x1b, 0x61, 0x01);

    // Header: Company Name in Double-Height Bold
    pushBytes(0x1b, 0x45, 0x01); // Bold ON
    pushBytes(0x1d, 0x21, 0x11); // Double size
    pushLine(data.companyName || 'فاتورة مبيعات التوزيع');
    pushBytes(0x1d, 0x21, 0x00); // Normal size
    pushBytes(0x1b, 0x45, 0x00); // Bold OFF

    if (data.companyAddress) pushLine(data.companyAddress);
    if (data.companyPhone) pushLine(`هاتف: ${data.companyPhone}`);
    if (data.taxNumber) {
      pushLine(`الرقم الضريبي: ${data.taxNumber}`);
    }
    if (print.showWarehouse && data.warehouseName && data.warehouseName !== data.companyName) {
      pushLine(`المستودع: ${data.warehouseName}`);
    }
    if (print.showDocumentType) pushLine('فاتورة مبيعات');
    pushLine(sep);

    // 3. Invoice Metadata
    pushBytes(0x1b, 0x61, 0x00); // Left/Start align
    // Compressed pairs (INV-VAN-PRINT-SETTINGS-SECTION): invoice+date,
    // customer+rep, phone+vehicle; 58mm stacks a pair that overflows.
    for (const line of pairVanReceiptLines(
      print.showDocumentNumber ? `فاتورة #${data.invoiceNo}` : '',
      print.showDate ? `${data.dateStr}` : '',
      charsPerLine,
    ))
      pushLine(line);
    for (const line of pairVanReceiptLines(
      print.showCustomer
        ? `العميل: ${data.customerName}${data.customerCode ? ` (الكود: ${data.customerCode})` : ''}`
        : '',
      print.showCashier ? `المندوب: ${data.repName}` : '',
      charsPerLine,
    ))
      pushLine(line);
    for (const line of pairVanReceiptLines(
      print.showDeliveryCustomerDetails && data.customerPhone
        ? `هاتف: ${data.customerPhone}`
        : '',
      print.showRepVehicle && data.vehiclePlate
        ? `السيارة: ${data.vehiclePlate}`
        : '',
      charsPerLine,
    ))
      pushLine(line);
    if (print.showCustomerAddress && data.customerAddress)
      pushLine(`العنوان: ${data.customerAddress}`);
    pushLine(dbl);

    // 4. Table Header
    pushBytes(0x1b, 0x45, 0x01); // Bold
    pushLine('الصنف | الكمية السعر الإجمالي');
    pushBytes(0x1b, 0x45, 0x00); // Normal
    pushLine(sep);

    // 5. Items Lines — INV-VAN-RECEIPT-ONE-LINE-ITEM: exactly one
    // printed line per item (name ellipsizes, qty/price/total stay).
    for (const item of data.items) {
      pushLine(formatVanReceiptItemLine(item, charsPerLine, { showConsumerPrice }));
    }
    // INV-INVOICE-PARITY-ITEM-COUNT-1: item count + total quantity line.
    if (print.showItemCount || print.showPiecesCount)
      pushLine(
        [
          ...(print.showItemCount ? [`عدد الأصناف: ${data.items.length}`] : []),
          ...(print.showPiecesCount
            ? [`إجمالي الكمية: ${formatVanReceiptTotalQty(data.items)}`]
            : []),
        ].join(' | '),
      );
    pushLine(dbl);

    // 6. Summary Totals (Right Aligned)
    pushBytes(0x1b, 0x61, 0x02); // Right align
    if (print.showDiscountBreakdown && data.discount > 0) {
      pushLine(`الإجمالي قبل الخصم: ${data.subtotal.toFixed(2)} ج.م`);
      pushLine(`خصم / وفر العروض: ${data.discount.toFixed(2)} ج.م`);
    }

    pushBytes(0x1b, 0x45, 0x01); // Bold
    pushBytes(0x1d, 0x21, 0x01); // Double height
    pushLine(`صافي الفاتورة: ${data.total.toFixed(2)} ج.م`);
    pushBytes(0x1d, 0x21, 0x00); // Normal
    pushBytes(0x1b, 0x45, 0x00);
    // INV-INVOICE-PARITY-NET-TOTAL-1: ESC/POS has no drawn box — the net
    // total is framed by full-width '=' lines above (after the items) and
    // below, in double-height bold. That is the byte equivalent of the
    // boxed NET TOTAL on the HTML receipt.
    pushLine(dbl);

    const paymentLabel = data.paymentMethod === 'cash' ? 'نقداً (كاش)' : data.paymentMethod === 'credit' ? 'آجل' : 'شبكة / بطاقة';
    for (const line of pairVanReceiptLines(
      print.showPaymentMethod ? `طريقة الدفع: ${paymentLabel}` : '',
      print.showPaymentBreakdown && data.remainingBalance != null && data.remainingBalance > 0
        ? `المتبقي: ${data.remainingBalance.toFixed(2)} ج.م`
        : '',
      charsPerLine,
    ))
      pushLine(line);

    // INV-INVOICE-PARITY-BALANCE-BLOCK-1: same four-line block as the HTML
    // receipt, derived by the same pure helper (customerTotalBalance is the
    // PRE-SALE balance). Hidden when no balance is known; invoice CODE128
    // barcode is emitted in footer section 7 (GS k 73).
    const balance = deriveVanSaleBalanceBlock(data);
    if (balance && print.showCustomerBalance) {
      pushLine('كشف حساب العميل:');
      for (const line of pairVanReceiptLines(
        `رصيد سابق: ${balance.previous.toFixed(2)}`,
        `فاتورة حالية: ${balance.currentInvoice.toFixed(2)} ج.م`,
        charsPerLine,
      ))
        pushLine(line);
      pushBytes(0x1b, 0x45, 0x01); // Bold
      for (const line of pairVanReceiptLines(
        `المدفوع: ${balance.paid.toFixed(2)}`,
        `الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ج.م`,
        charsPerLine,
      ))
        pushLine(line);
      const offlineReviewLine = vanOfflineBalanceReviewLine(data);
      if (offlineReviewLine) pushLine(offlineReviewLine);
      pushBytes(0x1b, 0x45, 0x00);
    }

    // 7. Footer + Invoice Barcode (Wave 3 #20)
    pushBytes(0x1b, 0x61, 0x01); // Center
    const rawBarcodeText = String(data.invoiceNo || '')
      .trim()
      .split('')
      .filter((ch) => {
        const code = ch.charCodeAt(0);
        return code >= 0x20 && code <= 0x7e;
      })
      .join('');
    if (print.showInvoiceBarcode && rawBarcodeText.length > 0 && rawBarcodeText.length <= 48) {
      pushLine(sep);
      pushBytes(0x1d, 0x48, 0x02); // GS H 2: HRI human-readable below barcode
      pushBytes(0x1d, 0x68, 50);   // GS h 50: height 50 dots
      pushBytes(0x1d, 0x77, 0x02); // GS w 2: module width 2
      // GS k 73 <n> {B <data>: Code128 Subset B
      const payloadBytes = [0x7b, 0x42, ...Array.from(rawBarcodeText).map((c) => c.charCodeAt(0))];
      pushBytes(0x1d, 0x6b, 73, payloadBytes.length, ...payloadBytes);
      pushBytes(EscPosPrinterUtil.LF);
    }
    pushLine(sep);
    for (const line of print.transferLines) pushLine(line);
    if (print.showFooter) pushLine(print.footerText || 'شكراً لتعاملكم معنا');
    pushLine('منظومة زد لإدارة التوزيع والجملة');

    // Feed lines & Cut paper
    pushBytes(EscPosPrinterUtil.LF, EscPosPrinterUtil.LF, EscPosPrinterUtil.LF);
    pushBytes(0x1d, 0x56, 0x42, 0x00); // GS V B 0 (Partial Cut)

    return new Uint8Array(bytes);
  }

  /**
   * Raster bytes for Web Bluetooth: Canvas render (576 dots at 80mm,
   * 384 at 58mm) -> 1-bit GS v 0. Throws when Canvas is unavailable so
   * the caller can fall back to text bytes.
   */
  static async generateReceiptRasterBytes(
    data: VanSaleReceiptData,
    width: BluetoothPrinterWidth = '80mm',
    options: { showConsumerPrice?: boolean; print?: VanReceiptPrintOptions } = {},
  ): Promise<Uint8Array> {
    const [{ buildReceiptPrintLines }, { renderReceiptLinesToCanvas }] = await Promise.all([
      import('./native-printer.util'),
      import('./ios-thermal-share.util'),
    ]);
    const lines = buildReceiptPrintLines(data, width, options);
    const canvas = await renderReceiptLinesToCanvas(lines, width === '58mm' ? 58 : 80);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas-2d-unavailable');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return pixelsToRasterBytes(canvas.width, canvas.height, img.data);
  }

  /**
   * Connects via Web Bluetooth API to portable belt printer and dispatches raw bytes.
   * Neon guidance merged 2026-12-24: acceptAllDevices primary (filters hide
   * Chinese printers that do not advertise a service UUID), dynamic
   * service/characteristic discovery with known-write priority, session
   * device singleton (Bluefy has no getDevices), 5s connect timeout with
   * picker fallback, print mutex, per-write timeout, ACK pacing.
   */
  static async printViaBluetooth(
    receiptBytes: Uint8Array,
    options: { forcePicker?: boolean } = {},
  ): Promise<{ ok: boolean; message: string }> {
    if (typeof navigator === 'undefined' || !(navigator as any).bluetooth) {
      throw new Error('المتصفح أو الجهاز الحالي لا يدعم تقنية Web Bluetooth. يرجى تفعيل البلوتوث واستخدام متصفح Chrome/Edge.');
    }
    if (webBluetoothPrintInFlight) {
      return { ok: false, message: 'الطباعة شغالة بالفعل، استنى لما تخلص' };
    }
    webBluetoothPrintInFlight = true;
    try {
      return await EscPosPrinterUtil.printViaBluetoothLocked(receiptBytes, options);
    } finally {
      webBluetoothPrintInFlight = false;
    }
  }

  private static async printViaBluetoothLocked(
    receiptBytes: Uint8Array,
    options: { forcePicker?: boolean },
  ): Promise<{ ok: boolean; message: string }> {
    const bluetooth = (navigator as any).bluetooth;
    const serviceUuids = WEB_BLUETOOTH_SERVICE_UUIDS;
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const withTimeout = async <T,>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<T>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(message)), ms);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const writeToDevice = async (device: any): Promise<void> => {
      const server: any = await withTimeout(
        device.gatt.connect(),
        5000,
        'انتهت مهلة الاتصال بالطابعة (5 ثواني) — تأكد إنها شغالة وقريبة',
      );
      // Dynamic discovery: every primary service, every characteristic.
      let characteristics: any[] = [];
      try {
        for (const svc of await server.getPrimaryServices()) {
          characteristics.push(...(await svc.getCharacteristics().catch(() => [])));
        }
      } catch { /* fall through to known-service probe below */ }
      if (characteristics.length === 0) {
        for (const uuid of serviceUuids) {
          try {
            const svc = await server.getPrimaryService(uuid);
            if (svc) {
              characteristics = await svc.getCharacteristics();
              break;
            }
          } catch { /* try next */ }
        }
      }
      const writable = characteristics.filter(
        (c: any) => c.properties.write || c.properties.writeWithoutResponse,
      );
      const writeChar =
        WEB_BLUETOOTH_WRITE_CHARACTERISTIC_UUIDS
          .map((uuid) => writable.find((c: any) => String(c.uuid).toLowerCase() === uuid))
          .find(Boolean) || writable[0];
      if (!writeChar) throw new Error('طابعة البلوتوث لا تسمح بأوامر الإرسال المباشرة.');
      // Prefer writeValueWithResponse (ACK flow control); WithoutResponse
      // only when that is all the characteristic offers, paced 20ms/chunk.
      const useWithResponse =
        writeChar.properties.write && typeof writeChar.writeValueWithResponse === 'function';
      const writeChunk = async (chunk: Uint8Array): Promise<void> => {
        const write = useWithResponse
          ? writeChar.writeValueWithResponse(chunk)
          : writeChar.properties.writeWithoutResponse &&
              typeof writeChar.writeValueWithoutResponse === 'function'
            ? writeChar.writeValueWithoutResponse(chunk)
            : writeChar.writeValue(chunk);
        await withTimeout(write, 3500, 'انتهت مهلة إرسال البيانات للطابعة — جرّب تاني');
      };
      // Segment by GS v 0 band headers so bands pace 40ms apart; inside a
      // band, 100-byte chunks (20 on failure).
      const segments: Array<[number, number]> = [];
      let segStart = 0;
      for (let i = 0; i + 8 <= receiptBytes.length; i++) {
        if (
          receiptBytes[i] === 0x1d && receiptBytes[i + 1] === 0x76 &&
          receiptBytes[i + 2] === 0x30 && i > segStart
        ) {
          segments.push([segStart, i]);
          segStart = i;
        }
      }
      segments.push([segStart, receiptBytes.length]);
      for (let sIdx = 0; sIdx < segments.length; sIdx++) {
        const [from, to] = segments[sIdx];
        let chunkSize = WEB_BLUETOOTH_CHUNK_BYTES;
        for (let i = from; i < to;) {
          const chunk = receiptBytes.slice(i, Math.min(i + chunkSize, to));
          try {
            await writeChunk(chunk);
            i += chunk.length;
          } catch (err) {
            if (chunkSize <= WEB_BLUETOOTH_FALLBACK_CHUNK_BYTES) throw err;
            chunkSize = WEB_BLUETOOTH_FALLBACK_CHUNK_BYTES;
            continue;
          }
          if (!useWithResponse && i < to) await delay(20);
        }
        if (sIdx < segments.length - 1) await delay(40);
      }
    };

    const printAndRemember = async (device: any) => {
      await writeToDevice(device);
      webBluetoothSessionDevice = device;
      saveWebBluetoothPrinter(device);
      return { ok: true, message: 'تم إرسال الفاتورة للطابعة الحرارية بنجاح' };
    };

    if (!options.forcePicker) {
      // Session singleton first (Bluefy: no getDevices), then Chrome grants.
      if (webBluetoothSessionDevice) {
        try {
          return await printAndRemember(webBluetoothSessionDevice);
        } catch {
          webBluetoothSessionDevice = null; // stale — fall through to picker
        }
      }
      if (typeof bluetooth.getDevices === 'function') {
        try {
          const granted: any[] = await bluetooth.getDevices();
          const saved = resolveSavedWebBluetoothPrinter();
          const remembered =
            granted.find((d) => saved?.id && d.id === saved.id) ||
            granted.find((d) => saved?.name && d.name === saved.name) ||
            granted[0];
          if (remembered) return await printAndRemember(remembered);
        } catch {
          // Granted device unreachable — fall through to the picker.
        }
      }
    }

    try {
      const device = await bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: serviceUuids,
      });
      return await printAndRemember(device);
    } catch (err: any) {
      if (err.name === 'NotFoundError') {
        return { ok: false, message: 'تم إلغاء اختيار الطابعة' };
      }
      throw err;
    }
  }

  /**
   * Browser silent iframe fallback print
   */
  static printViaBrowserThermal(data: VanSaleReceiptData) {
    const width = resolveThermalPrinterWidth();
    const print = resolveVanReceiptPrintOptions();

    const itemsHtml = data.items
      .map(
        (it) => `
        <div style="display:flex; justify-content:space-between; margin-bottom: 2px;">
          <span>${escapeHtml(it.name)} ${it.isBonus ? '<b style="color:green;">[بونص]</b>' : ''}</span>
          <span>${it.isBonus ? '0.00' : it.lineTotal.toFixed(2)} ج.م</span>
        </div>
        <div style="font-size: 10px; color: #64748b; margin-bottom: 5px;">
          ${escapeHtml(it.qty)} ${escapeHtml(it.unitName || '')} × ${it.isBonus ? '0.00' : it.unitPrice.toFixed(2)}
        </div>
      `,
      )
      .join('');

    openSafePrintDocument(`
      <!DOCTYPE html>
      <html dir="rtl">
      <head>
        <title>فاتورة ${escapeHtml(data.invoiceNo)}</title>
        <style>
          @page { size: ${escapeHtml(width)} auto; margin: 0; }
          body { font-family: system-ui, sans-serif; font-size: 11px; margin: 6px; padding: 0; color: #000; }
          .center { text-align: center; }
          .bold { font-weight: bold; }
          .divider { border-top: 1px dashed #000; margin: 6px 0; }
        </style>
      </head>
      <body>
        ${data.logoData ? `<div class="center"><img src="${escapeHtml(data.logoData)}" alt="" style="max-width:120px;max-height:64px;object-fit:contain;" /></div>` : ''}
        <div class="center bold" style="font-size: 14px;">${escapeHtml(data.companyName || 'فاتورة مبيعات التوزيع')}</div>
        ${data.companyAddress ? `<div class="center" style="font-size: 10px;">${escapeHtml(data.companyAddress)}</div>` : ''}
        ${data.companyPhone ? `<div class="center" style="font-size: 10px;">هاتف: ${escapeHtml(data.companyPhone)}</div>` : ''}
        ${data.taxNumber ? `<div class="center" style="font-size: 10px;">الرقم الضريبي: ${escapeHtml(data.taxNumber)}</div>` : ''}
        ${print.showWarehouse && data.warehouseName && data.warehouseName !== data.companyName ? `<div class="center" style="font-size: 9px;">المستودع: ${escapeHtml(data.warehouseName)}</div>` : ''}
        <div class="divider"></div>
        <div style="display:flex; justify-content:space-between; gap:6px;">
          ${print.showDocumentNumber ? `<span>رقم الفاتورة: <b>${escapeHtml(data.invoiceNo)}</b></span>` : '<span></span>'}
          ${print.showDate ? `<span>التاريخ: ${escapeHtml(data.dateStr)}</span>` : ''}
        </div>
        <div style="display:flex; justify-content:space-between; gap:6px;">
          ${print.showCustomer ? `<span>العميل: <b>${escapeHtml(data.customerName)}</b>${data.customerCode ? ` (الكود: ${escapeHtml(data.customerCode)})` : ''}</span>` : '<span></span>'}
          ${print.showCashier ? `<span>المندوب: ${escapeHtml(data.repName)}</span>` : ''}
        </div>
        ${print.showRepVehicle && data.vehiclePlate ? `<div>السيارة: ${escapeHtml(data.vehiclePlate)}</div>` : ''}
        <div class="divider"></div>
        ${itemsHtml}
        <div class="divider"></div>
        <div style="display:flex; justify-content:space-between;">
          <span>صافي الفاتورة:</span>
          <span class="bold" style="font-size: 13px;">${data.total.toFixed(2)} ج.م</span>
        </div>
        ${print.showPaymentMethod || (print.showPaymentBreakdown && data.remainingBalance != null) ? `
        <div style="display:flex; justify-content:space-between; gap:6px; font-size: 10px;">
          ${print.showPaymentMethod ? `<span>طريقة الدفع: ${data.paymentMethod === 'cash' ? 'نقداً (كاش)' : 'آجل'}</span>` : '<span></span>'}
          ${print.showPaymentBreakdown && data.remainingBalance != null ? `<span style="color: #b91c1c;">المتبقي: ${data.remainingBalance.toFixed(2)} ج.م</span>` : ''}
        </div>` : ''}
        ${vanOfflineBalanceReviewLine(data) ? `<div class="center bold" style="font-size: 10px;">${escapeHtml(vanOfflineBalanceReviewLine(data) as string)}</div>` : ''}
        <div class="divider"></div>
        <div class="center" style="font-size: 10px;">شكراً لتعاملكم معنا<br/>منظومة زد لإدارة التوزيع</div>
        <script>
          window.onload = function() { window.print(); window.close(); };
        </script>
      </body>
      </html>
    `, { windowFeatures: 'width=380,height=600' });
  }
}
