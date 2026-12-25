import { escapeHtml } from '@/lib/browser';
import { getPrintOption } from '@/lib/pos-printing/shared';
import type { AppSettings } from '@/types/domain';
import { resolveItemEnglishName } from '@/features/pos/utils/kitchen-notes.util';
import { formatReceiptNumber, formatReceiptMoney, formatReceiptQuantity } from './template-helpers';

export interface PosReceiptItemModel {
  name: string;
  nameEn?: string;
  unitName?: string;
  qty: number;
  qtyText: string;
  price: number;
  priceText: string;
  originalPriceText?: string;
  total: number;
  totalText: string;
  offerText?: string;
  lineDiscountText?: string;
  modifiersText?: string;
  serialsText?: string;
  nameFontSizePx?: number;
}

export function buildItemsModel(
  items: Array<{ name?: string; nameEn?: string; productCode?: string; categoryName?: string; unitName?: string; qty?: number; price?: number; originalPrice?: number; offerDiscount?: number; offerName?: string; lineDiscount?: number; total?: number; modifiers?: any[]; serials?: string[] }>,
  compact = false,
  settings?: Partial<AppSettings> | null,
  options: { compactQtyUnitInline?: boolean; compactItemNameClamp?: boolean; compactItemNameFontSizePx?: (name: string) => number } = {},
): PosReceiptItemModel[] {
  const showItemOffers = getPrintOption(settings, 'printShowItemOffers', true);
  return (items || []).map((item) => {
    const qty = Number(item.qty || 0);
    const price = Number(item.price || 0);
    const total = Number(item.total || 0);
    const origPrice = Number(item.originalPrice || (price + Number(item.offerDiscount || 0)));
    const savedAmount = Number(item.offerDiscount || (Number(item.originalPrice || 0) - price));
    const hasOffer = origPrice > price && savedAmount > 0;
    const isComboOffer = Boolean(item.offerName && item.offerName.startsWith('عرض مجمع'));
    const comboComponentsText = isComboOffer && item.offerName?.includes('(') ? item.offerName.replace(/^عرض مجمع\s*/, '').trim() : '';
    const englishName = resolveItemEnglishName(item);
    const showBilingualName = getPrintOption(settings, 'printBilingualItemNames', false) || Boolean(settings?.currency === 'KWD' && englishName);
    const qtyText = `${formatReceiptQuantity(qty, settings)}${options.compactQtyUnitInline && compact ? ` ${item.unitName || 'وحدة'}` : ''}`;
    const priceText = formatReceiptMoney(price, settings);
    const totalText = formatReceiptMoney(total, settings);
    const modifiersText = item.modifiers?.length
      ? item.modifiers
          .map((mod: any) => {
            const modPrice = Number(mod.price || 0);
            const modQty = Number(mod.qty || 1);
            const modTotal = modPrice * modQty;
            const qt = modQty > 1 ? ` (×${modQty})` : '';
            const pt = modTotal > 0 ? ` (+${formatReceiptMoney(modTotal, settings)})` : '';
            return `+ ${String(mod.name || '')}${qt}${pt}`;
          })
          .join(' · ')
      : undefined;
    const serialsText = item.serials?.length ? `IMEI: ${item.serials.join(', ')}` : undefined;
    const offerText = hasOffer && showItemOffers
      ? (!isComboOffer
        ? `عرض: ${priceText} بدلاً من ${formatReceiptMoney(origPrice, settings)}`
        : (comboComponentsText || undefined))
      : undefined;
    const lineDiscountText = Number(item.lineDiscount || 0) > 0
      ? `خصم الصنف: -${formatReceiptMoney(Number(item.lineDiscount), settings)}`
      : undefined;
    return {
      name: String(item.name || '—'),
      ...(englishName && showBilingualName && englishName !== item.name ? { nameEn: englishName } : {}),
      ...(item.unitName ? { unitName: item.unitName } : {}),
      qty,
      qtyText,
      price,
      priceText,
      ...(hasOffer && showItemOffers ? { originalPriceText: formatReceiptMoney(origPrice, settings) } : {}),
      total,
      totalText,
      ...(offerText ? { offerText } : {}),
      ...(lineDiscountText ? { lineDiscountText } : {}),
      ...(modifiersText ? { modifiersText } : {}),
      ...(serialsText ? { serialsText } : {}),
      ...(options.compactItemNameFontSizePx ? { nameFontSizePx: options.compactItemNameFontSizePx(item.name || '') } : {}),
    };
  });
}

export function renderItemsTable(items: Array<{ name?: string; productCode?: string; categoryName?: string; unitName?: string; qty?: number; price?: number; originalPrice?: number; offerDiscount?: number; offerName?: string; lineDiscount?: number; total?: number; modifiers?: any[]; serials?: string[] }>, compact = false, settings?: Partial<AppSettings> | null, options: { compactQtyUnitInline?: boolean; compactItemNameClamp?: boolean; compactItemNameFontSizePx?: (name: string) => number } = {}) {
  // INV-INVOICE-PARITY-A4-ITEM-CODE-1: code + type columns on A4 only
  // (Quick Sell parity), and only when at least one item carries the
  // value — a service/free-text invoice gets no empty column.
  const showCode = !compact && (items || []).some((it) => Boolean(it.productCode));
  const showType = !compact && (items || []).some((it) => Boolean(it.categoryName));
  const body = (items || []).map((item, index) => {
    const modifiersHtml = item.modifiers?.length
      ? `<div class="item-modifiers" style="font-size: 0.8em; color: #111; margin-top: 2px; line-height: 1.35; max-width: 100%; word-break: break-word;">
          ${item.modifiers.map((mod: any) => {
            const modPrice = Number(mod.price || 0);
            const modQty = Number(mod.qty || 1);
            const modTotal = modPrice * modQty;
            const qtyText = modQty > 1 ? ` (×${modQty})` : '';
            const priceText = modTotal > 0 ? ` (+${formatReceiptMoney(modTotal, settings)})` : '';
            return `<span style="white-space: nowrap; display: inline-block;">+ ${escapeHtml(mod.name)}${qtyText}${priceText}</span>`;
          }).join(' <span style="color: #666; font-size: 0.9em;">·</span> ')}
         </div>`
      : '';
    const serialsHtml = item.serials?.length
      ? `<div class="item-serials" style="font-size: 0.8em; color: #000; margin-top: 2px; font-family: monospace;">
          <strong>IMEI:</strong> ${item.serials.map(escapeHtml).join(', ')}
         </div>`
      : '';
    const showItemOffers = getPrintOption(settings, 'printShowItemOffers', true);
    const origPrice = Number(item.originalPrice || (Number(item.price || 0) + Number(item.offerDiscount || 0)));
    const savedAmount = Number(item.offerDiscount || (Number(item.originalPrice || 0) - Number(item.price || 0)));
    const hasOffer = origPrice > Number(item.price || 0) && savedAmount > 0;
    const isComboOffer = Boolean(item.offerName && item.offerName.startsWith('عرض مجمع'));
    const comboComponentsText = isComboOffer && item.offerName?.includes('(') ? item.offerName.replace(/^عرض مجمع\s*/, '').trim() : '';
    const inlineOfferBadge = (hasOffer && showItemOffers && !isComboOffer)
      ? `<div class="item-offer-line" style="font-size: 0.82em; line-height: 1.2; color: #000; margin-top: 1px;"><strong style="font-weight: 700;">عرض: ${formatReceiptMoney(Number(item.price || 0), settings)}</strong> <span style="font-weight: 500; color: #333; font-size: 0.95em;">بدلاً من ${formatReceiptMoney(origPrice, settings)}</span></div>`
      : '';
    const componentsHtml = (hasOffer && showItemOffers && comboComponentsText)
      ? `<div class="item-offer-line" style="font-size: 0.74em; color: #444; margin-top: 1px; font-weight: 500; line-height: 1.15; letter-spacing: -0.25px;">${escapeHtml(comboComponentsText)}</div>`
      : '';
    /* INV-POS-LINE-DISCOUNT: the line's own discount, under its name —
     * the total cell is already net of it, so the customer sees why
     * the line total is below qty x price. */
    const lineDiscountHtml = Number(item.lineDiscount || 0) > 0
      ? `<div class="item-line-discount" style="font-size: 0.82em; line-height: 1.2; color: #000; margin-top: 1px;">خصم الصنف: -${formatReceiptMoney(Number(item.lineDiscount), settings)}</div>`
      : '';
    const priceCellContent = (hasOffer && showItemOffers)
      ? `<div style="line-height: 1.15; text-align: center;">
          <del style="display: block; text-decoration: line-through; text-decoration-thickness: 1px; color: #444; font-size: 0.82em; font-weight: 400; opacity: 0.85;">${formatReceiptMoney(origPrice, settings)}</del>
          <div style="font-weight: 600; color: #000;">${formatReceiptMoney(Number(item.price || 0), settings)}</div>
         </div>`
      : formatReceiptMoney(Number(item.price || 0), settings);
    const englishName = resolveItemEnglishName(item);
    const showBilingualName = getPrintOption(settings, 'printBilingualItemNames', false) || Boolean(settings?.currency === 'KWD' && englishName);
    const englishNameHtml = (englishName && showBilingualName && englishName !== item.name)
      ? `<div class="item-name-en" style="font-size: 0.85em; font-weight: 500; color: #444; direction: ltr; text-align: left; font-family: system-ui, sans-serif;">${escapeHtml(englishName)}</div>`
      : '';
    return `
    <tr>
      ${compact ? '' : `<td class="index-cell">${formatReceiptNumber(index + 1, settings)}</td>`}
      ${showCode ? `<td class="code-cell">${escapeHtml(item.productCode || '—')}</td>` : ''}
      <td class="name-cell"${(options.compactQtyUnitInline || options.compactItemNameClamp) && compact ? ` style="white-space:normal;word-break:break-word;line-height:1.28;${options.compactItemNameFontSizePx ? `font-size:${options.compactItemNameFontSizePx(item.name || '')}px;` : ''}"` : ''}>${(options.compactQtyUnitInline || options.compactItemNameClamp) && compact ? `<div style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${escapeHtml(item.name || '—')}</div>` : escapeHtml(item.name || '—')}${englishNameHtml}${inlineOfferBadge}${componentsHtml}${lineDiscountHtml}${modifiersHtml}${serialsHtml}</td>
      ${showType ? `<td class="type-cell">${escapeHtml(item.categoryName || '—')}</td>` : ''}
      ${compact ? '' : `<td class="unit-cell">${escapeHtml(item.unitName || 'قطعة')}</td>`}
      <td class="qty-cell">${formatReceiptQuantity(Number(item.qty || 0), settings)}${options.compactQtyUnitInline && compact ? ` ${escapeHtml(item.unitName || 'وحدة')}` : ''}</td>
      <td class="price-cell">${priceCellContent}</td>
      <td class="total-cell">${formatReceiptMoney(Number(item.total || 0), settings)}</td>
    </tr>
    `;
  }).join('');

  const colCount = (compact ? 4 : 6) + (showCode ? 1 : 0) + (showType ? 1 : 0);
  return `
    <section class="invoice-card invoice-items-card${compact ? ' compact' : ''}">
      <table class="invoice-items-table${compact ? ' compact' : ''}">
        <thead>
          <tr>
            ${compact ? '' : '<th class="index-th">#</th>'}
            ${showCode ? '<th class="code-th">كود الصنف / Code</th>' : ''}
            <th class="name-th">الصنف / Item</th>
            ${showType ? '<th class="type-th">النوع / Type</th>' : ''}
            ${compact ? '' : '<th class="unit-th">الوحدة / Unit</th>'}
            <th class="qty-th">الكمية / Qty</th>
            <th class="price-th">السعر / Price</th>
            <th class="total-th">الإجمالي / Total</th>
          </tr>
        </thead>
        <tbody>${body || `<tr><td colspan="${colCount}">لا توجد أصناف</td></tr>`}</tbody>
      </table>
    </section>
  `;
}
