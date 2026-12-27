import { escapeHtml, getCachedAppSettings } from '@/lib/browser';
import type { Sale } from '@/types/domain';
import { buildReceiptDocument } from '@/lib/pos-printing/template';
import { formatReceiptText } from '@/lib/pos-printing/template-helpers';
import { renderInvoiceBarcode } from '@/lib/pos-printing/template-payments';
import type { PrintReceiptOptions } from '@/lib/pos-printing/open-receipt';
import { formatDateTime, formatSalePaymentText } from '@/lib/pos-printing/shared';

interface PrestagedReceiptEntry {
  signature: string;
  html: string;
  compact: boolean;
  createdAt: number;
}

let prestagedReceipt: PrestagedReceiptEntry | null = null;

interface ReceiptSaleLineInput {
  name?: string;
  nameEn?: string;
  name_en?: string;
  notes?: string;
  productCode?: string;
  product_code?: string;
  style_code?: string;
  categoryName?: string;
  category_name?: string;
  unitName?: string;
  qty?: number;
  price?: number;
  originalPrice?: number;
  original_price?: number;
  offerDiscount?: number;
  offer_discount?: number;
  offerName?: string;
  offer_name?: string;
  lineDiscount?: number | null;
  line_discount?: number | null;
  total?: number;
  modifiers?: Array<{ name?: string; price?: number; qty?: number }>;
  serials?: string[];
}

type SaleReceiptInput = Sale & {
  expectedTotal?: number;
  loyaltyPointsEarned?: number;
  loyaltyPointsRedeemed?: number;
  loyalty_points_redeemed?: number;
  customerLoyaltyPoints?: number;
  loyaltyPointsBalance?: number;
  customer?: { loyaltyPoints?: number };
  onlineOrderNumber?: string;
  online_order_number?: string;
  orderNumber?: string;
  order_number?: string;
  order_type?: string | null;
  collection_status?: string | null;
  table_number?: string | null;
  pagerNumber?: string | null;
  pager_number?: string | null;
  delivery_rep_name?: string | null;
  delivery_fee?: number;
  serviceCharge?: number;
  service_charge?: number;
  tipAmount?: number;
  tip_amount?: number;
  guestCount?: number;
  guest_count?: number;
  terminalId?: string | null;
  terminal_id?: string | null;
  terminalAuthCode?: string | null;
  terminal_auth_code?: string | null;
  terminalRrn?: string | null;
  terminal_rrn?: string | null;
  cardScheme?: string | null;
  card_scheme?: string | null;
  cardLastFour?: string | null;
  card_last_four?: string | null;
};

export function buildPostedSaleDocument(sale: Sale, options: PrintReceiptOptions) {
  const s: SaleReceiptInput = sale;
  const pointsPer100 = Number(options.settings?.loyaltyPointsPer100Egp ?? 10);
  const loyaltyPointsEarned = s.loyaltyPointsEarned !== undefined
    ? Number(s.loyaltyPointsEarned)
    : (Number(s.paidAmount || 0) > 0 && pointsPer100 > 0 && options.settings?.loyaltyEnabled === true
        ? Math.floor((Number(s.paidAmount || 0) / 100) * pointsPer100)
        : undefined);
  const rawItems = ((s.cart || s.items || []) as unknown) as ReceiptSaleLineInput[];

  return buildReceiptDocument({
    pageSize: options.pageSize,
    settings: options.settings,
    documentLabel: options.pageSize === 'receipt' ? 'إيصال بيع' : 'فاتورة بيع',
    documentNumber: s.docNo || s.id || 'فاتورة بيع',
    onlineOrderNumber: s.onlineOrderNumber || s.online_order_number || s.orderNumber || s.order_number,
    dateText: formatDateTime(s.date || s.createdAt || new Date()),
    customerName: s.customerName || 'عميل نقدي',
    customerPhone: s.customerPhone,
    customerAddress: s.customerAddress,
    paymentType: s.paymentType,
    paymentText: formatSalePaymentText(
      s.paymentType,
      s.paymentChannel,
      s.paidAmount,
      s.total,
      s.orderType || s.order_type || undefined,
      s.collectionStatus || s.collection_status || undefined,
      s.cardScheme || s.card_scheme || undefined
    ),
    cashierName: s.createdBy || options.cashierName || '—',
    branchName: s.branchName || 'المتجر الرئيسي',
    locationName: s.locationName || 'المخزن الأساسي',
    note: s.note || '',
    tableNumber: s.tableNumber || s.table_number || null,
    orderType: s.orderType || s.order_type || null,
    pagerNumber: s.pagerNumber || s.pager_number || null,
    deliveryRepName: s.deliveryRepName || s.delivery_rep_name || undefined,
    items: rawItems.map((item) => ({
      name: item.name,
      nameEn: item.nameEn || item.name_en || undefined,
      notes: item.notes || undefined,
      productCode: item.productCode || item.product_code || item.style_code || undefined,
      categoryName: item.categoryName || item.category_name || undefined,
      unitName: item.unitName,
      qty: Number(item.qty || 0),
      price: Number(item.price || 0),
      originalPrice: item.originalPrice ? Number(item.originalPrice) : (item.original_price ? Number(item.original_price) : undefined),
      offerDiscount: item.offerDiscount ? Number(item.offerDiscount) : (item.offer_discount ? Number(item.offer_discount) : undefined),
      offerName: item.offerName || item.offer_name || undefined,
      lineDiscount: item.lineDiscount != null ? Number(item.lineDiscount) : (item.line_discount != null ? Number(item.line_discount) : undefined),
      total: Number(item.total || (Number(item.qty || 0) * (Number(item.price || 0) + (item.modifiers || []).reduce((sum, mod) => sum + Number(mod.price || 0) * Number(mod.qty || 1), 0)) - Number(item.lineDiscount ?? item.line_discount ?? 0))),
      modifiers: item.modifiers,
      ...(Array.isArray(item.serials) && item.serials.length > 0 ? { serials: item.serials } : {}),
    })),
    subtotal: Number(s.subTotal || s.expectedTotal || 0),
    discount: Number(s.discount || 0),
    deliveryFee: Number(s.deliveryFee || s.delivery_fee || 0),
    taxAmount: Number(s.taxAmount || 0),
    total: Number(s.total || 0),
    paidAmount: Number(s.paidAmount || 0),
    tenderedAmount: Number(s.tenderedAmount || 0),
    changeAmount: Number(s.changeAmount || 0),
    customerPreviousBalance: s.customerPreviousBalance ?? null,
    customerCurrentBalance: s.customerCurrentBalance ?? null,
    customerBalanceSnapshot: s.customerBalanceSnapshot ?? null,
    storeCreditUsed: Number(s.storeCreditUsed || 0),
    payments: s.payments,
    loyaltyPointsEarned,
    loyaltyPointsRedeemed: Number(s.loyaltyPointsRedeemed || s.loyalty_points_redeemed || 0),
    loyaltyPointsBalance: s.customerLoyaltyPoints ?? s.customer?.loyaltyPoints ?? s.loyaltyPointsBalance,
    terminalId: s.terminalId || s.terminal_id,
    terminalAuthCode: s.terminalAuthCode || s.terminal_auth_code,
    terminalRrn: s.terminalRrn || s.terminal_rrn,
    cardScheme: s.cardScheme || s.card_scheme,
    cardLastFour: s.cardLastFour || s.card_last_four,
    serviceCharge: Number(s.serviceCharge || s.service_charge || 0),
    tipAmount: Number(s.tipAmount || s.tip_amount || 0),
    guestCount: Number(s.guestCount || s.guest_count || 0),
    copyType: options.copyType || (options.settings?.printDualReceiptForOnlineDelivery && (s.orderType === 'delivery' || s.paymentChannel === 'instapay' || s.paymentChannel === 'wallet' || s.paymentChannel === 'card') ? 'dual' : 'customer'),
    isReprint: options.isReprint,
    reprintCount: options.reprintCount,
  });
}

function computePrestageSignature(sale: Sale, options: PrintReceiptOptions): string {
  const s: SaleReceiptInput = sale;
  const items = ((s.cart || s.items || []) as unknown) as ReceiptSaleLineInput[];
  const itemsKey = items
    .map((it) => `${it.name || ''}:${Number(it.qty || 0)}:${Number(it.price || 0)}:${Number(it.lineDiscount ?? it.line_discount ?? 0)}:${it.productCode || it.product_code || it.style_code || ''}:${it.categoryName || it.category_name || ''}`)
    .join('|');
  const paymentsKey = (s.payments || [])
    .map((p) => `${p.paymentChannel}:${Number(p.amount || 0)}`)
    .join(',');
  return [
    options.pageSize || 'receipt',
    options.copyType || '',
    Boolean(options.settings?.printMergeIdenticalReceiptItems),
    options.cashierName || '',
    s.customerName || '',
    s.customerPhone || '',
    s.customerAddress || '',
    s.branchName || '',
    s.locationName || '',
    s.paymentType || '',
    s.paymentChannel || '',
    s.orderType || s.order_type || '',
    s.collectionStatus || s.collection_status || '',
    s.tableNumber || s.table_number || '',
    s.pagerNumber || s.pager_number || '',
    s.deliveryRepName || s.delivery_rep_name || '',
    s.note || '',
    Number(s.subTotal || s.expectedTotal || 0),
    Number(s.discount || 0),
    Number(s.deliveryFee || s.delivery_fee || 0),
    Number(s.serviceCharge || s.service_charge || 0),
    Number(s.tipAmount || s.tip_amount || 0),
    Number(s.taxAmount || 0),
    Number(s.total || 0),
    Number(s.paidAmount || 0),
    Number(s.tenderedAmount || 0),
    Number(s.changeAmount || 0),
    // INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: balances/snapshot are
    // part of the printed document, so they are part of the cache
    // signature — a prestaged draft without the server snapshot can
    // never be served for the posted sale that carries one.
    String(s.customerPreviousBalance ?? ''),
    String(s.customerCurrentBalance ?? ''),
    s.customerBalanceSnapshot ? JSON.stringify(s.customerBalanceSnapshot) : '',
    Number(s.storeCreditUsed || 0),
    Boolean(options.settings?.printShowCustomerBalance !== false),
    String(s.customerLoyaltyPoints ?? s.customer?.loyaltyPoints ?? s.loyaltyPointsBalance ?? ''),
    String(s.onlineOrderNumber || ''),
    paymentsKey,
    itemsKey,
  ].join('~');
}

export function prestagePostedSaleReceipt(draftSale: Sale, options: PrintReceiptOptions = {}): void {
  try {
    const effectiveSettings = options.settings ?? getCachedAppSettings();
    if (effectiveSettings?.printPaymentQrOnReceipt || options.isReprint) {
      prestagedReceipt = null;
      return;
    }
    const effectiveOptions: PrintReceiptOptions = { pageSize: 'receipt', ...options, settings: effectiveSettings };
    const placeholderSale: Sale = {
      ...draftSale,
      docNo: '__ZS_PREBUILD_DOC_NO__',
      id: '__ZS_PREBUILD_DOC_NO__',
    };
    const doc = buildPostedSaleDocument(placeholderSale, effectiveOptions);
    prestagedReceipt = {
      signature: computePrestageSignature(draftSale, effectiveOptions),
      html: doc.html,
      compact: doc.compact,
      createdAt: Date.now(),
    };
  } catch {
    prestagedReceipt = null;
  }
}

export function resolvePostedSaleReceiptDocument(
  sale: Sale,
  effectiveOptions: PrintReceiptOptions,
): { html: string; compact: boolean } {
  const cachedPrestage = prestagedReceipt;
  prestagedReceipt = null;

  if (
    cachedPrestage &&
    Date.now() - cachedPrestage.createdAt < 15_000 &&
    !effectiveOptions.settings?.printPaymentQrOnReceipt &&
    !effectiveOptions.isReprint &&
    cachedPrestage.signature === computePrestageSignature(sale, effectiveOptions)
  ) {
    const finalDocNo = String(sale.docNo || sale.id || 'فاتورة بيع');
    const formattedDocNo = escapeHtml(formatReceiptText(finalDocNo, effectiveOptions.settings));
    const barcodeHtml = renderInvoiceBarcode(finalDocNo, cachedPrestage.compact, effectiveOptions.settings);
    return {
      html: cachedPrestage.html
        .split('__ZS_PREBUILD_DOC_NO__')
        .join(formattedDocNo)
        .split('<!--__ZS_PREBUILD_INVOICE_BARCODE__-->')
        .join(barcodeHtml),
      compact: cachedPrestage.compact,
    };
  }

  return buildPostedSaleDocument(sale, effectiveOptions);
}
