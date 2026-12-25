import { getCachedAppSettings, resolvePrintSettings } from '@/lib/browser';
import { DEFAULT_STORE_NAME } from '@/config/app-defaults';
import type { AppSettings } from '@/types/domain';
import { getCurrencySymbol, getGlobalCurrencySymbol } from '@/lib/currencies';
import { isPrintToggleOn } from '@/lib/pos-printing/shared';
import {
  buildReceiptDocument,
  getInvoiceStyles,
  type PosReceiptDocumentModel,
  type PosReceiptExtraSection,
} from '@/lib/pos-printing/template';
import { buildReceiptLinesFromPosModel, type PosReceiptLine } from '@/lib/pos-printing/model-lines';
import { printSmallReceiptDocument } from '@/lib/small-receipt-printer';
import { correctedNow, resolveVanTimezone } from './van-clock';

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
  // Unified toggle coercion (same helper as POS cashier getPrintOption):
  // false / "false" / 0 / "0" all mean OFF. In particular turning OFF
  // vanPrintShowWarehouse OR general printShowLocation OR printShowBranch
  // hides the warehouse line across every print/share surface.
  const on = (value: unknown) => isPrintToggleOn(value, true);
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
    showWarehouse:
      on(cached.printShowBranch) &&
      on(cached.printShowLocation) &&
      on(cached.vanPrintShowWarehouse),
  };
}

/** Western digits, no seconds — the printed date read ٢٠٢٦/١٢/٢٣ ١٠:١٣:٠٢ م. */
export function formatVanReceiptDateTime(value?: string | Date): {
  dateStr: string;
  timeStr: string;
  dateTimeStr: string;
} {
  const now = value ? new Date(value) : correctedNow();
  const timeZone = resolveVanTimezone();
  // ar-EG inserts invisible RTL marks (U+200F) between date parts;
  // strip them so the printed line is plain 23/12/2026 08:13 م.
  const stripBidiMarks = (value: string) => value.replace(/[‎‏]/g, '');
  const dateStr = stripBidiMarks(
    now.toLocaleDateString('ar-EG-u-nu-latn', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }),
  );
  const timeStr = stripBidiMarks(
    now.toLocaleTimeString('ar-EG-u-nu-latn', {
      timeZone,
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
  // Real unit names only (owner): group qty per unit, never invent
  // a generic وحدة when the unit is unknown.
  const byUnit = new Map<string, number>();
  for (const it of items) {
    const unit = String(it.unitName || '').trim();
    byUnit.set(unit, (byUnit.get(unit) || 0) + Number(it.qty || 0));
  }
  return [...byUnit.entries()]
    .map(([unit, qty]) => (unit ? `${qty} ${unit}` : `${qty}`))
    .join(' + ');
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
 * Uniform legible item-name font size on HTML van receipts (owner feedback
 * 2026-12-24: never shrink long names down to 7px — keep one uniform font
 * size and wrap long names cleanly across up to 2 lines).
 */
export function vanReceiptItemNameFontSizePx(_name: string): number {
  return 9.5;
}

/**
 * INV-VAN-RECEIPT-UNIFIED-POS-MODEL: ONE single source of truth for
 * every van receipt output path — HTML, Web Bluetooth (Android Chrome
 * & iPhone Bluefy), Android Native APK (`VanPrinter`), iOS Share PNG,
 * and WhatsApp share. All six paths build through this POS cashier
 * engine (`buildReceiptDocument`) with van-only facts passed via
 * additive structured hooks (`extraMetaRows`, `extraSections`), so
 * any layout, theme (`boxed`/`classic`/`ultra-compact`), or printing-
 * settings change applies identically across Cashier and Van.
 */
export function buildVanSalePosDocument(
  receipt: VanSaleReceiptData,
  options: {
    identity?: VanReceiptIdentity;
    settings?: Partial<AppSettings> | null;
    print?: VanReceiptPrintOptions;
    warehouseName?: string;
    currency?: string;
    showConsumerPrice?: boolean;
    dateTextOverride?: string;
  } = {},
): {
  document: { html: string; compact: boolean; model: PosReceiptDocumentModel };
  print: VanReceiptPrintOptions;
  identity: VanReceiptIdentity;
  warehouseName: string;
  balance: VanSaleBalanceBlock | null;
  paidCash: number;
  remainingDebt: number;
  currency: string;
} {
  const baseSettings = options.settings ?? getCachedAppSettings();
  const identity = options.identity ?? resolveVanReceiptIdentity(options.settings);
  const warehouseName = (options.warehouseName || receipt.warehouseName || '').trim();
  const currency =
    options.currency ||
    (baseSettings.currency ? getCurrencySymbol(baseSettings.currency) : getGlobalCurrencySymbol());
  const showConsumerPrice = options.showConsumerPrice === true;
  const print = options.print ?? resolveVanReceiptPrintOptions(options.settings);
  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);
  const dateText = options.dateTextOverride || `${dateStr} ${timeStr}`;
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
  const extraSections: PosReceiptExtraSection[] = [];
  // Only render a separate «تفقيط الطرود» card when cartons exist OR when the
  // regular «الأصناف والقطع» summary row is turned off — avoiding a redundant
  // duplicate box on simple piece-only invoices (shorter paper & faster Bluefy).
  const hasCartonsBreakdown = Boolean(packaging && Number(packaging.cartonsCount || 0) > 0);
  const itemsSummaryAlreadyShown = Boolean(
    (receipt.items?.length ?? 0) > 0 && (print.showItemCount || print.showPiecesCount),
  );
  if (packaging && (hasCartonsBreakdown || !itemsSummaryAlreadyShown)) {
    extraSections.push({
      kind: 'kv-row',
      label: 'تفقيط الطرود',
      value: `${packaging.cartonsCount ? `${packaging.cartonsCount} كرتونة | ` : ''}${packaging.piecesCount ? `${packaging.piecesCount} قطعة | ` : ''}${packaging.itemsCount || (receipt.items?.length ?? 1)} بنود`,
    });
  }
  if (balance && print.showCustomerBalance) {
    const offlineNotice = vanOfflineBalanceReviewLine(receipt);
    extraSections.push({
      kind: 'balance-box',
      title: 'كشف حساب العميل',
      rows: [
        {
          leftLabel: 'رصيد سابق',
          leftValue: balance.previous.toFixed(2),
          rightLabel: 'فاتورة حالية',
          rightValue: balance.currentInvoice.toFixed(2),
        },
        {
          leftLabel: 'المدفوع',
          leftValue: balance.paid.toFixed(2),
          rightLabel: 'الرصيد الحالي',
          rightValue: `${balance.currentBalance.toFixed(2)} ${currency}`,
          emphasizeRight: true,
        },
      ],
      ...(offlineNotice ? { notice: offlineNotice } : {}),
    });
  }
  extraSections.push({
    kind: 'center-lines',
    lines: [
      ...print.transferLines.map((text) => ({ text, bold: true })),
      { text: 'منظومة زد لإدارة التوزيع والجملة', size: 'small', muted: true },
    ],
  });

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
    printCompactReceipt: isPrintToggleOn(baseSettings.printCompactReceipt, true),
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
    // Unify all van receipt numerals to English digits (0-9) so item
    // tables, totals, dates, phones, and customer balance never mix
    // Arabic-Indic and Western digits on the same thermal slip.
    printNumberFormat: 'english',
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
    dateText,
    repRowAfterDate: print.showCashier ? { label: 'المندوب', value: receipt.repName || 'مندوب التوزيع' } : undefined,
    // Owner 2026-12-24: keep customer name concise (no trailing "(PS-1007)" code)
    // and pair Customer + Phone (without "هاتف العميل:") and Address + Payment Status
    // strictly 2-per-row so the meta box stays 3-4 compact rows instead of 7.
    customerName: receipt.customerName,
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
      ...(print.showPaymentBreakdown ? [{ label: 'حالة الدفع', value: paymentStatusLabel }] : []),
      ...(print.showRepVehicle && receipt.vehiclePlate ? [{ label: 'السيارة', value: receipt.vehiclePlate }] : []),
      ...(print.showWarehouse && warehouseName && warehouseName !== identity.storeName ? [{ label: 'المستودع', value: warehouseName }] : []),
      ...(!receipt.items?.length && print.showItemCount ? [{ label: 'عدد الأصناف', value: String(receipt.itemsCount || 1) }] : []),
    ],
    extraSections,
    metaPaired: true,
    hideCustomerAddressLabel: true,
    hideCustomerPhoneLabel: true,
    footerOverride: print.footerText ?? null,
    compactQtyUnitInline: true,
    compactItemNameFontSizePx: vanReceiptItemNameFontSizePx,
    piecesUnitLabel: (() => {
      const units = new Set((receipt.items || []).map((it) => String(it.unitName || '').trim()).filter(Boolean));
      return units.size === 1 ? [...units][0] : 'وحدة';
    })(),
  });

  return { document, print, identity, warehouseName, balance, paidCash, remainingDebt, currency };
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
 * INV-VAN-RECEIPT-UNIFIED-POS-MODEL: pure line projection of the ONE
 * PosReceiptDocumentModel produced by buildVanSalePosDocument — zero
 * duplicated section building, zero separate van engine.
 */
export function buildVanReceiptPrintLinesFromPosEngine(
  receipt: VanSaleReceiptData,
  width: '58mm' | '80mm',
  options: {
    identity?: VanReceiptIdentity;
    warehouseName?: string;
    showConsumerPrice?: boolean;
    settings?: Partial<AppSettings> | null;
    print?: VanReceiptPrintOptions;
    dateTextOverride?: string;
  } = {},
): PosReceiptLine[] {
  const { document } = buildVanSalePosDocument(receipt, options);
  return buildReceiptLinesFromPosModel(document.model, width);
}

export interface EscPosLikeVanSaleReceiptData {
  companyName?: string;
  companyAddress?: string;
  companyPhone?: string;
  logoData?: string;
  taxNumber?: string;
  customerCode?: string;
  vehiclePlate?: string;
  warehouseName?: string;
  invoiceNo: string;
  repName: string;
  customerName: string;
  customerPhone?: string;
  customerAddress?: string;
  dateStr: string;
  items: Array<{
    name: string;
    qty: number;
    unitName?: string;
    unitPrice: number;
    lineTotal: number;
    isBonus?: boolean;
    consumerPrice?: number | null;
  }>;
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

/**
 * Adapter from the legacy EscPos/Native receipt payload shape into the
 * single canonical VanSaleReceiptData + VanReceiptIdentity pair so every
 * caller (HTML, Web Bluetooth, Native APK, iOS Share, ESC/POS fallback)
 * passes through buildVanSalePosDocument -> buildReceiptDocument.
 */
export function vanSaleReceiptFromEscPosData(
  data: EscPosLikeVanSaleReceiptData,
): {
  receipt: VanSaleReceiptData;
  identity: VanReceiptIdentity;
  dateTextOverride: string;
} {
  return {
    receipt: {
      docNo: data.invoiceNo,
      total: data.total,
      subtotal: data.subtotal,
      discount: data.discount,
      paymentMethod: data.paymentMethod,
      paidAmount: data.paidAmount,
      cashPaid: data.cashPaid,
      remainingCredit: data.remainingBalance,
      customerName: data.customerName,
      customerCode: data.customerCode,
      customerPhone: data.customerPhone,
      customerAddress: data.customerAddress,
      customerTotalBalance: data.customerTotalBalance,
      repName: data.repName,
      vehiclePlate: data.vehiclePlate,
      warehouseName: data.warehouseName,
      isOffline: data.isOffline,
      items: (data.items || []).map((it, idx) => ({
        productId: idx + 1,
        name: it.name,
        qty: it.qty,
        unitName: it.unitName,
        unitPrice: it.unitPrice,
        lineTotal: it.lineTotal,
        isBonus: it.isBonus,
        consumerPrice: it.consumerPrice,
      })),
    },
    identity: {
      storeName: String(data.companyName || '').trim() || 'فاتورة مبيعات التوزيع',
      logoData: data.logoData || undefined,
      address: data.companyAddress || undefined,
      phone: data.companyPhone || undefined,
      taxNumber: data.taxNumber || undefined,
    },
    dateTextOverride: data.dateStr,
  };
}

export function formatVanSaleShareMessage(
  receipt: VanSaleReceiptData,
  optionsOrCurrency?:
    | { identity?: VanReceiptIdentity; settings?: Partial<AppSettings> | null; currency?: string }
    | string,
): string {
  const settingsArg = typeof optionsOrCurrency === 'object' ? optionsOrCurrency.settings : undefined;
  const identityArg = typeof optionsOrCurrency === 'object' ? optionsOrCurrency.identity : undefined;
  const currencyArg =
    typeof optionsOrCurrency === 'string'
      ? optionsOrCurrency
      : typeof optionsOrCurrency === 'object'
        ? optionsOrCurrency.currency
        : undefined;

  // INV-VAN-RECEIPT-UNIFIED-POS-MODEL: WhatsApp share reads identity,
  // toggles, balance box, transfer lines, and footer from the exact same
  // buildVanSalePosDocument model that drives HTML and Bluetooth thermal.
  // Internal warehouse name is intentionally excluded from customer text.
  const { document, print, paidCash, remainingDebt, currency } = buildVanSalePosDocument(receipt, {
    identity: identityArg,
    settings: settingsArg,
    currency: currencyArg,
  });
  const model = document.model;

  const isCash = receipt.paymentMethod === 'cash';
  const isCard = receipt.paymentMethod === 'card';
  const isSplit = receipt.paymentMethod === 'split';
  const isInstapay = receipt.paymentMethod === 'instapay';
  const isVodafoneCash = receipt.paymentMethod === 'vodafone_cash';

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
  const lines: string[] = [`*${model.store.name}*`];
  if (model.store.address) lines.push(model.store.address);
  if (model.store.phone) lines.push(`هاتف: ${model.store.phone}`);
  if (model.store.taxNumber) lines.push(`الرقم الضريبي: ${model.store.taxNumber}`);
  // Compressed pairs (INV-VAN-PRINT-SETTINGS-SECTION): invoice+date,
  // customer+rep, phone+vehicle share one WhatsApp line each.
  const pair = (left: string, right: string) =>
    [left, right].filter(Boolean).join(' | ');
  lines.push(
    pair(
      print.showDocumentType ? `*${model.documentLabel}*` : '',
      print.showDocumentNumber ? `رقم الفاتورة: #${receipt.docNo}` : '',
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
      ? [receipt.customerAddress]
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
      const unitName = String(it.unitName || '').trim();
      const unitLabel = unitName ? ` ${unitName}` : '';
      if (it.isBonus) {
        lines.push(`• ${it.name} × ${it.qty}${unitLabel} [بونص مجاني 0.00]`);
      } else {
        lines.push(`• ${it.name} × ${it.qty}${unitLabel} = ${lineTot} ${currency}`);
      }
    });
  }

  const packagingExtra = model.extraSections.find((s) => s.kind === 'kv-row');
  if (packagingExtra && packagingExtra.kind === 'kv-row') {
    lines.push('', `*${packagingExtra.label}:* ${packagingExtra.value}`);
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
  if (print.showDiscountBreakdown && (receipt.discount ?? 0) > 0) {
    lines.push(`إجمالي الخصومات والعروض: ${Number(receipt.discount || 0).toFixed(2)} ${currency}`);
  }
  lines.push(`*الإجمالي المطلوب:* ${Number(receipt.total).toFixed(2)} ${currency}`);

  const balanceExtra = model.extraSections.find((s) => s.kind === 'balance-box');
  if (balanceExtra && balanceExtra.kind === 'balance-box') {
    for (const row of balanceExtra.rows) {
      if (row.emphasizeRight) {
        const bal = Number(String(row.rightValue).match(/-?[0-9]+(?:\.[0-9]+)?/)?.[0] || 0);
        const wording =
          bal > 0
            ? `*اللي عليه دلوقتي: ${bal.toFixed(2)} ${currency}*`
            : bal < 0
              ? `*اللي له دلوقتي: ${Math.abs(bal).toFixed(2)} ${currency}*`
              : '*حسابه خالص، ما عليهوش حاجة*';
        lines.push(`${row.leftLabel}: ${row.leftValue} ${currency}`, wording);
      } else {
        lines.push(
          `${row.leftLabel}: ${row.leftValue} | ${row.rightLabel}: ${row.rightValue} ${currency}`,
        );
      }
    }
    if (balanceExtra.notice) lines.push(balanceExtra.notice);
  }

  const centerExtra = model.extraSections.find((s) => s.kind === 'center-lines');
  const transferTexts =
    centerExtra && centerExtra.kind === 'center-lines'
      ? centerExtra.lines.filter((l) => !l.muted).map((l) => l.text)
      : [];
  lines.push('', ...transferTexts, ...(model.footerText ? [model.footerText] : []));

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
