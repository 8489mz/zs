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
  deriveVanSaleBalanceBlock,
  formatVanReceiptDateTime,
  formatVanReceiptItemLine,
  formatVanReceiptTotalQty,
  pairVanReceiptLines,
  resolveVanReceiptPrintOptions,
  vanOfflineBalanceReviewLine,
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
  // INV-VAN-RECEIPT-THEME: ultra-compact drops separator lines and large
  // sizes; boxed frames sections with full-width '=' rules; classic plain.
  const ultra = print.theme === 'ultra-compact';
  const boxed = print.theme === 'boxed';
  // INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH: the native raster renderer
  // wraps text at ~38 chars on 80mm, so a 48-char rule broke onto a
  // second line (owner Android photo). Rules stay inside the
  // printable width: 36 chars on 80mm, 24 on 58mm, never wrapping.
  const ruleChars = width === '80mm' ? 36 : 24;
  const sep = '-'.repeat(ruleChars);
  const dbl = '='.repeat(ruleChars);
  const showConsumerPrice = options.showConsumerPrice === true;
  const lines: ReceiptPrintLine[] = [];
  const push = (text: string, extra: Partial<ReceiptPrintLine> = {}) =>
    lines.push({ text, align: 'right', ...extra });
  const rule = (line: string) => { if (!ultra) push(line, { align: 'center' }); };

  if (data.logoData)
    push('', { align: 'center', imageData: data.logoData });
  if (boxed) rule(dbl);
  push(data.companyName || 'فاتورة مبيعات التوزيع', {
    bold: true,
    align: 'center',
    size: ultra ? 'normal' : 'large',
  });
  if (data.companyAddress) push(data.companyAddress, { align: 'center' });
  if (data.companyPhone)
    push(`هاتف: ${data.companyPhone}`, { align: 'center' });
  if (data.taxNumber)
    push(`الرقم الضريبي: ${data.taxNumber}`, { align: 'center' });
  if (print.showWarehouse && data.warehouseName && data.warehouseName !== data.companyName)
    push(`المستودع: ${data.warehouseName}`, { align: 'center' });
  // INV-VAN-RECEIPT-POS-LOOK-PARITY: cashier label/value meta rows for
  // boxed/classic; ultra-compact keeps compressed paired rows.
  if (ultra) {
    if (print.showDocumentType)
      push('فاتورة مبيعات', { bold: true, align: 'center' });
    rule(sep);
    // Compressed pairs (INV-VAN-PRINT-SETTINGS-SECTION): invoice+date,
    // customer+rep, phone+vehicle; 58mm stacks a pair that overflows.
    for (const line of pairVanReceiptLines(
      print.showDocumentNumber ? `فاتورة #${data.invoiceNo}` : '',
      print.showDate ? `${data.dateStr}` : '',
      charsPerLine,
    ))
      push(line);
    for (const line of pairVanReceiptLines(
      print.showCustomer
        ? `العميل: ${data.customerName}${data.customerCode ? ` (الكود: ${data.customerCode})` : ''}`
        : '',
      print.showCashier ? `المندوب: ${data.repName}` : '',
      charsPerLine,
    ))
      push(line);
    for (const line of pairVanReceiptLines(
      print.showDeliveryCustomerDetails && data.customerPhone
        ? `هاتف: ${data.customerPhone}`
        : '',
      print.showRepVehicle && data.vehiclePlate
        ? `السيارة: ${data.vehiclePlate}`
        : '',
      charsPerLine,
    ))
      push(line);
    if (print.showCustomerAddress && data.customerAddress)
      push(`العنوان: ${data.customerAddress}`);
  } else {
    const metaRows: Array<[string, string]> = [
      ...(print.showDocumentType ? [['نوع المستند', 'فاتورة مبيعات'] as [string, string]] : []),
      ...(print.showDocumentNumber ? [['رقم الفاتورة', data.invoiceNo] as [string, string]] : []),
      ...(print.showDate ? [['التاريخ', data.dateStr] as [string, string]] : []),
      ...(print.showCustomer
        ? [['العميل', `${data.customerName}${data.customerCode ? ` (الكود: ${data.customerCode})` : ''}`] as [string, string]]
        : []),
      ...(print.showCashier ? [['المندوب', data.repName] as [string, string]] : []),
      ...(print.showDeliveryCustomerDetails && data.customerPhone
        ? [['الهاتف', data.customerPhone] as [string, string]]
        : []),
      ...(print.showCustomerAddress && data.customerAddress
        ? [['العنوان', data.customerAddress] as [string, string]]
        : []),
      ...(print.showRepVehicle && data.vehiclePlate
        ? [['السيارة', data.vehiclePlate] as [string, string]]
        : []),
    ];
    if (boxed) rule(dbl);
    for (const [label, value] of metaRows) push(`${label}: ${value}`);
    if (boxed) rule(dbl); else rule(sep);
  }
  rule(dbl);
  push('الصنف | الكمية السعر الإجمالي', { bold: true });
  rule(sep);

  // INV-VAN-RECEIPT-ONE-LINE-ITEM: exactly one line per item.
  for (const item of data.items) {
    push(formatVanReceiptItemLine(item, charsPerLine, { showConsumerPrice }), { noWrap: true });
  }
  if (print.showItemCount || print.showPiecesCount)
    push(
      [
        ...(print.showItemCount ? [`عدد الأصناف: ${data.items.length}`] : []),
        ...(print.showPiecesCount
          ? [`إجمالي الكمية: ${formatVanReceiptTotalQty(data.items)}`]
          : []),
      ].join(' | '),
    );
  rule(dbl);

  if (print.showDiscountBreakdown && data.discount > 0) {
    push(`الإجمالي قبل الخصم: ${data.subtotal.toFixed(2)} ج.م`);
    push(`خصم / وفر العروض: ${data.discount.toFixed(2)} ج.م`);
    push(`إجمالي ما وفّرته في هذه الفاتورة: ${data.discount.toFixed(2)} ج.م`, { bold: true, align: 'center' });
  }
  push(`صافي الفاتورة: ${data.total.toFixed(2)} ج.م`, {
    bold: true,
    size: ultra ? 'normal' : 'large',
  });
  rule(dbl);

  const paymentLabel =
    data.paymentMethod === 'cash'
      ? 'نقداً (كاش)'
      : data.paymentMethod === 'credit'
        ? 'آجل'
        : 'شبكة / بطاقة';
  for (const line of pairVanReceiptLines(
    print.showPaymentMethod ? `طريقة الدفع: ${paymentLabel}` : '',
    print.showPaymentBreakdown && data.remainingBalance != null && data.remainingBalance > 0
      ? `المتبقي: ${data.remainingBalance.toFixed(2)} ج.م`
      : '',
    charsPerLine,
  ))
    push(line);
  if (print.showPaymentBreakdown) {
    if (boxed) rule(dbl);
    push('تفصيل المدفوعات', { bold: true, align: 'center' });
    push(`${paymentLabel}: ${data.total.toFixed(2)} ج.م`);
    if (boxed) rule(dbl);
  }
  const balance = deriveVanSaleBalanceBlock(data);
  if (balance && print.showCustomerBalance) {
    if (boxed) rule(dbl);
    push('كشف حساب العميل:');
    for (const line of pairVanReceiptLines(
      `رصيد سابق: ${balance.previous.toFixed(2)}`,
      `فاتورة حالية: ${balance.currentInvoice.toFixed(2)} ج.م`,
      charsPerLine,
    ))
      push(line);
    for (const line of pairVanReceiptLines(
      `المدفوع: ${balance.paid.toFixed(2)}`,
      `الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ج.م`,
      charsPerLine,
    ))
      push(line, { bold: true });
    const offlineReviewLine = vanOfflineBalanceReviewLine(data);
    if (offlineReviewLine) push(offlineReviewLine, { bold: true, align: 'center' });
  }
  rule(sep);
  for (const line of print.transferLines) push(line, { bold: true, align: 'center' });
  if (print.footerText) push(print.footerText, { align: 'center' });
  push('منظومة زد لإدارة التوزيع والجملة', { align: 'center', size: 'small' });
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
