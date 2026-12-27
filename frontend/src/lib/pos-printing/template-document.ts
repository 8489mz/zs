import { escapeHtml } from '@/lib/browser';
import type { AppSettings, Sale } from '@/types/domain';
import { getPrintOption, isCompactReceipt, getReceiptTheme, formatDateTime, type PosPrintPageSize } from '@/lib/pos-printing/shared';
import { formatHijriDate } from '@/lib/hijri';
import { formatReceiptText } from './template-helpers';
import { buildStoreHeaderModel, renderStoreHeader, renderMetaPanel, type PosReceiptStoreModel } from './template-header';
import { buildItemsModel, renderItemsTable, type PosReceiptItemModel } from './template-items';
import { consolidateReceiptItems } from './consolidate-items';
import {
  buildPaymentBreakdownModel,
  renderPaymentBreakdown,
  renderEdcTerminalSlip,
  renderInvoiceBarcode,
  renderPaymentQrSection,
  resolveInvoiceBarcodePayload,
  type PosReceiptPaymentItem,
} from './template-payments';
import { buildTotalsModel, renderFooter, renderTotals, resolveReceiptFooterText } from './template-totals';
import { renderLoyaltySummary } from './template-loyalty';

export type PosReceiptTheme = 'boxed' | 'classic' | 'ultra-compact';

export type PosReceiptExtraSection =
  | {
      kind: 'kv-row';
      label: string;
      value: string;
    }
  | {
      kind: 'balance-box';
      title: string;
      rows: Array<{
        leftLabel: string;
        leftValue: string;
        rightLabel: string;
        rightValue: string;
        emphasizeRight?: boolean;
      }>;
      notice?: string;
    }
  | {
      kind: 'center-lines';
      lines: Array<{ text: string; bold?: boolean; muted?: boolean; size?: 'small' | 'normal' }>;
    };

export interface PosReceiptDocumentModel {
  theme: PosReceiptTheme;
  compact: boolean;
  currencySymbol: string;
  store: PosReceiptStoreModel;
  banners: {
    draftPreview?: boolean;
    reprint?: boolean;
    reprintCount?: number;
    merchantCopy?: boolean;
  };
  documentLabel: string;
  documentNumber?: string | number;
  metaPaired: boolean;
  metaRows: Array<{ label: string; value: string; isBadge?: boolean; noColon?: boolean; fullWidth?: boolean }>;
  items: PosReceiptItemModel[];
  subtotal: number;
  discount: number;
  taxAmount: number;
  total: number;
  paidAmount?: number;
  paymentText: string;
  totalsRows: Array<{ label: string; value: string; strong?: boolean; noColon?: boolean }>;
  savingsBanner?: string;
  payments: PosReceiptPaymentItem[];
  extraSections: PosReceiptExtraSection[];
  barcodePayload?: string;
  footerText?: string;
}

function renderExtraSectionsHtml(sections: PosReceiptExtraSection[] | undefined, compact: boolean): string {
  if (!sections || sections.length === 0) return '';
  const compactClass = compact ? ' compact' : '';
  return sections
    .map((section) => {
      if (section.kind === 'kv-row') {
        return `<section class="invoice-card${compactClass}"><div style="display:flex;justify-content:space-between;font-size:9.5px;font-weight:700;"><span>${escapeHtml(section.label)}:</span><span>${escapeHtml(section.value)}</span></div></section>`;
      }
      if (section.kind === 'balance-box') {
        const rowsHtml = section.rows
          .map(
            (row, idx) =>
              `<div style="display:flex;justify-content:space-between;gap:6px;font-size:9.5px;${idx > 0 ? 'border-top:1px dashed #000;padding-top:2px;' : ''}"><span>${escapeHtml(row.leftLabel)}: <b>${escapeHtml(row.leftValue)}</b></span><span${row.emphasizeRight ? ' style="font-size:10.5px;font-weight:800;"' : ''}>${escapeHtml(row.rightLabel)}: <b>${escapeHtml(row.rightValue)}</b></span></div>`,
          )
          .join('');
        const noticeHtml = section.notice
          ? `<div style="text-align:center;font-size:9.5px;font-weight:800;border-top:1px dashed #000;padding-top:2px;">${escapeHtml(section.notice)}</div>`
          : '';
        return `<section class="invoice-card${compactClass}" style="border:1px solid #000;border-radius:4px;padding:3px 6px;"><div style="font-size:10.5px;font-weight:800;text-align:center;border-bottom:1px dashed #000;padding-bottom:1px;margin-bottom:2px;">${escapeHtml(section.title)}</div>${rowsHtml}${noticeHtml}</section>`;
      }
      const linesHtml = section.lines
        .filter((line) => String(line.text || '').trim().length > 0)
        .map((line) => {
          const styleParts = [
            line.bold ? 'font-weight:700;' : '',
            line.size === 'small' ? 'font-size:8px;' : '',
            line.muted ? 'color:#777;' : '',
          ]
            .filter(Boolean)
            .join('');
          return `<div${styleParts ? ` style="${styleParts}"` : ''}>${escapeHtml(line.text)}</div>`;
        })
        .join('');
      return linesHtml ? `<section class="invoice-card${compactClass}" style="text-align:center;">${linesHtml}</section>` : '';
    })
    .filter(Boolean)
    .join('\n');
}

export function buildReceiptDocument(options: {
  pageSize?: PosPrintPageSize;
  settings?: Partial<AppSettings> | null;
  documentLabel: string;
  documentNumber?: string | number;
  onlineOrderNumber?: string;
  dateText?: string;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  supplierName?: string;
  paymentType?: string;
  paymentText?: string;
  cashierName?: string;
  branchName?: string;
  locationName?: string;
  tableNumber?: string | null;
  pagerNumber?: string | null;
  orderType?: string | null;
  deliveryRepName?: string;
  referenceInvoice?: string;
  isReturn?: boolean;
  isPurchase?: boolean;
  note?: string;
  items: Array<{ name?: string; nameEn?: string; notes?: string; productCode?: string; categoryName?: string; unitName?: string; qty?: number; price?: number; originalPrice?: number; offerDiscount?: number; offerName?: string; lineDiscount?: number; total?: number; modifiers?: any[]; serials?: string[] }>;
  subtotal: number;
  discount: number;
  deliveryFee?: number;
  serviceCharge?: number;
  tipAmount?: number;
  guestCount?: number;
  taxAmount: number;
  total: number;
  paidAmount?: number;
  tenderedAmount?: number;
  changeAmount?: number;
  customerPreviousBalance?: number | null;
  customerCurrentBalance?: number | null;
  customerBalanceSnapshot?: import('@/types/domain').CustomerBalanceSnapshot | null;
  storeCreditUsed?: number;
  payments?: Sale['payments'];
  loyaltyPointsEarned?: number;
  loyaltyPointsRedeemed?: number;
  loyaltyPointsBalance?: number;
  terminalId?: string | null;
  terminalAuthCode?: string | null;
  terminalRrn?: string | null;
  cardScheme?: string | null;
  cardLastFour?: string | null;
  copyType?: 'customer' | 'merchant' | 'dual';
  /* A reprint of an already-posted sale: every copy rendered
   * carries the duplicate banner, so a reprint can never pass
   * as the original. */
  isReprint?: boolean;
  reprintCount?: number;
  /* Anti-theft draft preview banner: prevents an unpaid preview slip
   * from ever passing as a settled fiscal receipt. */
  isDraftPreview?: boolean;
  /* INV-VAN-RECEIPT-POS-TEMPLATE: additive hooks so the van sale
   * receipt renders through this same cashier template instead of a
   * second engine. All optional; POS callers pass none and render
   * exactly as before. extraMetaRows join the meta panel,
   * extraSectionsHtml renders after payment breakdown (van balance
   * statement / transfer numbers / branding), metaPaired compresses
   * meta two facts per line, footerOverride null suppresses the
   * default footer text, compactQtyUnitInline keeps the selling
   * unit attached to the quantity on compact receipts. */
  extraMetaRows?: Array<{ label: string; value?: string | number | null; isBadge?: boolean; isHtml?: boolean; noColon?: boolean; fullWidth?: boolean; customClass?: string }>;
  extraSections?: PosReceiptExtraSection[];
  extraSectionsHtml?: string;
  metaPaired?: boolean;
  hideCustomerAddressLabel?: boolean;
  hideCustomerPhoneLabel?: boolean;
  repRowAfterDate?: { label: string; value: string };
  footerOverride?: string | null;
  compactQtyUnitInline?: boolean;
  // Name clamp/font without attaching the unit to the quantity
  // (van receipt: qty is a bare number, names still clamp to 2 lines).
  compactItemNameClamp?: boolean;
  compactItemNameFontSizePx?: (name: string) => number;
  piecesUnitLabel?: string | null;
}) {
  const compact = isCompactReceipt(options.pageSize, options.settings);
  const showCustomer = getPrintOption(options.settings, 'printShowCustomer', true);
  const showDeliveryCustomerDetails = getPrintOption(options.settings, 'printShowDeliveryCustomerDetails', true);
  const showCashier = getPrintOption(options.settings, 'printShowCashier', true);
  const showBranch = getPrintOption(options.settings, 'printShowBranch', true);
  const showLocation = getPrintOption(options.settings, 'printShowLocation', true);
  const showDocumentType = getPrintOption(options.settings, 'printShowDocumentType', true);
  const showDocumentNumber = getPrintOption(options.settings, 'printShowDocumentNumber', true);
  const showOrderType = getPrintOption(options.settings, 'printShowOrderType', true);

  const showDate = getPrintOption(options.settings, 'printShowDate', true);
  const showDeliveryRep = getPrintOption(options.settings, 'printDeliveryRepOnReceipt', true) || getPrintOption(options.settings, 'printShowDeliveryRep' as any, true);

  const rawOnlineOrder = options.onlineOrderNumber
    || (options as any).online_order_number
    || options.note?.match(/\b(ON-\d{6}-\d{4}|ORD-[A-Za-z0-9]+)\b/i)?.[1];
  const detectedOnlineOrderNumber = rawOnlineOrder ? String(rawOnlineOrder).trim() : null;

  const rawNote = String(options.note || '').trim();
  const cleanedNote = detectedOnlineOrderNumber
    ? rawNote
        .replace(new RegExp(`(?:طلب\\s*(?:متجر\\s*)?(?:إلكتروني|أونلاين)?\\s*#?\\s*)?${detectedOnlineOrderNumber}`, 'gi'), '')
        .replace(/^[-\s#,،]+|[-\s#,،]+$/g, '')
        .trim()
    : rawNote;

  const partyLabel = options.isPurchase ? 'المورد' : (options.isReturn ? 'العميل' : 'العميل');
  const rawPartyValue = String(options.isPurchase ? (options.supplierName || options.customerName || '') : (options.customerName || '')).trim();
  const isDefaultCashCustomer = !options.isPurchase && (!rawPartyValue || rawPartyValue === 'عميل نقدي' || rawPartyValue === 'نقدي' || rawPartyValue === '—');
  const shouldShowParty = showCustomer && !isDefaultCashCustomer;
  const partyValue = rawPartyValue || (options.isPurchase ? '—' : 'عميل نقدي');

  const cashierDisplayName = options.isPurchase
    ? (options.cashierName && options.cashierName !== '—' ? options.cashierName : '')
    : (showCashier && options.cashierName && options.cashierName !== '—' ? options.cashierName : '');

  const dateValue = showDate ? (options.dateText || formatDateTime(new Date())) : '';
  const showHijriDate = getPrintOption(options.settings, 'printShowHijriDate', false);
  const hijriDateValue = showHijriDate ? formatHijriDate(options.dateText || new Date()) : '';

  const metaRows = [
    ...(showDocumentType ? [{ label: 'نوع المستند', value: options.documentLabel || (options.isPurchase ? 'فاتورة شراء' : (options.isReturn ? 'إيصال مرتجع مبيعات' : 'فاتورة')) }] : []),
    ...(showDocumentNumber ? [{
      label: 'رقم الفاتورة',
      value: options.documentNumber ? String(options.documentNumber) : '—',
      isBadge: true,
    }] : []),
    ...(detectedOnlineOrderNumber ? [{
      label: 'طلب أونلاين',
      value: detectedOnlineOrderNumber,
      isBadge: true,
      customClass: 'meta-online-order-badge',
    }] : []),
    ...(options.referenceInvoice ? [{ label: 'مرجع الفاتورة الأصلية', value: options.referenceInvoice }] : []),
    ...(compact && dateValue && cashierDisplayName ? [{
      label: `التاريخ: ${formatReceiptText(dateValue, options.settings)}`,
      value: `<span dir="rtl" style="font-weight:600; color:#000; direction:rtl; unicode-bidi:isolate; text-align:left; display:inline-flex; align-items:baseline; gap:3px;"><span>${options.isPurchase ? 'المسؤول' : 'الكاشير'}:</span><bdi>${escapeHtml(formatReceiptText(cashierDisplayName, options.settings))}</bdi></span>`,
      isHtml: true,
      noColon: true,
    }] : [
      ...(dateValue ? [{ label: 'التاريخ', value: formatReceiptText(dateValue, options.settings) }] : []),
      ...(options.repRowAfterDate && options.repRowAfterDate.value ? [{ label: options.repRowAfterDate.label, value: options.repRowAfterDate.value }] : []),
      ...(cashierDisplayName ? [{ label: options.isPurchase ? 'المسؤول' : 'الكاشير', value: formatReceiptText(cashierDisplayName, options.settings) }] : []),
    ]),
    ...(showHijriDate && hijriDateValue ? [{ label: 'التاريخ الهجري', value: hijriDateValue }] : []),
    ...(shouldShowParty ? [{ label: partyLabel, value: partyValue }] : []),
    ...(showDeliveryCustomerDetails && (options.orderType === 'delivery' || options.customerPhone || options.customerAddress) ? [
      ...(options.customerPhone
        ? [
            options.hideCustomerPhoneLabel
              ? { label: '', value: options.customerPhone, noColon: true }
              : { label: 'هاتف العميل', value: options.customerPhone },
          ]
        : []),
      ...(options.customerAddress
        ? [
            options.hideCustomerAddressLabel
              ? { label: '', value: options.customerAddress, noColon: true, ...(options.metaPaired ? {} : { fullWidth: true }) }
              : { label: 'عنوان العميل', value: options.customerAddress },
          ]
        : []),
    ] : []),
    ...(showBranch ? [{ label: 'الفرع', value: options.branchName || 'المتجر الرئيسي' }] : []),
    ...(showLocation ? [{ label: 'المخزن', value: options.locationName || 'المخزن الأساسي' }] : []),
    ...(options.settings?.restaurantModuleEnabled && options.orderType === 'dine_in' && options.tableNumber ? [{ label: 'الطاولة', value: String(options.tableNumber) }] : []),
    ...(Number(options.guestCount || 0) > 0 ? [{ label: 'عدد الضيوف', value: `${formatReceiptText(options.guestCount, options.settings)} فرد` }] : []),
    ...(options.pagerNumber ? [{ label: 'رقم البيجر', value: String(options.pagerNumber), isBadge: true, customClass: 'meta-pager-badge' }] : []),
    ...(!options.isReturn && !options.isPurchase && showOrderType ? [{ label: 'نوع الطلب', value: options.orderType === 'dine_in' ? 'صالة' : options.orderType === 'delivery' ? 'دليفري' : (options.orderType === 'takeout' || options.orderType === 'takeaway' ? 'تيك أواي' : (options.orderType || 'تيك أواي')) }] : []),
    ...(!detectedOnlineOrderNumber && (options.note?.includes('متجر إلكتروني') || options.note?.includes('أونلاين')) ? [{ label: 'المصدر', value: 'طلب متجر أونلاين', isBadge: true }] : []),
    ...(showDeliveryRep && options.deliveryRepName ? [{ label: 'مندوب التوصيل', value: options.deliveryRepName }] : []),
    ...(cleanedNote ? [{ label: 'ملاحظة', value: cleanedNote }] : []),
    ...(options.extraMetaRows || []),
  ];

  const rawTheme = getReceiptTheme(options.pageSize, options.settings);
  const theme: PosReceiptTheme =
    rawTheme === 'boxed' || rawTheme === 'ultra-compact' ? rawTheme : 'classic';
  const copyType = options.copyType || 'customer';
  const renderedItems = options.settings?.printMergeIdenticalReceiptItems === true
    ? consolidateReceiptItems(options.items || [], options.settings)
    : (options.items || []);
  const structuredExtraHtml = renderExtraSectionsHtml(options.extraSections, compact);
  const combinedExtraSectionsHtml = [structuredExtraHtml, options.extraSectionsHtml || ''].filter(Boolean).join('\n');

  function renderSingleReceipt(copy: 'customer' | 'merchant') {
    const isMerchant = copy === 'merchant';
    const copyHeaderBanner = isMerchant
      ? `<div class="receipt-copy-banner" style="text-align:center; font-weight:800; font-size:11px; padding:3px 6px; border:1px dashed #000; margin-bottom:5px; background:#fff; color:#000;">*** نسخة المحل والدرج ***</div>`
      : '';
    const reprintNum = Number(options.reprintCount || 0);
    const reprintSubline = reprintNum > 0
      ? `<div style="font-size:10px; font-weight:700; margin-top:2px;">نسخة رقم #${reprintNum} / COPY #${reprintNum}</div>`
      : '';
    const reprintBanner = options.isReprint
      ? `<div class="receipt-reprint-banner" style="text-align:center; font-weight:800; font-size:11.5px; padding:4px 6px; border:1.5px dashed #000; margin-bottom:5px; background:#fff; color:#000; letter-spacing:0.3px;">*** نسخة مكررة - REPRINT ***${reprintSubline}</div>`
      : '';
    const draftPreviewBanner = options.isDraftPreview
      ? `<div class="receipt-draft-preview-banner" style="text-align:center; font-weight:900; font-size:12px; padding:6px 8px; border:2px solid #000; margin-bottom:6px; background:#f8fafc; color:#000; letter-spacing:0.2px;">*** مسودة معاينة غير مسددة — ليست إيصال بيع رسمي ***<div style="font-size:10px; font-weight:700; margin-top:2px;">DRAFT PREVIEW ONLY — NOT A PAID RECEIPT</div></div>`
      : '';

    return `
      <div class="receipt-theme-${theme} receipt-copy-${copy}">
        ${draftPreviewBanner}
        ${reprintBanner}
        ${copyHeaderBanner}
        ${renderStoreHeader(options.settings, compact)}
        ${renderMetaPanel(metaRows, compact, options.settings, options.metaPaired === true)}
        ${renderItemsTable(renderedItems, compact, options.settings, { compactQtyUnitInline: options.compactQtyUnitInline === true, compactItemNameClamp: options.compactItemNameClamp === true, compactItemNameFontSizePx: options.compactItemNameFontSizePx })}
        ${renderTotals({
          subtotal: options.subtotal,
          discount: options.discount,
          deliveryFee: options.deliveryFee,
          serviceCharge: options.serviceCharge,
          tipAmount: options.tipAmount,
          taxAmount: options.taxAmount,
          total: options.total,
          paidAmount: options.paidAmount,
          tenderedAmount: options.tenderedAmount,
          changeAmount: options.changeAmount,
          customerPreviousBalance: options.customerPreviousBalance,
          customerCurrentBalance: options.customerCurrentBalance,
          customerBalanceSnapshot: options.customerBalanceSnapshot,
          storeCreditUsed: options.storeCreditUsed,
          items: renderedItems,
          settings: options.settings,
          compact,
          isReturn: options.isReturn,
          paymentType: options.paymentType,
          paymentText: options.paymentText || 'نقدي',
          orderType: options.orderType,
          payments: options.payments,
          isMerchantCopy: isMerchant,
          piecesUnitLabel: options.piecesUnitLabel,
        })}
        ${renderPaymentBreakdown(options.payments, options.settings, compact)}
        ${combinedExtraSectionsHtml}
        ${renderEdcTerminalSlip({
          terminalId: options.terminalId,
          terminalAuthCode: options.terminalAuthCode,
          terminalRrn: options.terminalRrn,
          cardScheme: options.cardScheme,
          cardLastFour: options.cardLastFour,
          compact,
        })}
        ${renderLoyaltySummary({
          loyaltyPointsEarned: options.loyaltyPointsEarned,
          loyaltyPointsRedeemed: options.loyaltyPointsRedeemed,
          loyaltyPointsBalance: options.loyaltyPointsBalance,
          settings: options.settings,
          compact,
        })}
        ${renderPaymentQrSection({
          settings: options.settings,
          total: options.total,
          documentNumber: options.documentNumber,
          paymentText: options.paymentText,
          payments: options.payments,
          compact,
          isReturn: options.isReturn,
          isPurchase: options.isPurchase,
        })}
        ${options.isDraftPreview ? '' : renderInvoiceBarcode(options.documentNumber, compact, options.settings)}
        ${renderFooter(options.settings, compact, options.footerOverride)}
        ${draftPreviewBanner}
      </div>
    `;
  }

  const cutSeparator = `<div class="receipt-cut-separator" style="page-break-after: always; break-after: page; padding-bottom: 6mm; margin-bottom: 6mm; border-bottom: 2px dashed #000; text-align: center; font-size: 9px; color: #444;">------------------------------------</div>`;

  const finalHtml = copyType === 'dual'
    ? `${renderSingleReceipt('customer')}${cutSeparator}${renderSingleReceipt('merchant')}`
    : renderSingleReceipt(copyType === 'merchant' ? 'merchant' : 'customer');

  const totalsModel = buildTotalsModel({
    subtotal: options.subtotal,
    discount: options.discount,
    deliveryFee: options.deliveryFee,
    serviceCharge: options.serviceCharge,
    tipAmount: options.tipAmount,
    taxAmount: options.taxAmount,
    total: options.total,
    paidAmount: options.paidAmount,
    tenderedAmount: options.tenderedAmount,
    changeAmount: options.changeAmount,
    customerPreviousBalance: options.customerPreviousBalance,
    customerCurrentBalance: options.customerCurrentBalance,
    customerBalanceSnapshot: options.customerBalanceSnapshot,
    storeCreditUsed: options.storeCreditUsed,
    items: renderedItems,
    settings: options.settings,
    compact,
    isReturn: options.isReturn,
    paymentType: options.paymentType,
    paymentText: options.paymentText || 'نقدي',
    orderType: options.orderType,
    payments: options.payments,
    isMerchantCopy: copyType === 'merchant',
    piecesUnitLabel: options.piecesUnitLabel,
  });

  const model: PosReceiptDocumentModel = {
    theme,
    compact,
    currencySymbol: totalsModel.currencySymbol,
    store: buildStoreHeaderModel(options.settings),
    banners: {
      ...(options.isDraftPreview ? { draftPreview: true } : {}),
      ...(options.isReprint ? { reprint: true, reprintCount: Number(options.reprintCount || 0) } : {}),
      ...(copyType === 'merchant' ? { merchantCopy: true } : {}),
    },
    documentLabel: options.documentLabel,
    documentNumber: options.documentNumber,
    metaPaired: options.metaPaired === true,
    metaRows: metaRows
      .filter((row) => String(row.value ?? '').trim())
      .map((row) => ({
        label: formatReceiptText(String(row.label || ''), options.settings),
        value: formatReceiptText(String(row.value ?? '').replace(/<[^>]*>/g, ''), options.settings),
        ...(row.isBadge ? { isBadge: true } : {}),
        ...(row.noColon ? { noColon: true } : {}),
        ...((row as { fullWidth?: boolean }).fullWidth ? { fullWidth: true } : {}),
      })),
    items: buildItemsModel(renderedItems, compact, options.settings, {
      compactQtyUnitInline: options.compactQtyUnitInline === true,
      compactItemNameClamp: options.compactItemNameClamp === true,
      compactItemNameFontSizePx: options.compactItemNameFontSizePx,
    }),
    subtotal: options.subtotal,
    discount: options.discount,
    taxAmount: options.taxAmount,
    total: options.total,
    paidAmount: options.paidAmount,
    paymentText: options.paymentText || 'نقدي',
    totalsRows: totalsModel.plainRows,
    ...(totalsModel.savingsBannerText ? { savingsBanner: totalsModel.savingsBannerText } : {}),
    payments: buildPaymentBreakdownModel(options.payments, options.settings),
    extraSections: options.extraSections || [],
    barcodePayload: options.isDraftPreview ? undefined : resolveInvoiceBarcodePayload(options.documentNumber, options.settings),
    footerText: resolveReceiptFooterText(options.settings, options.footerOverride),
  };

  return {
    html: finalHtml,
    compact,
    model,
  };
}
