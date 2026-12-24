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
  buildVanReceiptSectionLines,
  formatVanReceiptDateTime,
  resolveVanReceiptPrintOptions,
  type VanReceiptPrintOptions,
} from './van-sales-receipt.utils';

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
    return { ...rest, ok: ok === true };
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
      error: parsed.lastError || undefined,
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

/** Send already-generated ESC/POS bytes through the native transport. */
export function printEscPosNative(bytes: Uint8Array): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  let base64 = '';
  // btoa works on binary strings; chunk to avoid stack limits on long receipts.
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    base64 += btoa(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  }
  return parseResult(bridge.printEscPos(base64));
}

/**
 * Structured receipt lines mirroring EscPosPrinterUtil.generateReceiptBytes
 * (same header, items, totals, balance block, footer) so the native
 * raster/codepage renderers print exactly the same receipt content as
 * the Web Bluetooth path — only the Arabic rendering differs.
 */
export function buildReceiptPrintLines(
  data: VanSaleReceiptData,
  width: BluetoothPrinterWidth = '80mm',
  options: { showConsumerPrice?: boolean; print?: VanReceiptPrintOptions } = {},
): ReceiptPrintLine[] {
  const print = options.print ?? resolveVanReceiptPrintOptions();
  const charsPerLine = width === '80mm' ? 48 : 32;
  const ultra = print.theme === 'ultra-compact';
  const boxed = print.theme === 'boxed';
  // INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH: rules fit printable width.
  const ruleChars = width === '80mm' ? 36 : 24;
  const sep = '-'.repeat(ruleChars);
  const dbl = '='.repeat(ruleChars);
  const lines: ReceiptPrintLine[] = [];
  const push = (text: string, extra: Partial<ReceiptPrintLine> = {}) =>
    lines.push({ text, align: 'right', ...extra });
  const rule = (line: string) => { if (!ultra) push(line, { align: 'center' }); };
  // INV-VAN-RECEIPT-POS-TEMPLATE: content/order/labels come from the
  // one shared section model (same as ESC/POS bytes and the
  // POS-template HTML); this adapter only adds raster styling.
  const sections = buildVanReceiptSectionLines(data, print, charsPerLine, options.showConsumerPrice === true);

  if (data.logoData)
    push('', { align: 'center', imageData: data.logoData });
  if (boxed) rule(dbl);
  sections.header.forEach((line, index) =>
    push(line, index === 0
      ? { bold: true, align: 'center', size: 'normal', noWrap: true }
      : { align: 'center', size: 'small', noWrap: true }),
  );
  if (boxed) rule(dbl);
  for (const line of sections.meta) push(line, { size: 'small', noWrap: true });
  if (boxed) rule(dbl); else rule(sep);
  rule(dbl);
  push(sections.itemHeader, { bold: true });
  rule(sep);
  for (const line of sections.items) push(line, { noWrap: true });
  for (const line of sections.count) push(line);
  rule(dbl);
  for (const line of sections.discount) push(line);
  for (const line of sections.savings) push(line, { bold: true, align: 'center' });
  push(sections.netTotal, { bold: true, size: ultra ? 'normal' : 'large' });
  rule(dbl);
  for (const line of sections.payment) push(line);
  sections.paymentBreakdown.forEach((line, index) =>
    push(line, index === 0 ? { bold: true, align: 'center', size: 'small' } : { size: 'small', noWrap: true }),
  );
  for (const line of sections.balance) push(line, { size: 'small' });
  for (const line of sections.balanceBold) push(line, { bold: true });
  rule(sep);
  for (const line of sections.transfer) push(line, { bold: true, align: 'center' });
  for (const line of sections.footer) push(line, { align: 'center' });
  push(sections.branding, { align: 'center', size: 'small' });
  return lines;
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
  const status = getNativePrinterStatus();
  if (!status.connected) {
    const address = resolveNativePrinterAddress();
    if (!address) return { ok: false, error: 'printer-not-connected' };
    const connected = connectNativePrinter(
      address,
      resolveNativePrinterTransport(),
    );
    if (!connected.ok) return connected;
  }
  return printReceiptLinesNative(buildReceiptPrintLines(data, width, options), width);
}

/** Send ready print lines to the APK native printer bridge. */
export function printReceiptLinesNative(
  lines: ReceiptPrintLine[],
  width: BluetoothPrinterWidth = '80mm',
): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const status = getNativePrinterStatus();
  if (!status.connected) {
    const address = resolveNativePrinterAddress();
    if (!address) return { ok: false, error: 'printer-not-connected' };
    const connected = connectNativePrinter(address, resolveNativePrinterTransport());
    if (!connected.ok) return connected;
  }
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
        { name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, lineTotal: 50 },
        { name: 'سكر أبيض 1كجم', qty: 2, unitPrice: 200, lineTotal: 400 },
      ],
      subtotal: 450,
      discount: 0,
      total: 450,
      paymentMethod: 'cash',
    },
    width,
  );
}

export function printTestReceiptNative(
  width: BluetoothPrinterWidth = '80mm',
): NativePrinterResult {
  const bridge = getBridge();
  if (!bridge) return { ok: false, error: 'native-bridge-absent' };
  const status = getNativePrinterStatus();
  if (!status.connected) {
    const address = resolveNativePrinterAddress();
    if (!address) return { ok: false, error: 'printer-not-connected' };
    const connected = connectNativePrinter(
      address,
      resolveNativePrinterTransport(),
    );
    if (!connected.ok) return connected;
  }
  const lines = buildTestReceiptLines(width);
  const method = resolveNativeArabicMethod();
  return parseResult(
    bridge.printReceiptLines(
      JSON.stringify(lines.map(({ imageData: _imageData, ...line }) => line)),
      width,
      method,
    ),
  );
}
