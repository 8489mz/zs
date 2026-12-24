import { escapeHtml } from '@/lib/browser/escape';
import { getCachedAppSettings, resolvePrintSettings } from '@/lib/browser';
import { DEFAULT_STORE_NAME } from '@/config/app-defaults';
import type { AppSettings } from '@/types/domain';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { buildReceiptDocument, getInvoiceStyles } from '@/lib/pos-printing/template';
import { printSmallReceiptDocument } from '@/lib/small-receipt-printer';

export interface VanSaleReceiptItem {
  productId: number;
  name: string;
  qty: number;
  unitPrice: number;
  lineTotal?: number;
  unitName?: string;
  consumerPrice?: number | null;
  unitOfferSavings?: number | null;
  pricingTierType?: 'cash' | 'credit' | 'offer';
  isBonus?: boolean;
}

export interface VanSaleReceiptData {
  docNo: string;
  saleId?: number;
  // INV-VAN-REP-RECEIPT-SYNC-STATUS: carried from the sale result
  // (true only for a queued offline sale); undefined on an online
  // result and on a receipt rebuilt from the server history.
  isOffline?: boolean;
  total: number;
  paymentMethod: 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash' | string;
  paidAmount?: number;
  cashPaid?: number;
  remainingCredit?: number;
  creditOwed?: number;
  customerName: string;
  customerPhone?: string;
  customerCode?: string;
  customerAddress?: string;
  customerTotalBalance?: number;
  itemsCount?: number;
  packagingBreakdown?: {
    cartonsCount?: number;
    piecesCount?: number;
    itemsCount?: number;
  };
  deliveryProofPhoto?: string;
  items?: VanSaleReceiptItem[];
  subtotal?: number;
  discount?: number;
  // INV-VAN-PRICE-LIST-WIRING: the SYSTEM cash discount portion of
  // `discount` (computed server-side from the tenant setting). The
  // screen receipt shows it as a separate "of which" line; the
  // thermal print keeps the combined discount line.
  systemCashDiscountAmount?: number;
  repName?: string;
  vehiclePlate?: string;
  warehouseName?: string;
  date?: string;
  transferReference?: string;
  autoShareWhatsApp?: boolean;
}

export type VanSaleSyncStatus = 'synced' | 'pending-sync';

// INV-VAN-REP-RECEIPT-SYNC-STATUS: the field docNo IS the ERP
// document number; what the rep could not see was whether the sale
// had reached the system. A queued offline sale is pending-sync; an
// explicit online result, or a positive server sale id (online
// result / history row), is synced. An offline placeholder id is
// negative and is never shown as a system id, and with no offline
// flag and no positive id the state is unknown (null: no badge, no
// share line) rather than a guessed "synced".
export function deriveVanSaleSyncStatus(
  receipt: Pick<VanSaleReceiptData, 'saleId' | 'isOffline'>,
): VanSaleSyncStatus | null {
  if (receipt.isOffline) return 'pending-sync';
  if (receipt.isOffline === false) return 'synced';
  if (receipt.saleId != null && receipt.saleId > 0) return 'synced';
  return null;
}

export function vanSaleSyncStatusLabel(status: VanSaleSyncStatus): string {
  return status === 'pending-sync' ? 'بانتظار المزامنة' : 'مُرحّلة للنظام';
}

export interface VanSaleBalanceBlock {
  previous: number;
  currentInvoice: number;
  paid: number;
  currentBalance: number;
}

// INV-INVOICE-PARITY-BALANCE-BLOCK-1: the customer's balance block on the
// printed receipt (Quick Sell parity). customerTotalBalance is the PRE-SALE
// balance: it is read from the customer record loaded BEFORE the sale and
// the receipt is built before any query invalidation, so it is the previous
// balance — NOT post-sale (the old WhatsApp line labelled it "remaining"
// which was wrong). current balance = previous + invoice − paid. Returns
// null when no balance is known (e.g. reprint path), and the block is hidden.
export function deriveVanSaleBalanceBlock(
  receipt: Pick<VanSaleReceiptData, 'total' | 'paidAmount' | 'cashPaid' | 'customerTotalBalance'>,
): VanSaleBalanceBlock | null {
  if (receipt.customerTotalBalance == null) return null;
  const previous = Number(receipt.customerTotalBalance);
  const currentInvoice = Number(receipt.total);
  const paid = receipt.paidAmount != null ? Number(receipt.paidAmount) : receipt.cashPaid != null ? Number(receipt.cashPaid) : 0;
  return { previous, currentInvoice, paid, currentBalance: previous + currentInvoice - paid };
}

/**
 * Offline printed balance (owner Neon package 2026-12-24): a
 * receipt printed from a queued/unsynced offline sale carries a
 * balance computed from the device snapshot, which management
 * has not seen yet — the balance statement must say so on paper
 * instead of presenting it as final. No last-sync timestamp is
 * carried in the receipt data (census 2026-12-24), so the line
 * stands alone. Online/synced receipts print nothing extra.
 */
export const VAN_OFFLINE_BALANCE_REVIEW_LINE = 'الرصيد خاضع لمراجعة الإدارة';

export function vanOfflineBalanceReviewLine(
  receipt: Pick<VanSaleReceiptData, 'isOffline'>,
): string | null {
  return receipt.isOffline ? VAN_OFFLINE_BALANCE_REVIEW_LINE : null;
}

export interface VanReceiptIdentity {
  storeName: string;
  logoData?: string;
  address?: string;
  phone?: string;
  taxNumber?: string;
}

/**
 * INV-VAN-RECEIPT-HEADER-TENANT-IDENTITY: every van receipt header is
 * the tenant/company identity from app settings (brand/store name,
 * logo, address, phone, tax number behind the same printShow* flags
 * the POS receipt honours) — never the source warehouse name, which
 * printed as the title on a real 80mm receipt (2026-12-23) because
 * callers passed sourceWarehouseName as storeName. The warehouse may
 * only appear as a small secondary line. Explicit settings (tests,
 * print wrapper) resolve purely; otherwise the cached settings plus
 * resolvePrintSettings() session/default name fallback apply.
 */
export function resolveVanReceiptIdentity(
  settings?: Partial<AppSettings> | null,
  fallbackName = 'مبيعات التوزيع الميداني',
): VanReceiptIdentity {
  const cached = settings ?? getCachedAppSettings();
  const printed = settings ? null : resolvePrintSettings();
  const printedName = String(printed?.storeName || '').trim();
  const storeName =
    String(cached.brandName || cached.storeName || '').trim() ||
    (printedName && printedName !== DEFAULT_STORE_NAME ? printedName : '') ||
    fallbackName;
  const logoData = String(cached.logoData || printed?.logoData || '').trim();
  const address = String(cached.address || printed?.address || '').trim();
  const phone = String(cached.phone || printed?.phone || '').trim();
  const taxNumber = String(cached.taxNumber || '').trim();
  return {
    storeName,
    logoData: cached.printShowLogo !== false && logoData ? logoData : undefined,
    address: cached.printShowAddress !== false && address ? address : undefined,
    phone: cached.printShowPhone !== false && phone ? phone : undefined,
    taxNumber: cached.printShowTaxNumber === true && taxNumber ? taxNumber : undefined,
  };
}


export type VanReceiptTheme = 'boxed' | 'classic' | 'ultra-compact';

export interface VanReceiptPrintOptions {
  // INV-VAN-RECEIPT-THEME: same posReceiptTheme as the cashier receipt.
  theme: VanReceiptTheme;
  showDocumentType: boolean;
  showDocumentNumber: boolean;
  showDate: boolean;
  showBranch: boolean;
  showCashier: boolean;
  showCustomer: boolean;
  showDeliveryCustomerDetails: boolean;
  showItemCount: boolean;
  showPiecesCount: boolean;
  showDiscountBreakdown: boolean;
  showPaymentMethod: boolean;
  showPaymentBreakdown: boolean;
  showInvoiceBarcode: boolean;
  showFooter: boolean;
  footerText?: string;
  transferLines: string[];
  // INV-VAN-PRINT-SETTINGS-SECTION: van-only toggles (default ON).
  // showWarehouse/showCustomerAddress already fold in the general
  // branch/delivery-details toggles, so consumers gate on these alone.
  showCustomerBalance: boolean;
  showTransferNumbers: boolean;
  showCustomerAddress: boolean;
  showRepVehicle: boolean;
  showWarehouse: boolean;
}

/**
 * INV-VAN-PRINT-SETTINGS-SECTION (compressed layout): pair two short
 * receipt facts on one printed line when they fit the paper width
 * (80mm = 48 chars, 58mm = 32); on 58mm a pair that would overflow
 * stacks as two readable lines instead of wrapping mid-fact.
 */
export function pairVanReceiptLines(
  left: string,
  right: string,
  charsPerLine: number,
): string[] {
  if (!left) return right ? [right] : [];
  if (!right) return [left];
  const paired = `${left} | ${right}`;
  return paired.length <= charsPerLine ? [paired] : [left, right];
}

// The settings schema/contracts seed walletNumber/instapayAddress with
// this placeholder when the tenant never set them (same value the POS
// kiosk treats as unset); it must never print as the shop's number.
export const VAN_RECEIPT_TRANSFER_PLACEHOLDER = '01018017523';
// Only the schema placeholder (523) counts as unset, in local, +20 and
// 0020 forms. The 522 number is the owner's own genuine number he typed
// (owner correction 2026-12-24) — it displays and prints normally.
export const VAN_RECEIPT_TRANSFER_PLACEHOLDERS = ['01018017523'];
export function isVanTransferPlaceholder(value: unknown): boolean {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  const local = digits.startsWith('0020') ? `0${digits.slice(4)}` : digits.startsWith('20') && digits.length === 12 ? `0${digits.slice(2)}` : digits;
  return VAN_RECEIPT_TRANSFER_PLACEHOLDERS.includes(local);
}

/**
 * The van receipt honours the SAME general printing settings as the
 * cashier receipt (owner decision 2026-12-24 — the warehouse sells
 * from POS and through reps, so one settings place controls both),
 * plus the van-only box inside that same place
 * (INV-VAN-PRINT-SETTINGS-SECTION): customer balance statement,
 * transfer numbers, customer address, item count, rep vehicle and
 * warehouse, all default ON; unchecking hides the item from van
 * printing only. The van item-count toggle alone governs the van
 * receipt (the general item-count toggle governs the cashier
 * receipt), so the two never fight. Transfer numbers print only
 * when the tenant genuinely set them (schema placeholder counts as
 * unset) and the van transfer toggle is on.
 */
export function resolveVanReceiptPrintOptions(
  settings?: Partial<AppSettings> | null,
): VanReceiptPrintOptions {
  const cached = settings ?? getCachedAppSettings();
  // A toggle OFF can arrive as boolean false or, from older/imported
  // settings rows, the string/number forms "false"/0 — all mean off.
  // In particular vanPrintShowWarehouse=false hides the warehouse
  // line even when the general branch/warehouse toggles stay on.
  const on = (value: unknown) =>
    value !== false && value !== 'false' && value !== 0 && value !== '0';
  const cleanTransfer = (value: unknown) => {
    const text = String(value || '').trim();
    return text && !isVanTransferPlaceholder(text) ? text : '';
  };
  const wallet = cleanTransfer(cached.walletNumber);
  const instapay = cleanTransfer(cached.instapayAddress);
  const walletLabel = String(cached.walletProviderName || '').trim() || 'محفظة إلكترونية';
  const showTransferNumbers = on(cached.vanPrintShowTransferNumbers);
  const theme: VanReceiptTheme =
    cached.posReceiptTheme === 'boxed' || cached.posReceiptTheme === 'ultra-compact'
      ? cached.posReceiptTheme
      : 'classic';
  return {
    theme,
    showDocumentType: on(cached.printShowDocumentType),
    showDocumentNumber: on(cached.printShowDocumentNumber),
    showDate: on(cached.printShowDate),
    showBranch: on(cached.printShowBranch),
    showCashier: on(cached.printShowCashier),
    showCustomer: on(cached.printShowCustomer),
    showDeliveryCustomerDetails: on(cached.printShowDeliveryCustomerDetails),
    showItemCount: on(cached.vanPrintShowItemCount),
    showPiecesCount: on(cached.printShowPiecesCount),
    showDiscountBreakdown: on(cached.printShowDiscountBreakdown),
    showPaymentMethod: on(cached.printShowPaymentMethod),
    showPaymentBreakdown: on(cached.printShowPaymentBreakdown),
    showInvoiceBarcode: on(cached.printShowInvoiceBarcode),
    showFooter: on(cached.printShowFooter),
    footerText:
      on(cached.printShowFooter) && String(cached.invoiceFooter || '').trim()
        ? String(cached.invoiceFooter).trim()
        : undefined,
    transferLines: showTransferNumbers
      ? [
          ...(wallet ? [`تحويل ${walletLabel}: ${wallet}`] : []),
          ...(instapay ? [`تحويل إنستاباي: ${instapay}`] : []),
        ]
      : [],
    showCustomerBalance: on(cached.vanPrintShowCustomerBalance),
    showTransferNumbers,
    showCustomerAddress:
      on(cached.printShowDeliveryCustomerDetails) &&
      on(cached.vanPrintShowCustomerAddress),
    showRepVehicle: on(cached.vanPrintShowRepVehicle),
    showWarehouse: on(cached.printShowBranch) && on(cached.vanPrintShowWarehouse),
  };
}

/** Western digits, no seconds — the printed date read ٢٠٢٦/١٢/٢٣ ١٠:١٣:٠٢ م. */
export function formatVanReceiptDateTime(value?: string | Date): {
  dateStr: string;
  timeStr: string;
  dateTimeStr: string;
} {
  const now = value ? new Date(value) : new Date();
  // ar-EG inserts invisible RTL marks (U+200F) between date parts;
  // strip them so the printed line is plain 23/12/2026 08:13 م.
  const stripBidiMarks = (value: string) => value.replace(/[‎‏]/g, '');
  const dateStr = stripBidiMarks(
    now.toLocaleDateString('ar-EG-u-nu-latn', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }),
  );
  const timeStr = stripBidiMarks(
    now.toLocaleTimeString('ar-EG-u-nu-latn', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }),
  );
  return { dateStr, timeStr, dateTimeStr: `${dateStr} ${timeStr}` };
}

/** Total quantity with its unit when every line shares one unit name. */
export function formatVanReceiptTotalQty(
  items: Array<{ qty: number; unitName?: string }>,
): string {
  const totalQty = items.reduce((sum, it) => sum + Number(it.qty || 0), 0);
  const units = new Set(
    items.map((it) => String(it.unitName || '').trim()).filter(Boolean),
  );
  // Qty always carries a unit; generic وحدة only when none is known.
  const unit = units.size === 1 ? [...units][0] : units.size === 0 && items.length > 0 ? 'وحدة' : '';
  return unit ? `${totalQty} ${unit}` : `${totalQty}`;
}

/** Compact money for item columns: 125 / 105.5 / 99.75, never 125.00. */
export function formatVanReceiptCompactMoney(value: number): string {
  return Number(value || 0)
    .toFixed(2)
    .replace(/\.?0+$/, '');
}

/**
 * INV-VAN-RECEIPT-ONE-LINE-ITEM (owner order 2026-12-24, photo of the
 * printed receipt): every item is exactly ONE printed line in table
 * columns (الصنف | الكمية | السعر | الإجمالي) on the native/iOS lines
 * and ESC/POS bytes — the old two-line item (name, then qty x price =
 * total) made a 10-20 item invoice very long. The name ellipsizes
 * inside its column; qty (with its unit attached), price and total
 * always stay on the line. Bonus/consumer markers ride inline in the
 * name field, never on a second line.
 */
export function formatVanReceiptItemLine(
  item: {
    name: string;
    qty: number;
    unitName?: string;
    unitPrice: number;
    lineTotal?: number;
    isBonus?: boolean;
    consumerPrice?: number | null;
  },
  charsPerLine: number,
  options: { showConsumerPrice?: boolean } = {},
): string {
  const qtyStr = `${item.qty}${String(item.unitName || '').trim() || 'وحدة'}`;
  const priceStr = item.isBonus
    ? '0'
    : formatVanReceiptCompactMoney(item.unitPrice);
  const totalStr = item.isBonus
    ? '0'
    : formatVanReceiptCompactMoney(
        item.lineTotal != null ? item.lineTotal : item.qty * item.unitPrice,
      );
  const suffix = `${qtyStr} ${priceStr} ${totalStr}`;
  const marker = item.isBonus
    ? ' [بونص]'
    : options.showConsumerPrice &&
        item.consumerPrice != null &&
        Number(item.consumerPrice) > 0
      ? ` (مستهلك ${formatVanReceiptCompactMoney(Number(item.consumerPrice))}${Number(item.consumerPrice) > Number(item.unitPrice) ? ` هامش ${formatVanReceiptCompactMoney(Number(item.consumerPrice) - Number(item.unitPrice))}` : ''})`
      : '';
  const nameWidth = Math.max(4, charsPerLine - suffix.length - 1 - marker.length);
  const rawName = String(item.name || '').trim();
  const name =
    rawName.length > nameWidth
      ? `${rawName.slice(0, Math.max(1, nameWidth - 1)).trimEnd()}…`
      : rawName;
  return `${`${name}${marker}`.padEnd(nameWidth + marker.length)} ${suffix}`;
}

/**
 * One-line item, shrink before truncation (owner order 2026-12-24):
 * the HTML item name steps its font down as the name grows, so as
 * much of the name as possible fits its column before the ellipsis
 * cuts it. Short names keep the table's base size.
 */
export function vanReceiptItemNameFontSizePx(name: string): number {
  const length = String(name || '').trim().length;
  if (length <= 26) return 8.5;
  if (length <= 34) return 8;
  if (length <= 44) return 7.5;
  return 7;
}

/**
 * INV-VAN-RECEIPT-POS-TEMPLATE (owner 2026-12-24: why does the rep
 * receipt not use the cashier engine?): the van sale HTML receipt now
 * renders through the SAME POS cashier template (buildReceiptDocument
 * + getInvoiceStyles) — same header, meta panel, items table, totals,
 * payment breakdown, barcode, theme and print toggles — instead of a
 * second hand-built HTML engine that drifted from the cashier look
 * on every change. Van-only facts ride the template's additive hooks:
 * rep/vehicle/warehouse as extra meta rows (paired two per line),
 * packaging + customer balance statement + transfer numbers +
 * branding as extra sections, footerOverride so an empty tenant
 * footer prints no default thanks line. Native raster / ESC-POS
 * cannot consume HTML and the POS engine has no line builder, so
 * those paths render buildVanReceiptSectionLines below — one shared
 * section model (same order, labels, toggles) feeding both the
 * native lines and the ESC/POS bytes.
 */
export function buildVanSalePosDocument(
  receipt: VanSaleReceiptData,
  options: {
    identity?: VanReceiptIdentity;
    settings?: Partial<AppSettings> | null;
    warehouseName?: string;
    currency?: string;
    showConsumerPrice?: boolean;
  } = {},
) {
  const identity = options.identity ?? resolveVanReceiptIdentity(options.settings);
  const warehouseName = (options.warehouseName || receipt.warehouseName || '').trim();
  const currency = options.currency || getGlobalCurrencySymbol();
  const showConsumerPrice = options.showConsumerPrice === true;
  const print = resolveVanReceiptPrintOptions(options.settings);
  const baseSettings = options.settings ?? getCachedAppSettings();
  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);
  const balance = deriveVanSaleBalanceBlock(receipt);
  const paidCash = receipt.paidAmount != null ? receipt.paidAmount : (receipt.cashPaid != null ? receipt.cashPaid : 0);
  const remainingDebt = receipt.remainingCredit != null ? receipt.remainingCredit : (receipt.creditOwed != null ? receipt.creditOwed : Math.max(0, Number(receipt.total) - paidCash));
  const isSplit = receipt.paymentMethod === 'split';
  const paymentMethodLabel =
    receipt.paymentMethod === 'cash' ? 'نقدي (مسلم للمندوب)'
    : receipt.paymentMethod === 'card' ? 'شبكة / فيزا'
    : receipt.paymentMethod === 'instapay' ? `تحويل بنكي / إنستاباي${receipt.transferReference ? ` (${receipt.transferReference})` : ''}`
    : receipt.paymentMethod === 'vodafone_cash' ? `محفظة إلكترونية${receipt.transferReference ? ` (${receipt.transferReference})` : ''}`
    : isSplit ? 'دفع مركب (نقدي + آجل)'
    : 'آجل (على حساب العميل)';
  const paymentStatusLabel =
    receipt.paymentMethod === 'cash' ? 'تم التحصيل نقداً'
    : receipt.paymentMethod === 'card' ? 'مدفوع بالشبكة'
    : receipt.paymentMethod === 'instapay' ? 'محول عبر إنستاباي'
    : receipt.paymentMethod === 'vodafone_cash' ? 'محول عبر محفظة إلكترونية'
    : isSplit ? 'دفع مركب (جزء كاش)'
    : 'سجلت كمديونية آجلة';

  const packaging = receipt.packagingBreakdown;
  const extraSectionsHtml = `
    ${packaging ? `<section class="invoice-card compact"><div style="display:flex;justify-content:space-between;font-size:9.5px;font-weight:700;"><span>تفقيط الطرود:</span><span>${packaging.cartonsCount ? `${packaging.cartonsCount} كرتونة | ` : ''}${packaging.piecesCount ? `${packaging.piecesCount} قطعة | ` : ''}${packaging.itemsCount || (receipt.items?.length ?? 1)} بنود</span></div></section>` : ''}
    ${balance && print.showCustomerBalance ? `
    <section class="invoice-card compact" style="border:1px solid #000;border-radius:4px;padding:3px 6px;">
      <div style="font-size:10.5px;font-weight:800;text-align:center;border-bottom:1px dashed #000;padding-bottom:1px;margin-bottom:2px;">كشف حساب العميل</div>
      <div style="display:flex;justify-content:space-between;gap:6px;font-size:9.5px;"><span>رصيد سابق: <b>${balance.previous.toFixed(2)}</b></span><span>فاتورة حالية: <b>${balance.currentInvoice.toFixed(2)}</b></span></div>
      <div style="display:flex;justify-content:space-between;gap:6px;font-size:9.5px;border-top:1px dashed #000;padding-top:2px;"><span>المدفوع: <b>${balance.paid.toFixed(2)}</b></span><span style="font-size:10.5px;font-weight:800;">الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ${escapeHtml(currency)}</span></div>
      ${vanOfflineBalanceReviewLine(receipt) ? `<div style="text-align:center;font-size:9.5px;font-weight:800;border-top:1px dashed #000;padding-top:2px;">${escapeHtml(VAN_OFFLINE_BALANCE_REVIEW_LINE)}</div>` : ''}
    </section>` : ''}
    <section class="invoice-card compact" style="text-align:center;">
      ${print.transferLines.map((line) => `<div style="font-weight:700;">${escapeHtml(line)}</div>`).join('')}
      <div style="font-size:8px;color:#777;">منظومة زد لإدارة التوزيع والجملة</div>
    </section>`;

  const settings: Partial<AppSettings> = {
    ...baseSettings,
    brandName: identity.storeName,
    storeName: identity.storeName,
    logoData: identity.logoData || '',
    phone: identity.phone || '',
    address: identity.address || '',
    taxNumber: identity.taxNumber || '',
    printShowLogo: Boolean(identity.logoData),
    printShowPhone: Boolean(identity.phone),
    printShowAddress: Boolean(identity.address),
    printShowTaxNumber: Boolean(identity.taxNumber),
    posReceiptTheme: print.theme,
    printCompactReceipt: true,
    printShowDocumentType: print.showDocumentType,
    printShowDocumentNumber: print.showDocumentNumber,
    printShowDate: print.showDate,
    printShowCustomer: print.showCustomer,
    printShowDeliveryCustomerDetails: print.showDeliveryCustomerDetails,
    printShowCashier: false,
    printShowBranch: false,
    printShowLocation: false,
    printShowOrderType: false,
    printShowItemCount: print.showItemCount,
    printShowPiecesCount: print.showPiecesCount,
    printShowDiscountBreakdown: print.showDiscountBreakdown,
    printShowPaymentMethod: print.showPaymentMethod,
    printShowPaymentBreakdown: print.showPaymentBreakdown,
    printShowInvoiceBarcode: print.showInvoiceBarcode,
    printShowFooter: Boolean(print.footerText),
    invoiceFooter: print.footerText || '',
    printShowTax: false,
    printNumberFormat: baseSettings.printNumberFormat || 'english',
  };

  const items = (receipt.items || []).map((it) => ({
    name: `${it.name}${it.isBonus ? ' [بونص]' : showConsumerPrice && it.consumerPrice != null && Number(it.consumerPrice) > 0 ? ` (مستهلك ${formatVanReceiptCompactMoney(Number(it.consumerPrice))}${Number(it.consumerPrice) > Number(it.unitPrice) ? ` هامش ${formatVanReceiptCompactMoney(Number(it.consumerPrice) - Number(it.unitPrice))}` : ''})` : it.unitOfferSavings != null && Number(it.unitOfferSavings) > 0 ? ` (وفر ${formatVanReceiptCompactMoney(Number(it.unitOfferSavings))})` : ''}`,
    qty: it.qty,
    unitName: String(it.unitName || '').trim() || 'وحدة',
    price: it.isBonus ? 0 : Number(it.unitPrice),
    total: it.isBonus ? 0 : Number(it.lineTotal != null ? it.lineTotal : it.qty * it.unitPrice),
  }));

  const document = buildReceiptDocument({
    pageSize: 'receipt',
    settings,
    documentLabel: 'فاتورة مبيعات',
    documentNumber: receipt.docNo,
    dateText: `${dateStr} ${timeStr}`,
    customerName: `${receipt.customerName}${receipt.customerCode ? ` (${receipt.customerCode})` : ''}`,
    customerPhone: receipt.customerPhone,
    customerAddress: print.showCustomerAddress ? receipt.customerAddress : undefined,
    paymentType: receipt.paymentMethod,
    paymentText: paymentMethodLabel,
    items,
    subtotal: receipt.subtotal != null ? Number(receipt.subtotal) : Number(receipt.total) + Number(receipt.discount || 0),
    discount: Number(receipt.discount || 0),
    taxAmount: 0,
    total: Number(receipt.total),
    paidAmount: paidCash,
    payments: isSplit
      ? [
          { paymentChannel: 'cash', amount: paidCash },
          ...(remainingDebt > 0 ? [{ paymentChannel: 'credit', amount: remainingDebt }] : []),
        ]
      : undefined,
    extraMetaRows: [
      ...(print.showCashier ? [{ label: 'المندوب', value: receipt.repName || 'مندوب التوزيع' }] : []),
      ...(print.showRepVehicle && receipt.vehiclePlate ? [{ label: 'السيارة', value: receipt.vehiclePlate }] : []),
      ...(print.showWarehouse && warehouseName && warehouseName !== identity.storeName ? [{ label: 'المستودع', value: warehouseName }] : []),
      ...(print.showPaymentBreakdown ? [{ label: 'حالة الدفع', value: paymentStatusLabel }] : []),
      ...(!receipt.items?.length && print.showItemCount ? [{ label: 'عدد الأصناف', value: String(receipt.itemsCount || 1) }] : []),
    ],
    extraSectionsHtml,
    metaPaired: true,
    footerOverride: print.footerText ?? null,
    compactQtyUnitInline: true,
    compactItemNameFontSizePx: vanReceiptItemNameFontSizePx,
    piecesUnitLabel: (() => {
      const units = new Set((receipt.items || []).map((it) => String(it.unitName || '').trim()).filter(Boolean));
      return units.size === 1 ? [...units][0] : 'وحدة';
    })(),
  });

  return { document, print, identity, warehouseName, balance, paidCash, remainingDebt };
}

export function buildVanSaleThermalReceiptHtml(
  receipt: VanSaleReceiptData,
  options: {
    identity?: VanReceiptIdentity;
    settings?: Partial<AppSettings> | null;
    warehouseName?: string;
    currency?: string;
    showConsumerPrice?: boolean;
  } = {},
): string {
  const { document, print } = buildVanSalePosDocument(receipt, options);
  return `<style>${getInvoiceStyles(document.compact)}</style><div data-van-receipt-theme="${print.theme}">${document.html}</div>`;
}

/**
 * INV-VAN-BLUETOOTH-POS-ENGINE (owner correction 2026-12-24: no
 * image-render hack): Bluetooth raster lines are built from the
 * SAME POS cashier document model that produces the HTML — same
 * builder, same settings object, same theme/meta/items/totals —
 * with the boxed theme drawn as section frames, exactly the
 * sections the cashier template frames. Van-only balance/transfer
 * sections come from the shared section model. No divergent
 * van-specific rendering remains on this path.
 */
export function buildVanReceiptPrintLinesFromPosEngine(
  receipt: VanSaleReceiptData,
  width: '58mm' | '80mm',
  options: { warehouseName?: string; showConsumerPrice?: boolean; settings?: Partial<AppSettings> | null } = {},
): Array<{ text: string; align?: 'left' | 'center' | 'right'; bold?: boolean; size?: 'small' | 'normal' | 'large'; noWrap?: boolean; imageData?: string }> {
  const { document, print, identity } = buildVanSalePosDocument(receipt, options);
  const model = document.model;
  const chars = width === '80mm' ? 48 : 32;
  const frame = '+'.concat('-'.repeat(chars - 2), '+');
  const boxed = model.theme === 'boxed';
  const ultra = model.theme === 'ultra-compact';
  const lines: Array<{ text: string; align?: 'left' | 'center' | 'right'; bold?: boolean; size?: 'small' | 'normal' | 'large'; noWrap?: boolean; imageData?: string }> = [];
  const push = (text: string, extra: Record<string, unknown> = {}) => lines.push({ text, align: 'right', ...extra });
  const section = (body: () => void) => {
    if (boxed) push(frame, { align: 'center', size: 'small' });
    body();
    if (boxed) push(frame, { align: 'center', size: 'small' });
    else if (!ultra) push('-'.repeat(width === '80mm' ? 36 : 24), { align: 'center' });
  };
  if (identity.logoData) push('', { align: 'center', imageData: identity.logoData });
  section(() => {
    push(identity.storeName, { bold: true, align: 'center', size: 'large', noWrap: true });
    if (identity.phone) push(`هاتف: ${identity.phone}`, { align: 'center', size: 'small' });
    if (identity.address) push(identity.address, { align: 'center', size: 'small' });
    if (identity.taxNumber) push(`الرقم الضريبي: ${identity.taxNumber}`, { align: 'center', size: 'small' });
  });
  section(() => {
    // Meta rows straight from the POS model, paired two per line.
    const rows = model.metaRows.filter((r) => r.label || r.value);
    for (let i = 0; i < rows.length; i += 2) {
      const a = `${rows[i].label}: ${rows[i].value}`;
      const b = rows[i + 1] ? `${rows[i + 1].label}: ${rows[i + 1].value}` : '';
      for (const line of pairVanReceiptLines(a, b, chars + 16)) push(line, { size: 'small', noWrap: true });
    }
  });
  section(() => {
    push('الصنف | الكمية السعر الإجمالي', { bold: true });
    for (const it of model.items) {
      push(formatVanReceiptItemLine(
        { name: String(it.name || ''), qty: Number(it.qty || 0), unitName: it.unitName, unitPrice: Number(it.price || 0), lineTotal: Number(it.total || 0) },
        chars,
        { showConsumerPrice: options.showConsumerPrice === true },
      ), { noWrap: true });
    }
    if (print.showItemCount || print.showPiecesCount) {
      push([
        ...(print.showItemCount ? [`عدد الأصناف: ${model.items.length}`] : []),
        ...(print.showPiecesCount ? [`إجمالي الكمية: ${formatVanReceiptTotalQty(model.items.map((it) => ({ qty: Number(it.qty || 0), unitName: it.unitName })))}`] : []),
      ].join(' | '));
    }
  });
  section(() => {
    if (print.showDiscountBreakdown && model.discount > 0) {
      push(`الإجمالي قبل الخصم: ${model.subtotal.toFixed(2)} ج.م`);
      push(`خصم / وفر العروض: ${model.discount.toFixed(2)} ج.م`);
    }
    push(`صافي الفاتورة: ${model.total.toFixed(2)} ج.م`, { bold: true, size: ultra ? 'normal' : 'large' });
    if (print.showPaymentMethod) push(`الدفع: ${model.paymentText}`);
  });
  const sections = buildVanReceiptSectionLines(
    {
      companyName: identity.storeName, warehouseName: options.warehouseName || receipt.warehouseName,
      invoiceNo: receipt.docNo, repName: receipt.repName || '', customerName: receipt.customerName,
      dateStr: '', items: [], subtotal: model.subtotal, discount: model.discount, total: model.total,
      paymentMethod: receipt.paymentMethod, paidAmount: receipt.paidAmount ?? receipt.cashPaid,
      customerTotalBalance: receipt.customerTotalBalance, remainingBalance: receipt.remainingCredit,
      isOffline: receipt.isOffline,
    },
    print, chars, options.showConsumerPrice === true,
  );
  if (sections.balance.length || sections.balanceBold.length) {
    section(() => {
      sections.balance.forEach((line) => push(line, { size: 'small' }));
      sections.balanceBold.forEach((line) => push(line, { bold: true }));
    });
  }
  sections.transfer.forEach((line) => push(line, { bold: true, align: 'center' }));
  if (print.footerText) push(print.footerText, { align: 'center' });
  push(sections.branding, { align: 'center', size: 'small' });
  return lines;
}

export interface VanReceiptSectionLineData {
  companyName?: string;
  companyAddress?: string;
  companyPhone?: string;
  taxNumber?: string;
  warehouseName?: string;
  invoiceNo: string;
  repName: string;
  customerName: string;
  customerCode?: string;
  customerPhone?: string;
  customerAddress?: string;
  vehiclePlate?: string;
  dateStr: string;
  items: Array<{ name: string; qty: number; unitName?: string; unitPrice: number; lineTotal: number; isBonus?: boolean; consumerPrice?: number | null }>;
  subtotal: number;
  discount: number;
  total: number;
  paymentMethod: string;
  paidAmount?: number;
  cashPaid?: number;
  customerTotalBalance?: number;
  remainingBalance?: number;
  isOffline?: boolean;
}

export interface VanReceiptSectionLines {
  header: string[];
  meta: string[];
  itemHeader: string;
  items: string[];
  count: string[];
  discount: string[];
  netTotal: string;
  savings: string[];
  payment: string[];
  paymentBreakdown: string[];
  balance: string[];
  balanceBold: string[];
  transfer: string[];
  footer: string[];
  branding: string;
}

/**
 * One section model for every non-HTML van print path (native raster
 * lines, iOS PNG, ESC/POS bytes): same section order, labels, paired
 * compression and toggles as the POS-template HTML above, so the
 * three renderers can no longer drift apart.
 */
export function buildVanReceiptSectionLines(
  data: VanReceiptSectionLineData,
  print: VanReceiptPrintOptions,
  charsPerLine: number,
  showConsumerPrice = false,
): VanReceiptSectionLines {
  const balance = deriveVanSaleBalanceBlock(data);
  const paymentLabel =
    data.paymentMethod === 'cash' ? 'نقداً (كاش)'
    : data.paymentMethod === 'credit' ? 'آجل'
    : 'شبكة / بطاقة';
  return {
    header: [
      [data.companyName || 'فاتورة مبيعات التوزيع', data.companyPhone ? `هاتف: ${data.companyPhone}` : ''].filter(Boolean).join(' | '),
      ...pairVanReceiptLines(data.companyAddress || '', data.taxNumber ? `ضريبي: ${data.taxNumber}` : '', charsPerLine),
      ...(print.showWarehouse && data.warehouseName && data.warehouseName !== data.companyName ? [`المستودع: ${data.warehouseName}`] : []),
    ],
    meta: [
      ...pairVanReceiptLines(
        [print.showDocumentType ? 'فاتورة مبيعات' : '', print.showDocumentNumber ? `#${data.invoiceNo}` : ''].filter(Boolean).join(' '),
        print.showDate ? data.dateStr : '',
        charsPerLine + 16,
      ),
      ...pairVanReceiptLines(
        print.showCustomer ? `العميل: ${data.customerName}${data.customerCode ? ` (${data.customerCode})` : ''}` : '',
        print.showCashier ? `المندوب: ${data.repName}` : '',
        charsPerLine + 16,
      ),
      ...pairVanReceiptLines(
        print.showDeliveryCustomerDetails && data.customerPhone ? `هاتف: ${data.customerPhone}` : '',
        print.showRepVehicle && data.vehiclePlate ? `السيارة: ${data.vehiclePlate}` : '',
        charsPerLine + 16,
      ),
      ...(print.showCustomerAddress && data.customerAddress ? [`العنوان: ${data.customerAddress}`] : []),
    ],
    itemHeader: 'الصنف | الكمية السعر الإجمالي',
    items: data.items.map((item) => formatVanReceiptItemLine(item, charsPerLine, { showConsumerPrice })),
    count: print.showItemCount || print.showPiecesCount
      ? [[
          ...(print.showItemCount ? [`عدد الأصناف: ${data.items.length}`] : []),
          ...(print.showPiecesCount ? [`إجمالي الكمية: ${formatVanReceiptTotalQty(data.items)}`] : []),
        ].join(' | ')]
      : [],
    discount: print.showDiscountBreakdown && data.discount > 0
      ? [`الإجمالي قبل الخصم: ${data.subtotal.toFixed(2)} ج.م`, `خصم / وفر العروض: ${data.discount.toFixed(2)} ج.م`]
      : [],
    netTotal: `صافي الفاتورة: ${data.total.toFixed(2)} ج.م`,
    savings: print.showDiscountBreakdown && data.discount > 0
      ? [`إجمالي ما وفّرته في هذه الفاتورة: ${data.discount.toFixed(2)} ج.م`]
      : [],
    payment: pairVanReceiptLines(
      print.showPaymentMethod ? `الدفع: ${paymentLabel}` : '',
      print.showPaymentBreakdown && data.remainingBalance != null && data.remainingBalance > 0
        ? `المتبقي: ${data.remainingBalance.toFixed(2)} ج.م`
        : '',
      charsPerLine,
    ),
    paymentBreakdown: print.showPaymentBreakdown
      ? ['تفصيل المدفوعات', `${paymentLabel}: ${data.total.toFixed(2)} ج.م`]
      : [],
    balance: balance && print.showCustomerBalance
      ? [
          'كشف حساب العميل:',
          ...pairVanReceiptLines(`رصيد سابق: ${balance.previous.toFixed(2)}`, `فاتورة حالية: ${balance.currentInvoice.toFixed(2)} ج.م`, charsPerLine),
        ]
      : [],
    balanceBold: balance && print.showCustomerBalance
      ? [
          ...pairVanReceiptLines(`المدفوع: ${balance.paid.toFixed(2)}`, `الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ج.م`, charsPerLine),
          ...(vanOfflineBalanceReviewLine(data) ? [VAN_OFFLINE_BALANCE_REVIEW_LINE] : []),
        ]
      : [],
    transfer: [...print.transferLines],
    footer: print.footerText ? [print.footerText] : [],
    branding: 'منظومة زد لإدارة التوزيع والجملة',
  };
}

export function formatVanSaleShareMessage(
  receipt: VanSaleReceiptData,
  optionsOrCurrency?:
    | { identity?: VanReceiptIdentity; settings?: Partial<AppSettings> | null; currency?: string }
    | string,
): string {
  const identity =
    typeof optionsOrCurrency === 'object'
      ? (optionsOrCurrency.identity ?? resolveVanReceiptIdentity(optionsOrCurrency.settings))
      : resolveVanReceiptIdentity();
  const currency = typeof optionsOrCurrency === 'string'
    ? optionsOrCurrency
    : (typeof optionsOrCurrency === 'object' && optionsOrCurrency.currency ? optionsOrCurrency.currency : getGlobalCurrencySymbol());

  const isCash = receipt.paymentMethod === 'cash';
  const isCard = receipt.paymentMethod === 'card';
  const isSplit = receipt.paymentMethod === 'split';
  const isInstapay = receipt.paymentMethod === 'instapay';
  const isVodafoneCash = receipt.paymentMethod === 'vodafone_cash';

  const paidCash = receipt.paidAmount != null ? receipt.paidAmount : (receipt.cashPaid != null ? receipt.cashPaid : 0);
  const remainingDebt = receipt.remainingCredit != null ? receipt.remainingCredit : (receipt.creditOwed != null ? receipt.creditOwed : Math.max(0, Number(receipt.total) - paidCash));
  const balance = deriveVanSaleBalanceBlock(receipt);

  let paymentMethodLabel = 'آجل (على حساب العميل)';
  if (isCash) {
    paymentMethodLabel = 'نقدي (مسلم للمندوب)';
  } else if (isCard) {
    paymentMethodLabel = 'شبكة / فيزا';
  } else if (isInstapay) {
    paymentMethodLabel = `تحويل بنكي / إنستاباي${receipt.transferReference ? ` (مرجع: ${receipt.transferReference})` : ''}`;
  } else if (isVodafoneCash) {
    paymentMethodLabel = `محفظة إلكترونية / فودافون كاش${receipt.transferReference ? ` (مرجع: ${receipt.transferReference})` : ''}`;
  } else if (isSplit) {
    paymentMethodLabel = `دفع مركب (مسدد كاش: ${paidCash.toFixed(2)} ${currency} | متبقي آجل: ${remainingDebt.toFixed(2)} ${currency})`;
  }

  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);
  const print = resolveVanReceiptPrintOptions(
    typeof optionsOrCurrency === 'object' ? optionsOrCurrency.settings : undefined,
  );

  const lines: string[] = [`*${identity.storeName}*`];
  if (identity.address) lines.push(identity.address);
  if (identity.phone) lines.push(`هاتف: ${identity.phone}`);
  if (identity.taxNumber) lines.push(`الرقم الضريبي: ${identity.taxNumber}`);
  const syncStatus = deriveVanSaleSyncStatus(receipt);
  // Compressed pairs (INV-VAN-PRINT-SETTINGS-SECTION): invoice+date,
  // customer+rep, phone+vehicle share one WhatsApp line each.
  const pair = (left: string, right: string) =>
    [left, right].filter(Boolean).join(' | ');
  lines.push(
    pair(
      print.showDocumentType ? '*فاتورة مبيعات*' : '',
      print.showDocumentNumber ? `رقم الفاتورة: #${receipt.docNo}` : '',
    ),
    pair(
      receipt.saleId != null && receipt.saleId > 0
        ? `رقم القيد بالنظام: #${receipt.saleId}`
        : '',
      syncStatus ? `حالة المزامنة: ${vanSaleSyncStatusLabel(syncStatus)}` : '',
    ),
    ...(print.showDate ? [`التاريخ والوقت: ${dateStr} - ${timeStr}`] : []),
    pair(
      print.showCustomer
        ? `العميل: ${receipt.customerName}${receipt.customerCode ? ` [${receipt.customerCode.replace(/^#/, '')}]` : ''}`
        : '',
      print.showCashier ? `المندوب: ${receipt.repName || 'مندوب التوزيع'}` : '',
    ),
    pair(
      print.showDeliveryCustomerDetails && receipt.customerPhone
        ? `هاتف العميل: ${receipt.customerPhone}`
        : '',
      print.showRepVehicle && receipt.vehiclePlate
        ? `السيارة: ${receipt.vehiclePlate}`
        : '',
    ),
    ...(print.showCustomerAddress && receipt.customerAddress
      ? [`عنوان العميل: ${receipt.customerAddress}`]
      : []),
    ...(print.showPaymentMethod ? [`طريقة السداد: ${paymentMethodLabel}`] : []),
  );
  // Drop empty pair lines when both sides were toggled off.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) lines.splice(i, 1);
  }

  if (receipt.items && receipt.items.length > 0) {
    lines.push('', '*الأصناف والبنود:*');
    receipt.items.forEach((it) => {
      const lineTot = Number(it.lineTotal != null ? it.lineTotal : it.qty * it.unitPrice).toFixed(2);
      const unitLabel = ` ${String(it.unitName || '').trim() || 'وحدة'}`;
      if (it.isBonus) {
        lines.push(`• ${it.name} × ${it.qty}${unitLabel} [بونص مجاني 0.00]`);
      } else {
        lines.push(`• ${it.name} × ${it.qty}${unitLabel} = ${lineTot} ${currency}`);
      }
    });
  }

  if (receipt.packagingBreakdown) {
    const pkg = receipt.packagingBreakdown;
    lines.push(
      '',
      `*تفقيط الطرود:* ${pkg.cartonsCount ? `${pkg.cartonsCount} كرتونة | ` : ''}${pkg.piecesCount ? `${pkg.piecesCount} قطعة | ` : ''}${pkg.itemsCount || 1} بنود`
    );
  }

  if (receipt.items && receipt.items.length > 0 && (print.showItemCount || print.showPiecesCount)) {
    lines.push(
      [
        ...(print.showItemCount ? [`عدد الأصناف: ${receipt.items.length}`] : []),
        ...(print.showPiecesCount
          ? [`إجمالي الكمية: ${formatVanReceiptTotalQty(receipt.items)}`]
          : []),
      ].join(' | '),
    );
  }
  lines.push('');
  if (print.showDiscountBreakdown && receipt.subtotal != null && (receipt.discount ?? 0) > 0) {
    lines.push(`المجموع الفرعي (قبل الخصم): ${Number(receipt.subtotal).toFixed(2)} ${currency}`);
  }
  if (print.showDiscountBreakdown) {
    lines.push(`إجمالي الخصومات والعروض: ${Number(receipt.discount || 0).toFixed(2)} ${currency}`);
  }
  lines.push(`*الإجمالي المطلوب:* ${Number(receipt.total).toFixed(2)} ${currency}`);

  // INV-INVOICE-PARITY-BALANCE-BLOCK-1: same four-line block as the printed
  // receipt; the old single line labelled the PRE-SALE balance "remaining".
  if (balance && print.showCustomerBalance) {
    lines.push(
      `رصيد سابق: ${balance.previous.toFixed(2)} | فاتورة حالية: ${balance.currentInvoice.toFixed(2)} ${currency}`,
    );
    lines.push(
      `المدفوع: ${balance.paid.toFixed(2)} | *الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ${currency}*`,
    );
    const offlineReviewLine = vanOfflineBalanceReviewLine(receipt);
    if (offlineReviewLine) lines.push(offlineReviewLine);
  }

  lines.push('', ...print.transferLines, ...(print.footerText ? [print.footerText] : []));

  return lines.join('\n');
}

export function printVanSaleThermalReceipt(
  receipt: VanSaleReceiptData,
  options: {
    identity?: VanReceiptIdentity;
    warehouseName?: string;
    widthMm?: number;
    currency?: string;
    showConsumerPrice?: boolean;
    settings?: AppSettings;
  } = {},
): void {
  const { widthMm = 80, identity, warehouseName, currency } = options;
  // INV-INVOICE-PARITY-CONSUMER-PRICE-1: default OFF — the customer's paper
  // hides consumer price + shop margin unless the owner turns the setting on.
  const showConsumerPrice =
    options.showConsumerPrice ??
    options.settings?.printShowConsumerPriceOnReceipt ??
    getCachedAppSettings()?.printShowConsumerPriceOnReceipt ??
    false;
  const html = buildVanSaleThermalReceiptHtml(receipt, {
    identity,
    settings: options.settings,
    warehouseName,
    currency,
    showConsumerPrice,
  });

  printSmallReceiptDocument(html, {
    title: `فاتورة #${receipt.docNo}`,
    widthMm,
    fontSizePx: 10.5,
    autoClose: true,
  });
}
