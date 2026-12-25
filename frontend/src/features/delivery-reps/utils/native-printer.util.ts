/**
 * Native Bluetooth printer wrapper for the dedicated Van Rep APK.
 *
 * INV-VANREP-PRINTER-BRIDGE-1: inside the Android WebView there is no
 * navigator.bluetooth. The APK exposes window.VanPrinter (a
 * JavascriptInterface backed by VanPrinterBridge.java). This module is
 * the only web-side caller of that bridge; when it is absent (real
 * browser) every function degrades to "not available" and the caller
 * keeps the existing Web Bluetooth path.
 *
 * Remembered per device (same localStorage pattern as the paper width):
 * transport (auto/classic/ble), Arabic method (raster/codepage) and the
 * last connected printer address. Defaults: transport auto, method
 * raster (Arabic-safe on any ESC/POS printer), width 80mm.
 */

import type {
  BluetoothPrinterWidth,
  VanSaleReceiptData,
} from './escpos-printer.util';
import {
  buildVanSalePosDocument,
  formatVanReceiptDateTime,
  resolveVanReceiptIdentity,
  vanSaleReceiptFromEscPosData,
  type VanReceiptPrintOptions,
} from './van-sales-receipt.utils';
import { buildReceiptLinesFromPosModel } from '@/lib/pos-printing/model-lines';
import type { PosReceiptDocumentModel } from '@/lib/pos-printing/template-document';
import { mapPrinterError } from './printer-error.util';

export type NativePrinterTransport = 'auto' | 'classic' | 'ble';
export type NativeArabicMethod = 'raster' | 'codepage';

export interface ReceiptPrintLine {
  text: string;
  /** Tenant logo (settings logoData); image renderers draw it, text renderers skip it. */
  imageData?: string;
  bold?: boolean;
  align?: 'center' | 'right' | 'left';
  size?: 'small' | 'normal' | 'large';
  /** INV-VAN-RECEIPT-ONE-LINE-ITEM: shrink to fit, never wrap (iOS PNG). */
  noWrap?: boolean;
}

export interface NativePrinterInfo {
  name: string;
  address: string;
  transport: 'classic' | 'ble';
  rssi?: number;
}

export interface NativePrinterResult {
  ok: boolean;
  error?: string;
  transport?: string;
  method?: string;
  bytes?: number;
  address?: string;
  name?: string;
}

export const NATIVE_PRINTER_TRANSPORT_KEY = 'zs_van_native_printer_transport';
export const NATIVE_PRINTER_METHOD_KEY = 'zs_van_native_printer_method';
export const NATIVE_PRINTER_ADDRESS_KEY = 'zs_van_native_printer_address';

export const DEFAULT_NATIVE_PRINTER_TRANSPORT: NativePrinterTransport = 'auto';
export const DEFAULT_NATIVE_ARABIC_METHOD: NativeArabicMethod = 'raster';

interface VanPrinterBridgeShape {
  isVanRepOnly?: () => boolean;
  getStatus: () => string;
  listBondedPrinters: () => string;
  startBleScan: () => string;
  getBleScanResults: () => string;
  connect: (address: string, transport: string) => string;
  disconnect: () => string;
  printEscPos: (base64: string) => string;
  printReceiptLines: (
    linesJson: string,
    widthMm: string,
    method: string,
  ) => string;
}

function getBridge(): VanPrinterBridgeShape | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { VanPrinter?: VanPrinterBridgeShape })
    .VanPrinter;
  return bridge && typeof bridge.printReceiptLines === 'function'
    ? bridge
    : null;
}

export function hasNativeVanPrinter(): boolean {
  return getBridge() !== null;
}

function parseResult(raw: string): NativePrinterResult {
  try {
    const parsed = JSON.parse(raw) as NativePrinterResult;
    const { ok, ...rest } = parsed;
    return {
      ...rest,
      ok: ok === true,
      error: rest.error ? mapPrinterError(rest.error) : rest.error,
    };
  } catch {
    return { ok: false, error: 'bad-bridge-response' };
  }
}

function readStored(key: string): string | null {
  try {
    return typeof localStorage === 'undefined'
      ? null
      : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors.
  }
}

export function resolveNativePrinterTransport(): NativePrinterTransport {
  const raw = readStored(NATIVE_PRINTER_TRANSPORT_KEY);
  return raw === 'classic' || raw === 'ble' || raw === 'auto'
    ? raw
    : DEFAULT_NATIVE_PRINTER_TRANSPORT;
}

export function saveNativePrinterTransport(
  transport: NativePrinterTransport,
): void {
  writeStored(NATIVE_PRINTER_TRANSPORT_KEY, transport);
}

export function resolveNativeArabicMethod(): NativeArabicMethod {
  const raw = readStored(NATIVE_PRINTER_METHOD_KEY);
  return raw === 'codepage' ? 'codepage' : DEFAULT_NATIVE_ARABIC_METHOD;
}

export function saveNativeArabicMethod(method: NativeArabicMethod): void {
  writeStored(NATIVE_PRINTER_METHOD_KEY, method);
}

export function resolveNativePrinterAddress(): string | null {
  return readStored(NATIVE_PRINTER_ADDRESS_KEY);
}

export function saveNativePrinterAddress(address: string): void {
  writeStored(NATIVE_PRINTER_ADDRESS_KEY, address);
}

export function getNativePrinterStatus(): NativePrinterResult & {
  connected?: boolean;
} {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  try {
    const parsed = JSON.parse(bridge.getStatus()) as {
      ok: boolean;
      connected?: boolean;
      transport?: string;
      address?: string;
      name?: string;
      lastError?: string;
    };
    return {
      ok: parsed.ok === true,
      connected: parsed.connected === true,
      transport: parsed.transport,
      address: parsed.address,
      name: parsed.name,
      error: parsed.lastError ? mapPrinterError(parsed.lastError) : undefined,
    };
  } catch {
    return { ok: false, error: 'bad-bridge-response' };
  }
}

export function listNativeBondedPrinters(): NativePrinterInfo[] {
  const bridge = getBridge();
  if (!bridge) return [];
  try {
    const parsed = JSON.parse(bridge.listBondedPrinters()) as {
      ok: boolean;
      printers?: NativePrinterInfo[];
    };
    return parsed.ok === true && Array.isArray(parsed.printers)
      ? parsed.printers
      : [];
  } catch {
    return [];
  }
}

export function startNativeBleScan(): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  return parseResult(bridge.startBleScan());
}

export function listNativeBleScanResults(): NativePrinterInfo[] {
  const bridge = getBridge();
  if (!bridge) return [];
  try {
    const parsed = JSON.parse(bridge.getBleScanResults()) as {
      ok: boolean;
      printers?: NativePrinterInfo[];
    };
    return parsed.ok === true && Array.isArray(parsed.printers)
      ? parsed.printers
      : [];
  } catch {
    return [];
  }
}

export function connectNativePrinter(
  address: string,
  transport: NativePrinterTransport = 'auto',
): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const result = parseResult(bridge.connect(address, transport));
  if (result.ok) saveNativePrinterAddress(address);
  return result;
}

export function disconnectNativePrinter(): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  return parseResult(bridge.disconnect());
}

/**
 * Encodes an arbitrary Uint8Array into ONE valid RFC 4648 Base64 string.
 * Never call btoa() per 0x8000 chunk: 32768 % 3 === 2 inserts mid-stream
 * '=' padding that Android Base64.decode rejects on every receipt > 32KB.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const sliceSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += sliceSize) {
    const end = Math.min(i + sliceSize, bytes.length);
    let part = '';
    for (let j = i; j < end; j += 1) {
      part += String.fromCharCode(bytes[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

function ensureNativeConnected(): NativePrinterResult | null {
  const status = getNativePrinterStatus();
  if (status.connected) return null;
  const address = resolveNativePrinterAddress();
  if (!address) return { ok: false, error: 'printer-not-connected' };
  const connected = connectNativePrinter(address, resolveNativePrinterTransport());
  return connected.ok ? null : connected;
}

/** Send already-generated ESC/POS bytes through the native transport. */
export function printEscPosNative(bytes: Uint8Array): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const connErr = ensureNativeConnected();
  if (connErr) return connErr;
  return parseResult(bridge.printEscPos(uint8ArrayToBase64(bytes)));
}

/**
 * Structured receipt lines projected directly from the ONE unified POS
 * Cashier document model (buildVanSalePosDocument -> buildReceiptDocument).
 * Zero duplicated van section engine and zero '====' legacy rules.
 */
export function buildReceiptPrintLines(
  data: VanSaleReceiptData,
  width: BluetoothPrinterWidth = '80mm',
  options: { showConsumerPrice?: boolean; print?: VanReceiptPrintOptions } = {},
): ReceiptPrintLine[] {
  const adapted = vanSaleReceiptFromEscPosData(data);
  const { document } = buildVanSalePosDocument(adapted.receipt, {
    identity: adapted.identity,
    print: options.print,
    showConsumerPrice: options.showConsumerPrice,
    dateTextOverride: adapted.dateTextOverride,
  });
  return buildReceiptLinesFromPosModel(document.model, width);
}

/**
 * INV-VAN-RECEIPT-UNIFIED-POS-MODEL: primary Android Native APK print path.
 * In raster mode (default) renders the canonical PosReceiptDocumentModel
 * with the POS Cashier layout (`boxed` card frames, black inverted item
 * table header, barcode, balance box) via shared Canvas -> GS v 0 bytes ->
 * `window.VanPrinter.printEscPos` (works immediately on existing APKs).
 * In `codepage` mode or when Canvas is unavailable, falls back to the same
 * model's line projection via `printReceiptLines`.
 */
export async function printPosModelNative(
  model: PosReceiptDocumentModel,
  width: BluetoothPrinterWidth = '80mm',
): Promise<NativePrinterResult> {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const connErr = ensureNativeConnected();
  if (connErr) return connErr;

  const method = resolveNativeArabicMethod();
  if (method === 'raster' && typeof bridge.printEscPos === 'function') {
    try {
      const {
        EscPosPrinterUtil,
        RASTER_BAND_ROWS,
        RASTER_CONTINUOUS_BAND_ROWS,
      } = await import('./escpos-printer.util');
      const liveStatus = getNativePrinterStatus();
      const isClassicSpp = liveStatus.transport === 'classic';
      // Smooth USB-like Android Classic SPP (INV-VAN-SMOOTH-SPP-AND-BLUEFY-SPEED):
      // skip the Bluefy-only 3.5KB zero preamble, stream continuous 255-row
      // GS v 0 bands (yH=0 firmware-safe on Xprinter even for 25-30+ item
      // invoices), and avoid mid-receipt ESC J motor stop/starts on SPP.
      const bytes = await EscPosPrinterUtil.generatePosModelRasterBytes(model, width, {
        includePreamble: !isClassicSpp,
        skipWhiteRows: !isClassicSpp,
        bandRows: isClassicSpp ? RASTER_CONTINUOUS_BAND_ROWS : RASTER_BAND_ROWS,
      });
      const res = parseResult(bridge.printEscPos(uint8ArrayToBase64(bytes)));
      return { ...res, method: 'raster' };
    } catch {
      // Canvas unavailable (e.g. headless test/WebView) — fall through to lines from same model.
    }
  }
  return printReceiptLinesNative(buildReceiptLinesFromPosModel(model, width), width);
}

/**
 * Print a sale receipt through the native bridge using the remembered
 * Arabic method (raster by default). Reconnects to the remembered
 * printer first when the bridge reports no connection.
 */
export function printVanSaleReceiptNative(
  data: VanSaleReceiptData,
  width: BluetoothPrinterWidth = '80mm',
  options: { showConsumerPrice?: boolean; print?: VanReceiptPrintOptions } = {},
): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const connErr = ensureNativeConnected();
  if (connErr) return connErr;
  return printReceiptLinesNative(buildReceiptPrintLines(data, width, options), width);
}

/** Send ready print lines to the APK native printer bridge. */
export function printReceiptLinesNative(
  lines: ReceiptPrintLine[],
  width: BluetoothPrinterWidth = '80mm',
): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const connErr = ensureNativeConnected();
  if (connErr) return connErr;
  const method = resolveNativeArabicMethod();
  return parseResult(
    bridge.printReceiptLines(
      JSON.stringify(lines.map(({ imageData: _imageData, ...line }) => line)),
      width,
      method,
    ),
  );
}

/** A fixed sample receipt for the "طباعة تجريبية" (test print) button. */
export function buildTestReceiptLines(
  width: BluetoothPrinterWidth = '80mm',
): ReceiptPrintLine[] {
  return buildReceiptPrintLines(
    {
      companyName: 'فاتورة تجريبية — طابعة المندوب',
      invoiceNo: 'TEST-0001',
      repName: 'مندوب تجريبي',
      customerName: 'عميل تجريبي',
      dateStr: formatVanReceiptDateTime().dateTimeStr,
      items: [
        { name: 'شاي العروسة 250جم', qty: 1, unitName: 'علبة', unitPrice: 50, lineTotal: 50 },
        { name: 'سكر أبيض 1كجم', qty: 2, unitName: 'كيس', unitPrice: 200, lineTotal: 400 },
      ],
      subtotal: 450,
      discount: 0,
      total: 450,
      paymentMethod: 'cash',
    },
    width,
  );
}

export async function printTestPosModelNative(
  width: BluetoothPrinterWidth = '80mm',
): Promise<NativePrinterResult> {
  const identity = resolveVanReceiptIdentity();
  const { document } = buildVanSalePosDocument(
    {
      docNo: 'TEST-0001',
      total: 450,
      subtotal: 450,
      discount: 0,
      paymentMethod: 'cash',
      paidAmount: 450,
      customerName: 'عميل تجريبي',
      repName: 'مندوب تجريبي',
      items: [
        { productId: 1, name: 'شاي العروسة 250جم', qty: 1, unitName: 'علبة', unitPrice: 50, lineTotal: 50 },
        { productId: 2, name: 'سكر أبيض 1كجم', qty: 2, unitName: 'كيس', unitPrice: 200, lineTotal: 400 },
      ],
    },
    { identity },
  );
  return printPosModelNative(document.model, width);
}

export function printTestReceiptNative(
  width: BluetoothPrinterWidth = '80mm',
): NativePrinterResult {
  return printReceiptLinesNative(buildTestReceiptLines(width), width);
}
