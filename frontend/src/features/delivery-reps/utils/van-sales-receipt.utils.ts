import { escapeHtml } from '@/lib/browser/escape';
import { getCachedAppSettings } from '@/lib/browser';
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
  storeName?: string;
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

export function buildVanSaleThermalReceiptHtml(
  receipt: VanSaleReceiptData,
  options: { storeName?: string; currency?: string; showConsumerPrice?: boolean } = {}
): string {
  const storeName = options.storeName?.trim() || 'مبيعات التوزيع الميداني';
  const currency = options.currency || getGlobalCurrencySymbol();
  // INV-INVOICE-PARITY-CONSUMER-PRICE-1: consumer price + shop margin are
  // hidden by default; the owner turns them on with the
  // printShowConsumerPriceOnReceipt setting (resolved by the print wrapper).
  const showConsumerPrice = options.showConsumerPrice === true;

  const now = receipt.date ? new Date(receipt.date) : new Date();
  const dateStr = now.toLocaleDateString('ar-EG', { year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeStr = now.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', hour12: true });

  let itemsHtml = '';
  if (receipt.items && receipt.items.length > 0) {
    const rows = receipt.items
      .map((it) => {
        const itemLineTotal = Number(it.lineTotal != null ? it.lineTotal : it.qty * it.unitPrice);
        return `
        <tr style="border-bottom: 1px dotted #ccc;">
          <td style="text-align: right; padding: 3px 0; font-weight: 700; font-size: 10px; line-height: 1.25;">
            ${escapeHtml(it.name)}
            ${showConsumerPrice && it.consumerPrice != null && Number(it.consumerPrice) > 0 ? `
              <div style="font-size: 8.5px; color: #1d4ed8; font-weight: 600; margin-top: 1px;">
                سعر المستهلك: ${Number(it.consumerPrice).toFixed(2)} ${escapeHtml(currency)}
                ${Number(it.consumerPrice) > Number(it.unitPrice) ? ` | هامش المحل: ${(Number(it.consumerPrice) - Number(it.unitPrice)).toFixed(2)}` : ''}
              </div>
            ` : ''}
            ${it.unitOfferSavings != null && Number(it.unitOfferSavings) > 0 ? `
              <div style="font-size: 8.5px; color: #15803d; font-weight: 600; margin-top: 1px;">
                وفر العرض: ${Number(it.unitOfferSavings).toFixed(2)} ${escapeHtml(currency)}
              </div>
            ` : ''}
          </td>
          <td style="text-align: center; padding: 3px 0; font-size: 10px;">
            ${it.qty}${it.unitName ? ' ' + escapeHtml(it.unitName) : ''}
          </td>
          <td style="text-align: center; padding: 3px 0; font-size: 10px;">
            ${Number(it.unitPrice).toFixed(2)}
          </td>
          <td style="text-align: left; padding: 3px 0; font-weight: 700; font-size: 10px;">
            ${itemLineTotal.toFixed(2)}
          </td>
        </tr>`;
      })
      .join('');

    // INV-INVOICE-PARITY-ITEM-COUNT-1: item count + total quantity line
    // (Quick Sell receipt photo: 15 items / 28 qty).
    const totalQty = receipt.items.reduce((sum, it) => sum + Number(it.qty || 0), 0);
    itemsHtml = `
      <table style="width: 100%; border-collapse: collapse; margin: 4px 0;">
        <thead>
          <tr style="border-bottom: 1px solid #000; font-size: 9.5px; font-weight: 800;">
            <th style="text-align: right; padding: 2px 0;">الصنف</th>
            <th style="text-align: center; padding: 2px 0; width: 42px;">الكمية</th>
            <th style="text-align: center; padding: 2px 0; width: 48px;">السعر</th>
            <th style="text-align: left; padding: 2px 0; width: 54px;">الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; font-weight: 700; padding: 2px 0; border-bottom: 1px dashed #000;">
        <span>عدد الأصناف: <b>${receipt.items.length}</b></span>
        <span>إجمالي الكمية: <b>${totalQty}</b></span>
      </div>
    `;
  } else {
    itemsHtml = `
      <div style="text-align: center; font-size: 10px; color: #444; padding: 6px 0; border-bottom: 1px dashed #000;">
        إجمالي البنود المباعة: <b>${receipt.itemsCount || 1}</b>
      </div>
    `;
  }

  let barcodeSvg = '';
  if (receipt.docNo) {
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

  return `
    <!-- HEADER -->
    <div style="text-align: center; border-bottom: 1.5px dashed #000; padding-bottom: 5px; margin-bottom: 6px;">
      <div style="font-size: 13.5px; font-weight: 800; margin-bottom: 2px; line-height: 1.2;">
        ${escapeHtml(storeName)}
      </div>
      <div style="font-size: 11px; font-weight: 700; color: #222;">
        فاتورة بيع مباشر (Van Sale)
      </div>
      <div style="font-size: 12.5px; font-weight: 800; font-family: monospace; letter-spacing: 0.5px; margin-top: 3px;">
        #${escapeHtml(receipt.docNo)}
      </div>
    </div>

    <!-- METADATA -->
    <div style="font-size: 10px; line-height: 1.4; border-bottom: 1px dashed #000; padding-bottom: 5px; margin-bottom: 5px;">
      <div style="display: flex; justify-content: space-between;">
        <span><b>التاريخ:</b> ${dateStr}</span>
        <span><b>الوقت:</b> ${timeStr}</span>
      </div>
      <div style="display: flex; justify-content: space-between; margin-top: 2px;">
        <span><b>العميل:</b> ${escapeHtml(receipt.customerName)}</span>
        ${receipt.customerCode ? `<span><b>الكود:</b> ${escapeHtml(receipt.customerCode)}</span>` : ''}
      </div>
      ${receipt.customerPhone ? `<div style="margin-top: 2px;"><b>الهاتف:</b> ${escapeHtml(receipt.customerPhone)}</div>` : ''}
      <div style="display: flex; justify-content: space-between; margin-top: 2px;">
        <span><b>المندوب:</b> ${escapeHtml(receipt.repName || 'مندوب التوزيع')}</span>
        ${receipt.vehiclePlate ? `<span><b>السيارة:</b> ${escapeHtml(receipt.vehiclePlate)}</span>` : ''}
      </div>
      <div style="display: flex; justify-content: space-between; margin-top: 2px;">
        <span><b>طريقة الدفع:</b> ${paymentMethodLabel}</span>
      </div>
    </div>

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
    <div style="margin-bottom: 6px;">
      ${itemsHtml}
    </div>

    <!-- FINANCIAL SUMMARY -->
    <div style="border-top: 1.5px solid #000; border-bottom: 1.5px solid #000; padding: 4px 0; margin-bottom: 6px;">
      ${receipt.subtotal != null && (receipt.discount ?? 0) > 0 ? `
        <div style="display: flex; justify-content: space-between; font-size: 9.5px; color: #444; margin-bottom: 2px;">
          <span>المجموع الفرعي (قبل الخصم):</span>
          <span>${Number(receipt.subtotal).toFixed(2)} ${escapeHtml(currency)}</span>
        </div>
      ` : ''}
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; color: ${(receipt.discount ?? 0) > 0 ? '#b91c1c' : '#333'}; font-weight: 700; margin-bottom: 3px;">
        <span>إجمالي الخصومات والعروض:</span>
        <span>${Number(receipt.discount || 0).toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      <!-- INV-INVOICE-PARITY-NET-TOTAL-1: the net total is a big boxed line
           (Quick Sell receipt photo: boxed NET TOTAL). -->
      <div style="display: flex; justify-content: space-between; font-size: 15px; font-weight: 800; border: 2px solid #000; border-radius: 4px; padding: 4px 6px; margin-top: 3px;">
        <span>الإجمالي المطلوب:</span>
        <span>${Number(receipt.total).toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 2px; color: #222;">
        <span>طريقة السداد:</span>
        <span style="font-weight: 800;">${escapeHtml(paymentMethodLabel)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 1px; color: #222;">
        <span>حالة السداد:</span>
        <span style="font-weight: 800;">${isCash ? 'تم التحصيل نقداً' : (receipt.paymentMethod === 'card' ? 'مدفوع بالشبكة' : (isInstapay ? 'محول عبر إنستاباي' : (isVodafoneCash ? 'محول عبر محفظة إلكترونية' : (isSplit ? 'دفع مركب (جزء كاش)' : 'سجلت كمديونية آجلة'))))}</span>
      </div>
      ${isSplit ? `
        <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 2px; color: #000;">
          <span>المدفوع نقداً للمندوب:</span>
          <span style="font-weight: 800;">${paidCash.toFixed(2)} ${escapeHtml(currency)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 1px; color: #000;">
          <span>المتبقي على حساب العميل:</span>
          <span style="font-weight: 800;">${remainingDebt.toFixed(2)} ${escapeHtml(currency)}</span>
        </div>
      ` : ''}
    </div>

    <!-- CUSTOMER BALANCE BLOCK (INV-INVOICE-PARITY-BALANCE-BLOCK-1) -->
    ${balance ? `
    <div style="border: 1px solid #000; border-radius: 4px; padding: 4px 6px; margin-bottom: 6px;">
      <div style="font-size: 10.5px; font-weight: 800; text-align: center; border-bottom: 1px dashed #000; padding-bottom: 2px; margin-bottom: 3px;">كشف حساب العميل</div>
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 1px;">
        <span>رصيد سابق:</span>
        <span>${balance.previous.toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 1px;">
        <span>فاتورة حالية:</span>
        <span>${balance.currentInvoice.toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 9.5px; margin-top: 1px;">
        <span>المدفوع:</span>
        <span>${balance.paid.toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 10.5px; font-weight: 800; margin-top: 2px; border-top: 1px dashed #000; padding-top: 2px;">
        <span>الرصيد الحالي:</span>
        <span>${balance.currentBalance.toFixed(2)} ${escapeHtml(currency)}</span>
      </div>
    </div>
    ` : ''}

    <!-- BARCODE -->
    ${barcodeSvg ? `
      <div style="text-align: center; margin: 4px 0 3px;">
        <div style="display: flex; justify-content: center; height: 36px; max-width: 240px; margin: 0 auto; overflow: hidden;">
          ${barcodeSvg}
        </div>
        <div style="font-size: 8.5px; font-family: monospace; letter-spacing: 1px; margin-top: 1px;">
          ${escapeHtml(receipt.docNo)}
        </div>
      </div>
    ` : ''}

    <!-- FOOTER -->
    <div style="text-align: center; font-size: 9px; color: #444; border-top: 1px dashed #000; padding-top: 4px; margin-top: 4px;">
      <div>شكراً لتعاملكم معنا!</div>
      <div style="font-size: 8px; color: #777; margin-top: 1px;">إيصال تسليم معتمد - Z-Systems ERP</div>
    </div>
  `;
}

export function formatVanSaleShareMessage(
  receipt: VanSaleReceiptData,
  optionsOrCurrency?: { storeName?: string; currency?: string } | string
): string {
  const storeName = typeof optionsOrCurrency === 'object' ? optionsOrCurrency.storeName : receipt.storeName;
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

  const now = receipt.date ? new Date(receipt.date) : new Date();
  const dateStr = now.toLocaleDateString('ar-EG', { year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeStr = now.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', hour12: true });

  const lines: string[] = [];
  if (storeName && storeName.trim()) {
    lines.push(`*${storeName.trim()}*`);
  }
  const syncStatus = deriveVanSaleSyncStatus(receipt);
  lines.push(
    `*فاتورة بيع مباشر (Van Sale)*`,
    `رقم الفاتورة: #${receipt.docNo}`,
    ...(receipt.saleId != null && receipt.saleId > 0 ? [`رقم القيد بالنظام: #${receipt.saleId}`] : []),
    ...(syncStatus ? [`حالة المزامنة: ${vanSaleSyncStatusLabel(syncStatus)}`] : []),
    `التاريخ والوقت: ${dateStr} - ${timeStr}`,
    `العميل: ${receipt.customerName}${receipt.customerCode ? ` [${receipt.customerCode.replace(/^#/, '')}]` : ''}`,
    `المندوب: ${receipt.repName || 'مندوب التوزيع'}${receipt.vehiclePlate ? ` (${receipt.vehiclePlate})` : ''}`,
    `طريقة السداد: ${paymentMethodLabel}`,
  );

  if (receipt.items && receipt.items.length > 0) {
    lines.push('', '*الأصناف والبنود:*');
    receipt.items.forEach((it) => {
      const lineTot = Number(it.lineTotal != null ? it.lineTotal : it.qty * it.unitPrice).toFixed(2);
      const unitLabel = it.unitName ? ` ${it.unitName}` : '';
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

  lines.push('');
  if (receipt.subtotal != null && (receipt.discount ?? 0) > 0) {
    lines.push(`المجموع الفرعي (قبل الخصم): ${Number(receipt.subtotal).toFixed(2)} ${currency}`);
  }
  lines.push(`إجمالي الخصومات والعروض: ${Number(receipt.discount || 0).toFixed(2)} ${currency}`);
  lines.push(`*الإجمالي المطلوب:* ${Number(receipt.total).toFixed(2)} ${currency}`);

  // INV-INVOICE-PARITY-BALANCE-BLOCK-1: same four-line block as the printed
  // receipt; the old single line labelled the PRE-SALE balance "remaining".
  if (balance) {
    lines.push(`رصيد سابق: ${balance.previous.toFixed(2)} ${currency}`);
    lines.push(`فاتورة حالية: ${balance.currentInvoice.toFixed(2)} ${currency}`);
    lines.push(`المدفوع: ${balance.paid.toFixed(2)} ${currency}`);
    lines.push(`الرصيد الحالي: ${balance.currentBalance.toFixed(2)} ${currency}`);
  }

  lines.push('', 'شكراً لتعاملكم معنا!');

  return lines.join('\n');
}

export function printVanSaleThermalReceipt(
  receipt: VanSaleReceiptData,
  options: { storeName?: string; widthMm?: number; currency?: string; showConsumerPrice?: boolean; settings?: AppSettings } = {}
): void {
  const { widthMm = 80, storeName, currency } = options;
  // INV-INVOICE-PARITY-CONSUMER-PRICE-1: default OFF — the customer's paper
  // hides consumer price + shop margin unless the owner turns the setting on.
  const showConsumerPrice =
    options.showConsumerPrice ??
    options.settings?.printShowConsumerPriceOnReceipt ??
    getCachedAppSettings()?.printShowConsumerPriceOnReceipt ??
    false;
  const html = buildVanSaleThermalReceiptHtml(receipt, { storeName, currency, showConsumerPrice });

  printSmallReceiptDocument(html, {
    title: `فاتورة #${receipt.docNo}`,
    widthMm,
    fontSizePx: 10.5,
    autoClose: true,
  });
}
