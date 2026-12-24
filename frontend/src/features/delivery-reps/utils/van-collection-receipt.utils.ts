import { escapeHtml } from '@/lib/browser/escape';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { buildCode128Svg } from '@/lib/barcode';
import { printSmallReceiptDocument } from '@/lib/small-receipt-printer';
import type { BluetoothPrinterWidth } from './escpos-printer.util';
import type { ReceiptPrintLine } from './native-printer.util';
import {
  formatVanReceiptDateTime,
  pairVanReceiptLines,
  resolveVanReceiptIdentity,
  resolveVanReceiptPrintOptions,
  type VanReceiptIdentity,
} from './van-sales-receipt.utils';
import type { AppSettings } from '@/types/domain';

export interface VanCollectionReceiptOptions {
  identity?: VanReceiptIdentity;
  settings?: Partial<AppSettings> | null;
  warehouseName?: string;
  currency?: string;
}

export interface VanCollectionReceiptData {
  receiptNo: string;
  amount: number;
  previousBalance: number;
  newBalance: number;
  customerName: string;
  customerPhone?: string;
  customerCode?: string;
  customerAddress?: string;
  repName?: string;
  vehiclePlate?: string;
  warehouseName?: string;
  date?: string;
  notes?: string;
  isOffline?: boolean;
}

export function buildVanCollectionThermalReceiptHtml(
  receipt: VanCollectionReceiptData,
  options: VanCollectionReceiptOptions = {},
): string {
  const identity =
    options.identity ??
    resolveVanReceiptIdentity(options.settings, 'إدارة التوزيع والتحصيل الميداني');
  const warehouseName = (options.warehouseName || receipt.warehouseName || '').trim();
  const currency = options.currency || getGlobalCurrencySymbol();
  const print = resolveVanReceiptPrintOptions(options.settings);
  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);

  let barcodeSvg = '';
  if (receipt.receiptNo && print.showInvoiceBarcode) {
    try {
      barcodeSvg = buildCode128Svg(receipt.receiptNo);
    } catch {}
  }

  return `
    <!-- HEADER -->
    <div style="text-align: center; border-bottom: 1.5px dashed #000; padding-bottom: 5px; margin-bottom: 6px;">
      ${identity.logoData ? `<img src="${escapeHtml(identity.logoData)}" alt="${escapeHtml(identity.storeName)}" style="max-width: 120px; max-height: 64px; object-fit: contain; margin: 0 auto 3px; display: block;" />` : ''}
      <div style="font-size: 13.5px; font-weight: 800; margin-bottom: 2px; line-height: 1.2;">
        ${escapeHtml(identity.storeName)}
      </div>
      ${identity.address ? `<div style="font-size: 9.5px; color: #333;">${escapeHtml(identity.address)}</div>` : ''}
      ${identity.phone ? `<div style="font-size: 9.5px; color: #333;">هاتف: ${escapeHtml(identity.phone)}</div>` : ''}
      ${identity.taxNumber ? `<div style="font-size: 9.5px; color: #333;">الرقم الضريبي: ${escapeHtml(identity.taxNumber)}</div>` : ''}
      ${print.showWarehouse && warehouseName && warehouseName !== identity.storeName ? `<div style="font-size: 9px; color: #555;">المستودع: ${escapeHtml(warehouseName)}</div>` : ''}
      ${print.showDocumentType ? `<div style="font-size: 11.5px; font-weight: 800; color: #170e5e; padding: 2px 0;">
        سند قبض نقدي رسمي معتمد
      </div>` : ''}
      ${print.showDocumentNumber ? `<div style="font-size: 12.5px; font-weight: 800; font-family: monospace; letter-spacing: 0.5px; margin-top: 2px;">
        #${escapeHtml(receipt.receiptNo)}
      </div>` : ''}
      ${receipt.isOffline ? `
        <div style="display: inline-block; font-size: 8.5px; font-weight: 800; color: #b45309; background: #fef3c7; border: 1px dashed #f59e0b; padding: 1px 6px; border-radius: 3px; margin-top: 3px;">
          إثبات محلي معتمد (أوفلاين)
        </div>
      ` : ''}
    </div>

    <!-- METADATA -->
    <div style="font-size: 10px; line-height: 1.45; border-bottom: 1px dashed #000; padding-bottom: 5px; margin-bottom: 6px;">
      ${print.showDate ? `<div style="display: flex; justify-content: space-between;">
        <span><b>التاريخ:</b> ${dateStr}</span>
        <span><b>الوقت:</b> ${timeStr}</span>
      </div>` : ''}
      ${print.showCustomer ? `<div style="display: flex; justify-content: space-between; margin-top: 2px;">
        <span><b>العميل:</b> ${escapeHtml(receipt.customerName)}</span>
        ${receipt.customerCode ? `<span><b>الكود:</b> ${escapeHtml(receipt.customerCode)}</span>` : ''}
      </div>` : ''}
      ${(print.showDeliveryCustomerDetails && receipt.customerPhone) || (print.showRepVehicle && receipt.vehiclePlate) ? `<div style="display: flex; justify-content: space-between; gap: 6px; margin-top: 2px;">
        ${print.showDeliveryCustomerDetails && receipt.customerPhone ? `<span><b>الهاتف:</b> ${escapeHtml(receipt.customerPhone)}</span>` : '<span></span>'}
        ${print.showRepVehicle && receipt.vehiclePlate ? `<span><b>السيارة:</b> ${escapeHtml(receipt.vehiclePlate)}</span>` : ''}
      </div>` : ''}
      ${print.showCustomerAddress && receipt.customerAddress ? `<div style="margin-top: 2px;"><b>العنوان/الخط:</b> ${escapeHtml(receipt.customerAddress)}</div>` : ''}
      ${print.showCashier ? `<div style="margin-top: 2px;"><b>المندوب المستلم:</b> ${escapeHtml(receipt.repName || 'مندوب التوزيع')}</div>` : ''}
    </div>

    <!-- FINANCIAL SUMMARY CARD -->
    <div style="border: 1.5px solid #000; border-radius: 4px; padding: 6px; margin-bottom: 6px; background-color: #fafafa;">
      <div style="text-align: center; margin-bottom: 5px; border-bottom: 1px solid #ccc; padding-bottom: 4px;">
        <div style="font-size: 9.5px; font-weight: 700; color: #444;">المبلغ المقبوض نقداً</div>
        <div style="font-size: 16px; font-weight: 900; color: #000; line-height: 1.2;">
          ${Number(receipt.amount).toFixed(2)} ${escapeHtml(currency)}
        </div>
      </div>

      ${print.showCustomerBalance ? `
      <div style="display: flex; justify-content: space-between; gap: 6px; font-size: 10px; margin-bottom: 3px; color: #333;">
        <span>الرصيد السابق: <b>${Number(receipt.previousBalance).toFixed(2)} ${escapeHtml(currency)}</b></span>
        <span style="color: #15803d; font-weight: 700;">المسدد الآن: - ${Number(receipt.amount).toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 11px; border-top: 1px dashed #666; padding-top: 3px; font-weight: 800; color: #000;">
        <span>الرصيد المتبقي بذمة العميل:</span>
        <span>${Number(receipt.newBalance).toFixed(2)} ${escapeHtml(currency)}</span>
      </div>` : ''}
    </div>

    ${receipt.notes ? `
      <div style="font-size: 9.5px; color: #333; margin-bottom: 5px; padding: 3px 5px; background: #f3f4f6; border-radius: 3px;">
        <b>ملاحظات:</b> ${escapeHtml(receipt.notes)}
      </div>
    ` : ''}

    <!-- BARCODE -->
    ${barcodeSvg ? `
      <div style="text-align: center; margin: 4px 0 3px;">
        <div style="display: flex; justify-content: center; height: 36px; max-width: 240px; margin: 0 auto; overflow: hidden;">
          ${barcodeSvg}
        </div>
        <div style="font-size: 8.5px; font-family: monospace; letter-spacing: 1px; margin-top: 1px;">
          ${escapeHtml(receipt.receiptNo)}
        </div>
      </div>
    ` : ''}

    <!-- LEGAL ATTESTATION & FOOTER -->
    <div style="text-align: center; font-size: 8.5px; color: #444; border-top: 1px dashed #000; padding-top: 4px; margin-top: 4px; line-height: 1.35;">
      ${print.transferLines.map((line) => `<div style="font-weight: 700; color: #222;">${escapeHtml(line)}</div>`).join('')}
      ${print.footerText ? `<div>${escapeHtml(print.footerText)}</div>` : ''}
      <div>هذا السند إلكتروني معتمد ومثبت بالحسابات المركزية، ويعتبر إبراءً لذمة العميل بالمبلغ الموضح أعلاه فقط.</div>
      <div style="font-size: 8px; color: #777; margin-top: 2px;">نظام التوزيع الميداني المحكم - Z-Systems ERP</div>
    </div>
  `;
}

export function formatVanCollectionShareMessage(
  receipt: VanCollectionReceiptData,
  currency = getGlobalCurrencySymbol(),
  identity: VanReceiptIdentity = resolveVanReceiptIdentity(
    undefined,
    'إدارة التوزيع والتحصيل الميداني',
  ),
  settings?: Partial<AppSettings> | null,
): string {
  const print = resolveVanReceiptPrintOptions(settings);
  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);

  const lines: string[] = [
    `*${identity.storeName}*`,
    ...(identity.address ? [identity.address] : []),
    ...(identity.phone ? [`هاتف: ${identity.phone}`] : []),
    ...(identity.taxNumber ? [`الرقم الضريبي: ${identity.taxNumber}`] : []),
    `*سند قبض نقدي رسمي معتمد*`,
    `رقم السند: #${receipt.receiptNo}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `العميل: ${receipt.customerName}${receipt.customerCode ? ` [${receipt.customerCode.replace(/^#/, '')}]` : ''} | المندوب المستلم: ${receipt.repName || 'مندوب التوزيع'}${print.showRepVehicle && receipt.vehiclePlate ? ` (${receipt.vehiclePlate})` : ''}`,
    `التاريخ والوقت: ${dateStr} - ${timeStr}`,
    ``,
    `*التفاصيل المالية للتحصيل:*`,
    ...(print.showCustomerBalance
      ? [`• الرصيد السابق للمحل: ${Number(receipt.previousBalance).toFixed(2)} ${currency}`]
      : []),
    `• *المبلغ المقبوض نقداً:* ${Number(receipt.amount).toFixed(2)} ${currency}`,
    ...(print.showCustomerBalance
      ? [`• *الرصيد المتبقي بعد السداد:* ${Number(receipt.newBalance).toFixed(2)} ${currency}`]
      : []),
  ];

  if (receipt.notes) {
    lines.push(`• ملاحظات: ${receipt.notes}`);
  }

  if (receipt.isOffline) {
    lines.push(``, `*(تم التوثيق محلياً بالسجل الميداني وسيتم ترحيله آلياً)*`);
  }

  lines.push(
    ``,
    ...print.transferLines,
    `هذا السند إلكتروني معتمد ومثبت بالدفاتر المحاسبية الرسمية.`,
    ...(print.footerText ? [print.footerText] : [])
  );

  return lines.join('\n');
}

export function printVanCollectionThermalReceipt(
  receipt: VanCollectionReceiptData,
  options: VanCollectionReceiptOptions & { widthMm?: number } = {},
): void {
  const { widthMm = 80, ...rest } = options;
  const html = buildVanCollectionThermalReceiptHtml(receipt, rest);

  printSmallReceiptDocument(html, {
    title: `سند قبض #${receipt.receiptNo}`,
    widthMm,
    fontSizePx: 10.5,
    autoClose: true,
  });
}

/**
 * Structured collection-receipt lines mirroring
 * buildVanCollectionThermalReceiptHtml (same header, metadata, amount
 * card, notes and legal footer) for the line-based renderers: the
 * native Android raster/codepage printer and the iOS share-sheet PNG.
 * The HTML barcode has no line-model equivalent, so the receipt number
 * appears in the header only.
 */
export function buildCollectionPrintLines(
  receipt: VanCollectionReceiptData,
  width: BluetoothPrinterWidth = '80mm',
  options: VanCollectionReceiptOptions = {},
): ReceiptPrintLine[] {
  const identity =
    options.identity ??
    resolveVanReceiptIdentity(options.settings, 'إدارة التوزيع والتحصيل الميداني');
  const warehouseName = (options.warehouseName || receipt.warehouseName || '').trim();
  const currency = options.currency || getGlobalCurrencySymbol();
  const print = resolveVanReceiptPrintOptions(options.settings);
  const charsPerLine = width === '80mm' ? 48 : 32;
  // INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH: rules fit the native raster
  // printable width (36 on 80mm, 24 on 58mm), never wrap.
  const ruleChars = width === '80mm' ? 36 : 24;
  const sep = '-'.repeat(ruleChars);
  const dbl = '='.repeat(ruleChars);

  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);

  const lines: ReceiptPrintLine[] = [];
  const push = (text: string, extra: Partial<ReceiptPrintLine> = {}) =>
    lines.push({ text, align: 'right', ...extra });

  if (identity.logoData) push('', { align: 'center', imageData: identity.logoData });
  push(identity.storeName, { bold: true, align: 'center', size: 'large' });
  if (identity.address) push(identity.address, { align: 'center' });
  if (identity.phone) push(`هاتف: ${identity.phone}`, { align: 'center' });
  if (identity.taxNumber)
    push(`الرقم الضريبي: ${identity.taxNumber}`, { align: 'center' });
  if (print.showWarehouse && warehouseName && warehouseName !== identity.storeName)
    push(`المستودع: ${warehouseName}`, { align: 'center' });
  if (print.showDocumentType)
    push('سند قبض نقدي رسمي معتمد', { bold: true, align: 'center' });
  if (print.showDocumentNumber)
    push(`#${receipt.receiptNo}`, { bold: true, align: 'center' });
  if (receipt.isOffline) {
    push('إثبات محلي معتمد (أوفلاين)', { align: 'center' });
  }
  push(sep, { align: 'center' });
  if (print.showDate) push(`التاريخ: ${dateStr} | الوقت: ${timeStr}`);
  if (print.showCustomer)
    push(
      `العميل: ${receipt.customerName}${
        receipt.customerCode ? ` | الكود: ${receipt.customerCode}` : ''
      }`,
    );
  for (const line of pairVanReceiptLines(
    print.showDeliveryCustomerDetails && receipt.customerPhone
      ? `الهاتف: ${receipt.customerPhone}`
      : '',
    print.showRepVehicle && receipt.vehiclePlate
      ? `السيارة: ${receipt.vehiclePlate}`
      : '',
    charsPerLine,
  ))
    push(line);
  if (print.showCustomerAddress && receipt.customerAddress) {
    push(`العنوان/الخط: ${receipt.customerAddress}`);
  }
  if (print.showCashier)
    push(`المندوب المستلم: ${receipt.repName || 'مندوب التوزيع'}`);
  push(dbl, { align: 'center' });
  push('المبلغ المقبوض نقداً', { align: 'center' });
  push(`${Number(receipt.amount).toFixed(2)} ${currency}`, {
    bold: true,
    align: 'center',
    size: 'large',
  });
  if (print.showCustomerBalance) {
    for (const line of pairVanReceiptLines(
      `الرصيد السابق للمحل: ${Number(receipt.previousBalance).toFixed(2)} ${currency}`,
      `المبلغ المسدد الآن: - ${Number(receipt.amount).toFixed(2)} ${currency}`,
      charsPerLine,
    ))
      push(line);
    push(`الرصيد المتبقي بذمة العميل: ${Number(receipt.newBalance).toFixed(2)} ${currency}`, {
      bold: true,
    });
  }
  push(dbl, { align: 'center' });
  if (receipt.notes) push(`ملاحظات: ${receipt.notes}`);
  push(sep, { align: 'center' });
  for (const line of print.transferLines) push(line, { bold: true, align: 'center' });
  if (print.footerText) push(print.footerText, { align: 'center' });
  push(
    'هذا السند إلكتروني معتمد ومثبت بالحسابات المركزية، ويعتبر إبراءً لذمة العميل بالمبلغ الموضح أعلاه فقط.',
    { align: 'center' },
  );
  push('نظام التوزيع الميداني المحكم - Z-Systems ERP', { align: 'center' });
  return lines;
}
