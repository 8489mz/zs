import { escapeHtml } from '@/lib/browser/escape';
import { getCachedAppSettings, resolvePrintSettings } from '@/lib/browser';
import { DEFAULT_STORE_NAME } from '@/config/app-defaults';
import type { AppSettings } from '@/types/domain';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { buildCode128Svg } from '@/lib/barcode';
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
  const identity = options.identity ?? resolveVanReceiptIdentity(options.settings);
  const warehouseName = (options.warehouseName || receipt.warehouseName || '').trim();
  const currency = options.currency || getGlobalCurrencySymbol();
  // INV-INVOICE-PARITY-CONSUMER-PRICE-1: consumer price + shop margin are
  // hidden by default; the owner turns them on with the
  // printShowConsumerPriceOnReceipt setting (resolved by the print wrapper).
  const showConsumerPrice = options.showConsumerPrice === true;
  const print = resolveVanReceiptPrintOptions(options.settings);
  // INV-VAN-RECEIPT-THEME: ultra-compact tightens spacing/fonts and drops
  // boxed borders; boxed wraps sections in borders; classic is unchanged.
  const ultra = print.theme === 'ultra-compact';
  const boxed = print.theme === 'boxed';
  const sectionBox = boxed
    ? 'border: 1px solid #000; border-radius: 4px; padding: 3px 6px; margin-bottom: 4px;'
    : '';

  const { dateStr, timeStr } = formatVanReceiptDateTime(receipt.date);

  let itemsHtml = '';
  if (receipt.items && receipt.items.length > 0) {
    const rows = receipt.items
      .map((it) => {
        const itemLineTotal = Number(it.lineTotal != null ? it.lineTotal : it.qty * it.unitPrice);
        // INV-VAN-RECEIPT-ONE-LINE-ITEM: one row per item, name
        // ellipsizes inside its column, markers inline, never wraps.
        const marker = it.isBonus
          ? ' <span style="font-size: 7.5px; color: #15803d;">[بونص]</span>'
          : showConsumerPrice && it.consumerPrice != null && Number(it.consumerPrice) > 0
            ? ` <span style="font-size: 7.5px; color: #1d4ed8;">(مستهلك ${formatVanReceiptCompactMoney(Number(it.consumerPrice))}${Number(it.consumerPrice) > Number(it.unitPrice) ? ` هامش ${formatVanReceiptCompactMoney(Number(it.consumerPrice) - Number(it.unitPrice))}` : ''})</span>`
            : it.unitOfferSavings != null && Number(it.unitOfferSavings) > 0
              ? ` <span style="font-size: 7.5px; color: #15803d;">(وفر ${formatVanReceiptCompactMoney(Number(it.unitOfferSavings))})</span>`
              : '';
        return `
        <tr style="border-bottom: 1px dotted #ccc;">
          <td style="text-align: right; padding: ${ultra ? '0' : '2px 0'}; font-weight: 700; font-size: ${ultra ? Math.max(6.5, vanReceiptItemNameFontSizePx(it.name) - 1) : vanReceiptItemNameFontSizePx(it.name)}px; line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
            ${escapeHtml(it.name)}${marker}
          </td>
          <td style="text-align: center; padding: ${ultra ? '0' : '2px 0'}; font-size: ${ultra ? '7.5' : '8.5'}px; white-space: nowrap;">
            ${it.qty}${escapeHtml(String(it.unitName || '').trim() || 'وحدة')}
          </td>
          <td style="text-align: center; padding: ${ultra ? '0' : '2px 0'}; font-size: ${ultra ? '7.5' : '8.5'}px; white-space: nowrap;">
            ${it.isBonus ? '0' : formatVanReceiptCompactMoney(Number(it.unitPrice))}
          </td>
          <td style="text-align: left; padding: ${ultra ? '0' : '2px 0'}; font-weight: 700; font-size: ${ultra ? '7.5' : '8.5'}px; white-space: nowrap;">
            ${it.isBonus ? '0' : formatVanReceiptCompactMoney(itemLineTotal)}
          </td>
        </tr>`;
      })
      .join('');

    // INV-INVOICE-PARITY-ITEM-COUNT-1: item count + total quantity line
    // (Quick Sell receipt photo: 15 items / 28 qty).
    const totalQty = formatVanReceiptTotalQty(receipt.items);
    itemsHtml = `
      <table style="width: 100%; border-collapse: collapse; margin: 2px 0; table-layout: fixed;">
        <thead>
          <tr style="border-bottom: 1px solid #000; font-size: 8.5px; font-weight: 800; ${boxed ? 'background: #000; color: #fff;' : ''}">
            <th style="text-align: right; padding: 2px 0;">الصنف</th>
            <th style="text-align: center; padding: 2px 0; width: 52px;">الكمية</th>
            <th style="text-align: center; padding: 2px 0; width: 48px;">السعر</th>
            <th style="text-align: left; padding: 2px 0; width: 54px;">الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
      ${print.showItemCount || print.showPiecesCount ? `
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; font-weight: 700; padding: 2px 0; border-bottom: 1px dashed #000;">
        ${print.showItemCount ? `<span>عدد الأصناف: <b>${receipt.items.length}</b></span>` : '<span></span>'}
        ${print.showPiecesCount ? `<span>إجمالي الكمية: <b>${totalQty}</b></span>` : ''}
      </div>` : ''}
    `;
  } else {
    itemsHtml = `
      <div style="text-align: center; font-size: 10px; color: #444; padding: 6px 0; border-bottom: 1px dashed #000;">
        ${print.showItemCount ? `عدد الأصناف: <b>${receipt.itemsCount || 1}</b>` : ''}
      </div>
    `;
  }

  let barcodeSvg = '';
  if (receipt.docNo && print.showInvoiceBarcode) {
    try {
      barcodeSvg = buildCode128Svg(receipt.docNo);
    } catch {}
  }

  const packaging = receipt.packagingBreakdown;
  const isCash = receipt.paymentMethod === 'cash';
  const isCard = receipt.paymentMethod === 'card';
  const isSplit = receipt.paymentMethod === 'split';
  const isInstapay = receipt.paymentMethod === 'instapay';
  const isVodafoneCash = receipt.paymentMethod === 'vodafone_cash';
  const paidCash = receipt.paidAmount != null ? receipt.paidAmount : (receipt.cashPaid != null ? receipt.cashPaid : 0);
  const remainingDebt = receipt.remainingCredit != null ? receipt.remainingCredit : (receipt.creditOwed != null ? receipt.creditOwed : Math.max(0, Number(receipt.total) - paidCash));
  const balance = deriveVanSaleBalanceBlock(receipt);

  const paymentMethodLabel =
    isCash
      ? 'نقدي (مسلم للمندوب)'
      : isCard
      ? 'شبكة / فيزا'
      : isInstapay
      ? `تحويل بنكي / إنستاباي${receipt.transferReference ? ` (${receipt.transferReference})` : ''}`
      : isVodafoneCash
      ? `محفظة إلكترونية${receipt.transferReference ? ` (${receipt.transferReference})` : ''}`
      : isSplit
      ? 'دفع مركب (نقدي + آجل)'
      : 'آجل (على حساب العميل)';

  const paymentStatusLabel = isCash
    ? 'تم التحصيل نقداً'
    : isCard
      ? 'مدفوع بالشبكة'
      : isInstapay
        ? 'محول عبر إنستاباي'
        : isVodafoneCash
          ? 'محول عبر محفظة إلكترونية'
          : isSplit
            ? 'دفع مركب (جزء كاش)'
            : 'سجلت كمديونية آجلة';

  // INV-VAN-RECEIPT-POS-LOOK-PARITY: cashier-style label/value meta rows
  // (نوع المستند / رقم الفاتورة / التاريخ / العميل / المندوب ...) for
  // boxed/classic; ultra-compact keeps the compressed paired rows.
  const metaRows: Array<[string, string]> = [
    ...(print.showDocumentType ? [['نوع المستند', 'فاتورة مبيعات'] as [string, string]] : []),
    ...(print.showDocumentNumber ? [['رقم الفاتورة', receipt.docNo] as [string, string]] : []),
    ...(print.showDate ? [['التاريخ', `${dateStr} ${timeStr}`] as [string, string]] : []),
    ...(print.showCustomer
      ? [['العميل', `${receipt.customerName}${receipt.customerCode ? ` (الكود: ${receipt.customerCode})` : ''}`] as [string, string]]
      : []),
    ...(print.showCashier ? [['المندوب', receipt.repName || 'مندوب التوزيع'] as [string, string]] : []),
    ...(print.showDeliveryCustomerDetails && receipt.customerPhone
      ? [['الهاتف', receipt.customerPhone] as [string, string]]
      : []),
    ...(print.showCustomerAddress && receipt.customerAddress
      ? [['العنوان', receipt.customerAddress] as [string, string]]
      : []),
    ...(print.showRepVehicle && receipt.vehiclePlate
      ? [['السيارة', receipt.vehiclePlate] as [string, string]]
      : []),
    ...(print.showPaymentMethod ? [['طريقة الدفع', paymentMethodLabel] as [string, string]] : []),
    ...(print.showPaymentBreakdown ? [['حالة السداد', paymentStatusLabel] as [string, string]] : []),
  ];
  const metaRowsHtml = metaRows
    .map(
      ([label, value], index) =>
        `<div style="display: flex; justify-content: space-between; gap: 6px; padding: 1px 0; ${index < metaRows.length - 1 ? `border-bottom: 1px ${boxed ? 'dashed' : 'dotted'} #999;` : ''}"><span style="font-weight: 600;">${escapeHtml(label)}:</span><span style="font-weight: 700; text-align: left;">${escapeHtml(value)}</span></div>`,
    )
    .join('');
  // Cashier «تفصيل المدفوعات» boxed payment rows.
  const paymentRows: Array<[string, number]> = print.showPaymentBreakdown
    ? [
        [paymentMethodLabel, isSplit ? paidCash : Number(receipt.total)],
        ...(isSplit && remainingDebt > 0 ? [['آجل (على حساب العميل)', remainingDebt] as [string, number]] : []),
      ]
    : [];
  const paymentBreakdownHtml = paymentRows.length
    ? `<div style="${boxed ? 'border: 1px solid #000; border-radius: 4px; padding: 3px 6px; margin-bottom: 4px;' : 'border-top: 1px dashed #000; padding-top: 2px; margin-bottom: 3px;'}">
        <div style="font-size: 10.5px; font-weight: 800; text-align: center; border-bottom: 1px dashed #000; padding-bottom: 1px; margin-bottom: 2px;">تفصيل المدفوعات</div>
        ${paymentRows.map(([label, amount]) => `<div style="display: flex; justify-content: space-between; font-size: 9.5px; padding: 1px 0;"><span>${escapeHtml(label)}</span><b>${amount.toFixed(2)} ${escapeHtml(currency)}</b></div>`).join('')}
      </div>`
    : '';

  return `
    <!-- HEADER -->
    <div data-van-receipt-theme="${print.theme}" style="text-align: center; ${boxed ? '' : 'border-bottom: 1.5px dashed #000;'} padding-bottom: ${ultra ? '1px' : '3px'}; margin-bottom: ${ultra ? '2px' : '4px'}; ${sectionBox}">
      <!-- INV-VAN-RECEIPT-POS-LOOK-PARITY: same brand row as the cashier
           receipt (logo beside the shop name, phone/address/tax centred
           under it) instead of the old centred stack. -->
      <div style="display: flex; align-items: center; justify-content: ${identity.logoData ? 'space-between' : 'center'}; gap: 8px;">
        ${identity.logoData ? `<img src="${escapeHtml(identity.logoData)}" alt="${escapeHtml(identity.storeName)}" style="max-width: 68px; max-height: 44px; object-fit: contain; display: block;" />` : ''}
        <div style="flex: 1; min-width: 0;">
          <div style="font-size: ${ultra ? '13' : '17'}px; font-weight: 900; line-height: 1.15;">
            ${escapeHtml(identity.storeName)}
          </div>
          ${identity.phone ? `<div style="font-size: 9.5px; font-weight: 700;">${escapeHtml(identity.phone)}</div>` : ''}
          ${identity.address ? `<div style="font-size: 9px;">${escapeHtml(identity.address)}</div>` : ''}
          ${identity.taxNumber ? `<div style="font-size: 9px;">الرقم الضريبي: ${escapeHtml(identity.taxNumber)}</div>` : ''}
          ${print.showWarehouse && warehouseName && warehouseName !== identity.storeName ? `<div style="font-size: 8.5px; color: #555;">المستودع: ${escapeHtml(warehouseName)}</div>` : ''}
        </div>
      </div>
    </div>

    <!-- METADATA: cashier label/value rows; ultra keeps compressed pairs -->
    ${ultra ? `<div style="font-size: ${ultra ? '9' : '10'}px; line-height: ${ultra ? '1.2' : '1.35'}; border-bottom: 1px dashed #000; padding-bottom: ${ultra ? '1px' : '3px'}; margin-bottom: ${ultra ? '1px' : '3px'}; ${sectionBox}">
      <div style="display: flex; justify-content: space-between; gap: 6px;">
        <span style="font-weight: 800;">${print.showDocumentType ? 'فاتورة مبيعات' : ''}${print.showDocumentNumber ? ` <span style="font-family: monospace;">#${escapeHtml(receipt.docNo)}</span>` : ''}</span>
        ${print.showDate ? `<span><b>التاريخ:</b> ${dateStr} ${timeStr}</span>` : ''}
      </div>
      <div style="display: flex; justify-content: space-between; gap: 6px; margin-top: 2px;">
        ${print.showCustomer ? `<span><b>العميل:</b> ${escapeHtml(receipt.customerName)}${receipt.customerCode ? ` (${escapeHtml(receipt.customerCode)})` : ''}</span>` : '<span></span>'}
        ${print.showCashier ? `<span><b>المندوب:</b> ${escapeHtml(receipt.repName || 'مندوب التوزيع')}</span>` : ''}
      </div>
      ${(print.showDeliveryCustomerDetails && receipt.customerPhone) || (print.showRepVehicle && receipt.vehiclePlate) ? `<div style="display: flex; justify-content: space-between; gap: 6px; margin-top: 2px;">
        ${print.showDeliveryCustomerDetails && receipt.customerPhone ? `<span><b>الهاتف:</b> ${escapeHtml(receipt.customerPhone)}</span>` : '<span></span>'}
        ${print.showRepVehicle && receipt.vehiclePlate ? `<span><b>السيارة:</b> ${escapeHtml(receipt.vehiclePlate)}</span>` : ''}
      </div>` : ''}
      ${print.showCustomerAddress && receipt.customerAddress ? `<div style="margin-top: 2px;"><b>العنوان:</b> ${escapeHtml(receipt.customerAddress)}</div>` : ''}
      ${print.showPaymentMethod || print.showPaymentBreakdown ? `<div style="display: flex; justify-content: space-between; gap: 6px; margin-top: 2px;">
        ${print.showPaymentMethod ? `<span><b>طريقة الدفع:</b> ${escapeHtml(paymentMethodLabel)}</span>` : '<span></span>'}
        ${print.showPaymentBreakdown ? `<span><b>حالة السداد:</b> ${paymentStatusLabel}</span>` : ''}
      </div>` : ''}
    </div>` : `<div style="font-size: 10px; line-height: 1.35; margin-bottom: 4px; ${sectionBox}">${metaRowsHtml}</div>`}

    <!-- PACKAGING BREAKDOWN -->
    ${packaging ? `
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; font-weight: 700; background: #f4f4f4; padding: 3px 5px; border-radius: 3px; margin-bottom: 5px; border: 1px dashed #999;">
        <span>تفقيط الطرود:</span>
        <span>
          ${packaging.cartonsCount ? `${packaging.cartonsCount} كرتونة | ` : ''}
          ${packaging.piecesCount ? `${packaging.piecesCount} قطعة | ` : ''}
          ${packaging.itemsCount || (receipt.items?.length ?? 1)} بنود
        </span>
      </div>
    ` : ''}

    <!-- ITEMS -->
    <div style="margin-bottom: 3px;">
      ${itemsHtml}
    </div>

    <!-- FINANCIAL SUMMARY -->
    <div style="border-top: 1.5px solid #000; border-bottom: 1.5px solid #000; padding: ${ultra ? '1px 0' : '3px 0'}; margin-bottom: ${ultra ? '2px' : '4px'}; ${sectionBox}">
      ${print.showDiscountBreakdown && receipt.subtotal != null && (receipt.discount ?? 0) > 0 ? `
        <div style="display: flex; justify-content: space-between; font-size: 9.5px; color: #444; margin-bottom: 2px;">
          <span>المجموع الفرعي (قبل الخصم):</span>
          <span>${Number(receipt.subtotal).toFixed(2)} ${escapeHtml(currency)}</span>
        </div>
      ` : ''}
      ${print.showDiscountBreakdown ? `<div style="display: flex; justify-content: space-between; font-size: 9.5px; color: ${(receipt.discount ?? 0) > 0 ? '#b91c1c' : '#333'}; font-weight: 700; margin-bottom: 3px;">
        <span>إجمالي الخصومات والعروض:</span>
        <span>${Number(receipt.discount || 0).toFixed(2)} ${escapeHtml(currency)}</span>
      </div>` : ''}
      <!-- INV-INVOICE-PARITY-NET-TOTAL-1: the net total is a big boxed line
           (Quick Sell receipt photo: boxed NET TOTAL). -->
      <div style="display: flex; justify-content: space-between; font-size: ${ultra ? '12' : '15'}px; font-weight: 800; ${ultra ? 'border-top: 1px solid #000; padding: 2px 0;' : 'border: 2px solid #000; border-radius: 4px; padding: 4px 6px;'} margin-top: ${ultra ? '1px' : '3px'};">
        <span>الإجمالي المطلوب:</span>
        <span>${Number(receipt.total).toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      ${print.showPaymentBreakdown && isSplit ? `
        <div style="display: flex; justify-content: space-between; gap: 6px; font-size: 9.5px; margin-top: 2px; color: #000;">
          <span>المدفوع نقداً: <b>${paidCash.toFixed(2)} ${escapeHtml(currency)}</b></span>
          <span>المتبقي آجل: <b>${remainingDebt.toFixed(2)} ${escapeHtml(currency)}</b></span>
        </div>
      ` : ''}
    </div>

    ${print.showDiscountBreakdown && (receipt.discount ?? 0) > 0 ? `<div style="border: 1px dashed #000; border-radius: 4px; text-align: center; font-weight: 700; font-size: 9.5px; padding: 3px 6px; margin-bottom: 4px;">إجمالي ما وفّرته في هذه الفاتورة: ${Number(receipt.discount).toFixed(2)} ${escapeHtml(currency)}</div>` : ''}
    ${paymentBreakdownHtml}

    <!-- CUSTOMER BALANCE BLOCK (INV-INVOICE-PARITY-BALANCE-BLOCK-1) -->
    ${balance && print.showCustomerBalance ? `
    <div style="${ultra ? 'border-top: 1px dashed #000; padding: 1px 0; margin-bottom: 2px;' : 'border: 1px solid #000; border-radius: 4px; padding: 3px 6px; margin-bottom: 4px;'}">
      <div style="font-size: ${ultra ? '9.5' : '10.5'}px; font-weight: 800; text-align: center; border-bottom: 1px dashed #000; padding-bottom: 1px; margin-bottom: 2px;">كشف حساب العميل</div>
      <div style="display: flex; justify-content: space-between; gap: 6px; font-size: 9.5px; margin-top: 1px;">
        <span>رصيد سابق: <b>${balance.previous.toFixed(2)}</b></span>
        <span>فاتورة حالية: <b>${balance.currentInvoice.toFixed(2)}</b></span>
      </div>
      <div style="display: flex; justify-content: space-between; gap: 6px; font-size: 9.5px; margin-top: 1px; border-top: 1px dashed #000; padding-top: 2px;">
        <span>المدفوع: <b>${balance.paid.toFixed(2)}</b></span>
        <span style="font-size: 10.5px; font-weight: 800;">الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      ${vanOfflineBalanceReviewLine(receipt) ? `<div style="text-align: center; font-size: 9.5px; font-weight: 800; border-top: 1px dashed #000; padding-top: 2px; margin-top: 2px;">${escapeHtml(VAN_OFFLINE_BALANCE_REVIEW_LINE)}</div>` : ''}
    </div>
    ` : ''}

    <!-- BARCODE -->
    ${barcodeSvg ? `
      <div style="text-align: center; margin: 4px 0 3px;">
        <div style="display: flex; justify-content: center; height: 48px; max-width: 280px; margin: 0 auto; overflow: hidden;">
          ${barcodeSvg}
        </div>
        ${print.showDocumentNumber ? `<div style="font-size: 8.5px; font-family: monospace; letter-spacing: 1px; margin-top: 1px;">
          ${escapeHtml(receipt.docNo)}
        </div>` : ''}
      </div>
    ` : ''}

    <!-- FOOTER -->
    <div style="text-align: center; font-size: 9px; color: #444; border-top: 1px dashed #000; padding-top: 4px; margin-top: 4px;">
      ${print.transferLines.map((line) => `<div style="font-weight: 700; color: #222;">${escapeHtml(line)}</div>`).join('')}
      ${print.footerText ? `<div>${escapeHtml(print.footerText)}</div>` : ''}
      <div style="font-size: 8px; color: #777; margin-top: 1px;">منظومة زد لإدارة التوزيع والجملة</div>
    </div>
  `;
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
