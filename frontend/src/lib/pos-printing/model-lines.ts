import type { PosReceiptDocumentModel } from './template-document';

export interface PosReceiptLine {
  text: string;
  imageData?: string;
  bold?: boolean;
  align?: 'center' | 'right' | 'left';
  size?: 'small' | 'normal' | 'large';
  noWrap?: boolean;
}

function pairTwo(left: string, right: string, maxChars: number): string[] {
  const a = String(left || '').trim();
  const b = String(right || '').trim();
  if (!a) return b ? [b] : [];
  if (!b) return [a];
  const joined = `${a} | ${b}`;
  return joined.length <= maxChars ? [joined] : [a, b];
}

function formatLineItemRow(
  item: PosReceiptDocumentModel['items'][number],
  charsPerLine: number,
): string {
  const suffix = `${item.qtyText} ${item.priceText} ${item.totalText}`;
  const rawName = String(item.name || '').trim();
  const markerMatch = rawName.match(/(\s+(?:\[بونص\]|\((?:مستهلك|وفر)\s[^)]+\)))$/);
  const marker = markerMatch ? markerMatch[1] : '';
  const baseName = marker ? rawName.slice(0, rawName.length - marker.length).trimEnd() : rawName;
  const availableForBase = Math.max(4, charsPerLine - suffix.length - 1 - marker.length);
  const clippedBase =
    baseName.length > availableForBase
      ? `${baseName.slice(0, Math.max(1, availableForBase - 1)).trimEnd()}…`
      : baseName;
  const displayName = `${clippedBase}${marker}`;
  const padTarget = Math.max(displayName.length, charsPerLine - suffix.length - 1);
  return `${displayName.padEnd(padTarget)} ${suffix}`;
}

/**
 * Projects the canonical PosReceiptDocumentModel (produced by
 * buildReceiptDocument) into structured thermal lines for non-Canvas
 * paths (native codepage mode, raw ESC/POS text fallback, and headless
 * fallback). Never re-reads settings or recomputes totals — every
 * section, theme rule, and toggle comes straight from `model`.
 */
export function buildReceiptLinesFromPosModel(
  model: PosReceiptDocumentModel,
  width: '58mm' | '80mm' = '80mm',
): PosReceiptLine[] {
  const chars = width === '80mm' ? 48 : 32;
  const ruleChars = width === '80mm' ? 36 : 24;
  const sep = '-'.repeat(ruleChars);
  const frame = `+${'-'.repeat(Math.max(8, chars - 2))}+`;
  const boxed = model.theme === 'boxed';
  const ultra = model.theme === 'ultra-compact';

  const lines: PosReceiptLine[] = [];
  const push = (text: string, extra: Partial<PosReceiptLine> = {}) => {
    lines.push({ text, align: 'right', ...extra });
  };

  const section = (body: () => void) => {
    const start = lines.length;
    if (boxed) push(frame, { align: 'center', size: 'small', noWrap: true });
    const bodyStart = lines.length;
    body();
    if (lines.length === bodyStart) {
      // Empty section: rewind any opening frame.
      lines.length = start;
      return;
    }
    if (boxed) push(frame, { align: 'center', size: 'small', noWrap: true });
    else if (!ultra) push(sep, { align: 'center', size: 'small', noWrap: true });
  };

  if (model.banners.draftPreview) {
    push('*** مسودة معاينة غير مسددة ***', { bold: true, align: 'center' });
  }
  if (model.banners.reprint) {
    const suffix = model.banners.reprintCount && model.banners.reprintCount > 0 ? ` #${model.banners.reprintCount}` : '';
    push(`*** نسخة مكررة - REPRINT${suffix} ***`, { bold: true, align: 'center' });
  }
  if (model.banners.merchantCopy) {
    push('*** نسخة المحل والدرج ***', { bold: true, align: 'center' });
  }

  // 1. Store Header
  if (model.store.logoData) {
    push('', { align: 'center', imageData: model.store.logoData });
  }
  section(() => {
    push(model.store.name, {
      bold: true,
      align: 'center',
      size: ultra ? 'normal' : 'large',
      noWrap: true,
    });
    if (model.store.phone) push(`هاتف: ${model.store.phone}`, { align: 'center', size: 'small', noWrap: true });
    if (model.store.address) push(model.store.address, { align: 'center', size: 'small' });
    if (model.store.taxNumber) push(`الرقم الضريبي: ${model.store.taxNumber}`, { align: 'center', size: 'small', noWrap: true });
  });

  // 2. Meta Panel
  const visibleMeta = model.metaRows.filter((row) => String(row.value || '').trim());
  if (visibleMeta.length > 0) {
    section(() => {
      const formatMeta = (row: (typeof visibleMeta)[number]) => {
        const cleanLabel = String(row.label || '').trim();
        const cleanValue = String(row.value || '').trim();
        if (row.noColon) return cleanLabel ? `${cleanLabel} ${cleanValue}`.trim() : cleanValue;
        return `${cleanLabel}: ${cleanValue}`;
      };
      if (model.metaPaired || ultra) {
        let pending: (typeof visibleMeta)[number] | null = null;
        for (const row of visibleMeta) {
          if (row.fullWidth) {
            if (pending) {
              push(formatMeta(pending), { size: 'small', noWrap: true });
              pending = null;
            }
            push(formatMeta(row), { size: 'small' });
          } else if (!pending) {
            pending = row;
          } else {
            for (const pairedLine of pairTwo(formatMeta(pending), formatMeta(row), chars + 16)) {
              push(pairedLine, { size: 'small', noWrap: true });
            }
            pending = null;
          }
        }
        if (pending) {
          push(formatMeta(pending), { size: 'small', noWrap: true });
        }
      } else {
        for (const row of visibleMeta) {
          push(formatMeta(row), { size: 'small', bold: row.isBadge });
        }
      }
    });
  }

  // 3. Items Table
  section(() => {
    push('الصنف | الكمية السعر الإجمالي', { bold: true, size: 'small', noWrap: true });
    if (!ultra) push(sep, { align: 'center', size: 'small', noWrap: true });
    for (const item of model.items) {
      push(formatLineItemRow(item, chars), { noWrap: true });
      if (item.nameEn) push(item.nameEn, { align: 'left', size: 'small' });
      if (item.offerText) push(item.offerText, { size: 'small' });
      if (item.lineDiscountText) push(item.lineDiscountText, { size: 'small' });
      if (item.modifiersText) push(item.modifiersText, { size: 'small' });
      if (item.serialsText) push(item.serialsText, { size: 'small' });
    }
  });

  // 4. Totals + Savings Banner
  if (model.totalsRows.length > 0 || model.savingsBanner) {
    section(() => {
      for (const row of model.totalsRows) {
        const lineText = row.noColon ? `${row.label} | ${row.value}` : `${row.label}: ${row.value}`;
        push(lineText, {
          bold: Boolean(row.strong),
          size: row.strong && !ultra ? 'large' : 'normal',
        });
      }
      if (model.savingsBanner) {
        push(model.savingsBanner, { bold: true, align: 'center', size: 'small' });
      }
    });
  }

  // 5. Payment Breakdown
  if (model.payments.length > 0) {
    section(() => {
      push('تفصيل المدفوعات', { bold: true, align: 'center', size: 'small' });
      for (const payment of model.payments) {
        push(`${payment.label}: ${payment.amountText}`, { size: 'small', noWrap: true });
      }
    });
  }

  // 6. Structured Extra Sections (packaging, customer balance box, transfer/branding)
  for (const extra of model.extraSections) {
    if (extra.kind === 'kv-row') {
      section(() => {
        push(`${extra.label}: ${extra.value}`, { bold: true, size: 'small' });
      });
    } else if (extra.kind === 'balance-box') {
      section(() => {
        push(extra.title, { bold: true, align: 'center', size: 'small' });
        for (const row of extra.rows) {
          const left = `${row.leftLabel}: ${row.leftValue}`;
          const right = `${row.rightLabel}: ${row.rightValue}`;
          for (const pairedLine of pairTwo(left, right, chars)) {
            push(pairedLine, {
              bold: Boolean(row.emphasizeRight),
              size: row.emphasizeRight ? 'normal' : 'small',
            });
          }
        }
        if (extra.notice) {
          push(extra.notice, { bold: true, align: 'center', size: 'small' });
        }
      });
    } else if (extra.kind === 'center-lines') {
      for (const line of extra.lines) {
        if (!String(line.text || '').trim()) continue;
        push(line.text, {
          align: 'center',
          bold: Boolean(line.bold),
          size: line.size === 'small' ? 'small' : 'normal',
        });
      }
    }
  }

  // 7. Footer
  if (model.footerText) {
    push(model.footerText, { align: 'center', size: 'small' });
  }

  return lines;
}
