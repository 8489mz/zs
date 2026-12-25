import { buildCode128Bars } from '@/lib/barcode';
import type { PosReceiptDocumentModel, PosReceiptExtraSection } from './template-document';

export type ThermalModelWidthMm = 58 | 80;

export interface ThermalModelMetrics {
  canvasWidthPx: number;
  outerPadX: number;
  outerPadY: number;
  cardPadX: number;
  cardPadY: number;
  cardGap: number;
  brandFontPx: number;
  detailFontPx: number;
  metaFontPx: number;
  tableHeaderFontPx: number;
  itemFontPx: number;
  itemMinFontPx: number;
  totalFontPx: number;
  totalStrongFontPx: number;
  smallFontPx: number;
  logoMaxW: number;
  logoMaxH: number;
  barcodeHeightPx: number;
  lineHeightRatio: number;
}

/**
 * Compact 203-DPI metrics (576px for 80mm / 384px for 58mm) faithful to
 * the POS cashier HTML stylesheet with ONE uniform crisp bold font size
 * across the receipt (zero shrinking of long item names; 2-line wrap
 * instead), comfortable breathing room around meta rows, and tight outer
 * vertical margins for fast Bluetooth raster transfer.
 */
export const THERMAL_MODEL_METRICS: Record<ThermalModelWidthMm, ThermalModelMetrics> = {
  80: {
    canvasWidthPx: 576,
    outerPadX: 6,
    outerPadY: 3,
    cardPadX: 8,
    cardPadY: 4,
    cardGap: 2,
    brandFontPx: 24,
    detailFontPx: 17,
    metaFontPx: 16,
    tableHeaderFontPx: 18,
    itemFontPx: 18,
    itemMinFontPx: 18,
    totalFontPx: 18,
    totalStrongFontPx: 20,
    smallFontPx: 16,
    logoMaxW: 96,
    logoMaxH: 48,
    barcodeHeightPx: 28,
    lineHeightRatio: 1.28,
  },
  58: {
    canvasWidthPx: 384,
    outerPadX: 4,
    outerPadY: 3,
    cardPadX: 5,
    cardPadY: 4,
    cardGap: 3,
    brandFontPx: 20,
    detailFontPx: 14,
    metaFontPx: 13,
    tableHeaderFontPx: 15,
    itemFontPx: 15,
    itemMinFontPx: 15,
    totalFontPx: 15,
    totalStrongFontPx: 17,
    smallFontPx: 14,
    logoMaxW: 72,
    logoMaxH: 36,
    barcodeHeightPx: 24,
    lineHeightRatio: 1.26,
  },
};

const FONT_STACK = '"Cairo", -apple-system, BlinkMacSystemFont, "Segoe UI", Tahoma, Arial, sans-serif';
const FONT_READY_TIMEOUT_MS = 250;
const LOGO_LOAD_TIMEOUT_MS = 600;

function fontSpec(sizePx: number, weight: 400 | 600 | 700 | 800 = 400): string {
  return `${weight} ${sizePx}px ${FONT_STACK}`;
}

function lineH(sizePx: number, ratio: number): number {
  const raw = Math.max(sizePx + 4, Math.round(sizePx * ratio));
  // Even line height aligns wrapped lines identically to any 2px vertical grid.
  return raw % 2 === 0 ? raw : raw + 1;
}

function adaptiveBrandSize(name: string, base: number, ultra: boolean): number {
  const len = Array.from(String(name || '').trim()).length;
  const start = ultra ? Math.max(16, base - 4) : base;
  if (len > 30) return Math.max(15, start - 6);
  if (len > 22) return Math.max(16, start - 4);
  if (len > 15) return Math.max(18, start - 2);
  return start;
}

function fitSingleLineText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  baseSizePx: number,
  minSizePx: number,
  weight: 400 | 600 | 700 | 800,
): { text: string; sizePx: number } {
  const clean = String(text || '').trim();
  if (!clean || maxWidth <= 0) return { text: clean, sizePx: baseSizePx };
  let sizePx = baseSizePx;
  ctx.font = fontSpec(sizePx, weight);
  let measured = ctx.measureText(clean).width;
  if (measured <= maxWidth) return { text: clean, sizePx };
  sizePx = Math.max(minSizePx, Math.floor((baseSizePx * maxWidth) / measured));
  ctx.font = fontSpec(sizePx, weight);
  measured = ctx.measureText(clean).width;
  if (measured <= maxWidth) return { text: clean, sizePx };
  // Ellipsize only after shrinking to minSizePx.
  let lo = 1;
  let hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${clean.slice(0, mid).trimEnd()}…`).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return { text: `${clean.slice(0, lo).trimEnd()}…`, sizePx };
}

function truncateToWidth(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  const clean = String(text || '').trim();
  if (!clean || maxWidth <= 0 || ctx.measureText(clean).width <= maxWidth) return clean;
  let lo = 1;
  let hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${clean.slice(0, mid).trimEnd()}…`).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return `${clean.slice(0, lo).trimEnd()}…`;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (ctx.measureText(clean).width <= maxWidth) return [clean];
  const words = clean.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(cand).width <= maxWidth) {
      cur = cand;
    } else {
      if (cur) out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [clean];
}

/**
 * Wraps text cleanly at a FIXED font size up to `maxLines` lines without
 * ever shrinking the font. Only if content still exceeds `maxLines` does
 * the last line end with an ellipsis.
 */
function wrapTextMaxLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const clean = String(text || '').trim();
  if (!clean) return [];
  const wrapped = wrapTextLines(ctx, clean, maxWidth);
  if (wrapped.length <= maxLines) {
    return wrapped.map((seg) => truncateToWidth(ctx, seg, maxWidth));
  }
  const head = wrapped.slice(0, maxLines - 1).map((seg) => truncateToWidth(ctx, seg, maxWidth));
  const tailRaw = wrapped.slice(maxLines - 1).join(' ');
  return [...head, truncateToWidth(ctx, tailRaw, maxWidth)];
}

async function waitForFonts(): Promise<void> {
  try {
    if (typeof document === 'undefined' || !document.fonts?.ready) return;
    await Promise.race([
      document.fonts.ready,
      new Promise<void>((resolve) => setTimeout(resolve, FONT_READY_TIMEOUT_MS)),
    ]);
  } catch {
    // System fonts work without Font Loading API.
  }
}

async function loadLogoImage(src: string | undefined): Promise<HTMLImageElement | null> {
  if (!src || typeof Image === 'undefined') return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (img: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      resolve(img);
    };
    const timer = setTimeout(() => finish(null), LOGO_LOAD_TIMEOUT_MS);
    const img = new Image();
    img.onload = () => {
      clearTimeout(timer);
      finish(img.naturalWidth > 0 ? img : null);
    };
    img.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    img.src = src;
  });
}

interface DrawCardBlock {
  framed: boolean;
  dashedTop?: boolean;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, x: number, y: number, width: number) => void;
}

/**
 * Renders the canonical PosReceiptDocumentModel directly to a 1-bit-friendly
 * black-on-white 203-DPI Canvas. Used by Web Bluetooth (Android Chrome &
 * iPhone Bluefy), Android Native APK (`printEscPos`), and iOS Share PNG so
 * every thermal surface matches the POS Cashier template and theme
 * (`boxed`, `classic`, `ultra-compact`) identically.
 */
export interface RenderPosReceiptCanvasOptions {
  /** Omit canvas barcode when ESC/POS native GS k Code128 barcode is appended (Rocket Print). */
  skipBarcode?: boolean;
}

export async function renderPosReceiptModelToCanvas(
  model: PosReceiptDocumentModel,
  widthMm: ThermalModelWidthMm = 80,
  options: RenderPosReceiptCanvasOptions = {},
): Promise<HTMLCanvasElement> {
  await waitForFonts();
  const base = THERMAL_MODEL_METRICS[widthMm];
  const boxed = model.theme === 'boxed';
  const ultra = model.theme === 'ultra-compact';
  const padX = ultra ? Math.max(3, base.cardPadX - 4) : base.cardPadX;
  const padY = ultra ? Math.max(2, base.cardPadY - 3) : base.cardPadY;
  const cardGap = boxed ? base.cardGap : ultra ? 1 : 4;
  const cardX = base.outerPadX;
  const cardW = base.canvasWidthPx - base.outerPadX * 2;
  const innerW = cardW - padX * 2;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas-2d-unavailable');

  const logoImg = await loadLogoImage(model.store.logoData);
  const blocks: DrawCardBlock[] = [];

  const drawDashedHLine = (c: CanvasRenderingContext2D, x1: number, x2: number, yy: number) => {
    c.lineWidth = 1.5;
    c.setLineDash([5, 3]);
    c.beginPath();
    c.moveTo(x1, yy);
    c.lineTo(x2, yy);
    c.stroke();
    c.setLineDash([]);
  };

  // 0. Optional Banners (draft / reprint / merchant copy)
  const bannerLines: string[] = [];
  if (model.banners.draftPreview) bannerLines.push('*** مسودة معاينة غير مسددة ***');
  if (model.banners.reprint) {
    const suffix = model.banners.reprintCount && model.banners.reprintCount > 0 ? ` #${model.banners.reprintCount}` : '';
    bannerLines.push(`*** نسخة مكررة - REPRINT${suffix} ***`);
  }
  if (model.banners.merchantCopy) bannerLines.push('*** نسخة المحل والدرج ***');
  for (const banner of bannerLines) {
    const bh = lineH(base.smallFontPx, base.lineHeightRatio) + padY * 2;
    blocks.push({
      framed: true,
      height: bh,
      draw: (c, x, y, w) => {
        c.font = fontSpec(base.smallFontPx, 800);
        c.textAlign = 'center';
        c.fillText(banner, x + w / 2, y + bh / 2);
      },
    });
  }

  // 1. Store Header Card
  {
    const brandSize = adaptiveBrandSize(model.store.name, base.brandFontPx, ultra);
    const detailSize = ultra ? Math.max(13, base.detailFontPx - 2) : base.detailFontPx;
    const detailLines: string[] = [];
    if (model.store.phone) detailLines.push(model.store.phone);
    if (model.store.address) {
      ctx.font = fontSpec(detailSize, 600);
      detailLines.push(...wrapTextLines(ctx, model.store.address, innerW - (logoImg ? base.logoMaxW + 10 : 0)));
    }
    if (model.store.taxNumber) detailLines.push(`الرقم الضريبي: ${model.store.taxNumber}`);

    const brandAreaW = logoImg ? innerW - base.logoMaxW - 10 : innerW;
    const fittedBrand = fitSingleLineText(ctx, model.store.name, brandAreaW, brandSize, 17, 800);
    const brandH = lineH(fittedBrand.sizePx, base.lineHeightRatio);
    // Small vertical breather so store phone digits never touch Arabic descenders/dots of the brand title.
    const brandGap = detailLines.length > 0 ? 4 : 0;
    const detailsH = detailLines.length * lineH(detailSize, base.lineHeightRatio);
    const copyH = brandH + brandGap + detailsH;
    const logoH = logoImg ? Math.min(base.logoMaxH, Math.max(copyH, ultra ? 34 : 44)) : 0;
    const bodyH = Math.max(copyH, logoH);
    const totalH = padY * 2 + bodyH;

    blocks.push({
      framed: boxed,
      height: totalH,
      draw: (c, x, y, w) => {
        const innerLeft = x + padX;
        const innerRight = x + w - padX;
        let copyCenterX = x + w / 2;
        if (logoImg) {
          const scale = Math.min(base.logoMaxW / logoImg.naturalWidth, logoH / logoImg.naturalHeight, 1);
          const lw = Math.round(logoImg.naturalWidth * scale);
          const lh = Math.round(logoImg.naturalHeight * scale);
          // RTL: logo on the right side (matching .invoice-brand-row)
          const lx = innerRight - lw;
          const ly = y + padY + Math.round((bodyH - lh) / 2);
          c.drawImage(logoImg, lx, ly, lw, lh);
          copyCenterX = innerLeft + (innerRight - base.logoMaxW - 10 - innerLeft) / 2;
        }
        let cy = y + padY + Math.round((bodyH - copyH) / 2);
        c.font = fontSpec(fittedBrand.sizePx, 800);
        c.textAlign = 'center';
        c.fillText(fittedBrand.text, copyCenterX, cy + brandH / 2);
        cy += brandH + brandGap;
        const dLineH = lineH(detailSize, base.lineHeightRatio);
        c.font = fontSpec(detailSize, 600);
        for (const d of detailLines) {
          c.fillText(d, copyCenterX, cy + dLineH / 2);
          cy += dLineH;
        }
      },
    });
  }

  // 2. Meta Panel Card (uniform crisp bold font, breathing room, full-width wrap for long rows like address)
  const visibleMeta = model.metaRows.filter((r) => String(r.value || '').trim());
  if (visibleMeta.length > 0) {
    const mSize = ultra ? Math.max(14, base.metaFontPx - 2) : base.metaFontPx;
    const mLineH = lineH(mSize, base.lineHeightRatio);
    const formatMeta = (row: (typeof visibleMeta)[number]) => {
      const cleanLabel = String(row.label || '').trim();
      const cleanValue = String(row.value || '').trim();
      if (row.noColon) return cleanLabel ? `${cleanLabel} ${cleanValue}`.trim() : cleanValue;
      return `${cleanLabel}: ${cleanValue}`;
    };

    if (ultra) {
      // Ultra-compact: inline ' | '-separated wrapped meta lines
      const joined = visibleMeta.map(formatMeta).join(' | ');
      ctx.font = fontSpec(mSize, 600);
      const wrapped = wrapTextLines(ctx, joined, innerW);
      const h = padY * 2 + wrapped.length * mLineH;
      blocks.push({
        framed: false,
        height: h,
        draw: (c, x, y, w) => {
          c.font = fontSpec(mSize, 600);
          c.textAlign = 'right';
          wrapped.forEach((seg, i) => c.fillText(seg, x + w - padX, y + padY + i * mLineH + mLineH / 2));
        },
      });
    } else if (model.metaPaired) {
      // Strict 2-per-row compact meta pairing (owner 2026-12-24/25):
      // Cleaner 600 weight (700 for invoice number badge) + 8px breathing gap
      // so dashed dividers never touch Arabic descenders or smudge digits.
      const pairGap = 10;
      const halfW = Math.floor((innerW - pairGap) / 2);
      type MetaLayoutRow =
        | { kind: 'pair'; left: { text: string; weight: 600 | 700 }; right: { text: string; weight: 600 | 700 }; height: number }
        | { kind: 'full'; lines: string[]; weight: 600 | 700; height: number };

      const layoutRows: MetaLayoutRow[] = [];
      let i = 0;
      while (i < visibleMeta.length) {
        const r1 = visibleMeta[i];
        const t1 = formatMeta(r1);
        const w1: 600 | 700 = r1.isBadge ? 700 : 600;

        if (!r1.fullWidth && i + 1 < visibleMeta.length && !visibleMeta[i + 1].fullWidth) {
          const r2 = visibleMeta[i + 1];
          const t2 = formatMeta(r2);
          const w2: 600 | 700 = r2.isBadge ? 700 : 600;
          ctx.font = fontSpec(mSize, w1);
          const rightText = truncateToWidth(ctx, t1, halfW);
          ctx.font = fontSpec(mSize, w2);
          const leftText = truncateToWidth(ctx, t2, halfW);
          layoutRows.push({
            kind: 'pair',
            right: { text: rightText, weight: w1 },
            left: { text: leftText, weight: w2 },
            height: mLineH,
          });
          i += 2;
          continue;
        }

        ctx.font = fontSpec(mSize, w1);
        const wrapped = wrapTextMaxLines(ctx, t1, innerW, 2);
        layoutRows.push({
          kind: 'full',
          lines: wrapped,
          weight: w1,
          height: wrapped.length * mLineH,
        });
        i += 1;
      }

      const rowGap = boxed ? 8 : 6;
      const h =
        padY * 2 +
        layoutRows.reduce((s, r) => s + r.height, 0) +
        Math.max(0, layoutRows.length - 1) * rowGap;

      blocks.push({
        framed: boxed,
        dashedTop: !boxed,
        height: h,
        draw: (c, x, y, w) => {
          const rightEdge = x + w - padX;
          const leftHalfRightEdge = x + padX + halfW;
          let cy = y + padY;
          layoutRows.forEach((row, idx) => {
            if (row.kind === 'pair') {
              c.font = fontSpec(mSize, row.right.weight);
              c.textAlign = 'right';
              c.fillText(row.right.text, rightEdge, cy + mLineH / 2);
              c.font = fontSpec(mSize, row.left.weight);
              c.textAlign = 'right';
              c.fillText(row.left.text, leftHalfRightEdge, cy + mLineH / 2);
            } else {
              c.font = fontSpec(mSize, row.weight);
              c.textAlign = 'right';
              row.lines.forEach((seg, lineIdx) => {
                c.fillText(seg, rightEdge, cy + lineIdx * mLineH + mLineH / 2);
              });
            }
            if (boxed && idx < layoutRows.length - 1) {
              drawDashedHLine(c, x + padX, x + w - padX, cy + row.height + Math.floor(rowGap / 2));
            }
            cy += row.height + rowGap;
          });
        },
      });
    } else {
      const rowGap = boxed ? 8 : 6;
      const preparedMeta = visibleMeta.map((row) => {
        const w: 600 | 700 = row.isBadge ? 700 : 600;
        if (row.fullWidth || (!String(row.label || '').trim() && row.noColon)) {
          ctx.font = fontSpec(mSize, w);
          const wrapped = wrapTextMaxLines(ctx, formatMeta(row), innerW, 2);
          return { full: true as const, lines: wrapped, weight: w, height: wrapped.length * mLineH };
        }
        return {
          full: false as const,
          labelText: row.noColon ? row.label : `${row.label}:`,
          valueText: row.value,
          weight: w,
          height: mLineH,
        };
      });
      const h =
        padY * 2 +
        preparedMeta.reduce((s, r) => s + r.height, 0) +
        Math.max(0, preparedMeta.length - 1) * rowGap;
      blocks.push({
        framed: boxed,
        dashedTop: !boxed,
        height: h,
        draw: (c, x, y, w) => {
          let cy = y + padY;
          preparedMeta.forEach((row, idx) => {
            c.font = fontSpec(mSize, row.weight);
            if (row.full) {
              c.textAlign = 'right';
              row.lines.forEach((seg, lineIdx) => {
                c.fillText(seg, x + w - padX, cy + lineIdx * mLineH + mLineH / 2);
              });
            } else {
              c.textAlign = 'right';
              c.fillText(row.labelText, x + w - padX, cy + mLineH / 2);
              c.textAlign = 'left';
              c.fillText(row.valueText, x + padX, cy + mLineH / 2);
            }
            if (boxed && idx < preparedMeta.length - 1) {
              drawDashedHLine(c, x + padX, x + w - padX, cy + row.height + Math.floor(rowGap / 2));
            }
            cy += row.height + rowGap;
          });
        },
      });
    }
  }

  // 3. Items Table Card (uniform fixed bold font — long item names wrap cleanly onto 2 lines instead of shrinking)
  {
    const thSize = ultra ? Math.max(14, base.tableHeaderFontPx - 2) : base.tableHeaderFontPx;
    const thH = lineH(thSize, 1.36);
    const itSize = ultra ? Math.max(14, base.itemFontPx - 2) : base.itemFontPx;
    const itLineH = lineH(itSize, base.lineHeightRatio);
    const subSize = Math.max(14, base.smallFontPx - 1);
    const subLineH = lineH(subSize, 1.24);
    const numMinSize = Math.max(14, itSize - 2);

    // Fixed RTL column widths: Name 50%, Qty 16%, Price 16%, Total 18%
    const nameColW = Math.floor(innerW * 0.5);
    const qtyColW = Math.floor(innerW * 0.16);
    const priceColW = Math.floor(innerW * 0.16);
    const totalColW = innerW - nameColW - qtyColW - priceColW;

    const preparedItems = model.items.map((item) => {
      ctx.font = fontSpec(itSize, 600);
      const nameLines = wrapTextMaxLines(ctx, item.name, nameColW - 6, 2);
      const fittedQty = fitSingleLineText(ctx, item.qtyText, qtyColW - 2, itSize, numMinSize, 600);
      const fittedPrice = fitSingleLineText(ctx, item.priceText, priceColW - 2, itSize, numMinSize, 600);
      const fittedTotal = fitSingleLineText(ctx, item.totalText, totalColW - 2, itSize, numMinSize, 700);
      const subs = [item.nameEn, item.offerText, item.lineDiscountText, item.modifiersText, item.serialsText].filter(
        (s): s is string => Boolean(s),
      );
      const mainH = Math.max(1, nameLines.length) * itLineH;
      const rowH = mainH + subs.length * subLineH + 8;
      return { nameLines, fittedQty, fittedPrice, fittedTotal, subs, mainH, rowH };
    });

    const emptyRowH = preparedItems.length === 0 ? itLineH + 6 : 0;
    const rowsHeight = preparedItems.reduce((sum, r) => sum + r.rowH, 0) + emptyRowH;
    const totalH = padY * 2 + thH + rowsHeight;

    blocks.push({
      framed: boxed,
      dashedTop: !boxed && !ultra,
      height: totalH,
      draw: (c, x, y, w) => {
        const left = x + padX;
        const right = x + w - padX;
        // RTL column boundaries (from right to left):
        const totalRight = left + totalColW;
        const priceRight = totalRight + priceColW;
        const qtyRight = priceRight + qtyColW;

        let cy = y + padY;
        // Black inverted header bar matching .invoice-items-table th
        c.fillStyle = '#000000';
        c.fillRect(left, cy, innerW, thH);
        c.fillStyle = '#ffffff';
        c.font = fontSpec(thSize, 700);
        c.textAlign = 'right';
        c.fillText('الصنف', right - 4, cy + thH / 2);
        c.textAlign = 'center';
        c.fillText('الكمية', qtyRight - qtyColW / 2, cy + thH / 2);
        c.fillText('السعر', totalRight + priceColW / 2, cy + thH / 2);
        c.fillText('الإجمالي', left + totalColW / 2, cy + thH / 2);
        c.fillStyle = '#000000';
        cy += thH + 2;

        if (preparedItems.length === 0) {
          c.font = fontSpec(itSize, 600);
          c.textAlign = 'center';
          c.fillText('لا توجد أصناف', x + w / 2, cy + emptyRowH / 2);
          return;
        }

        preparedItems.forEach((row, idx) => {
          const midY = cy + row.mainH / 2;
          c.font = fontSpec(itSize, 600);
          c.textAlign = 'right';
          row.nameLines.forEach((seg, lineIdx) => {
            c.fillText(seg, right - 2, cy + lineIdx * itLineH + itLineH / 2);
          });

          c.font = fontSpec(row.fittedQty.sizePx, 600);
          c.textAlign = 'center';
          c.fillText(row.fittedQty.text, qtyRight - qtyColW / 2, midY);

          c.font = fontSpec(row.fittedPrice.sizePx, 600);
          c.textAlign = 'center';
          c.fillText(row.fittedPrice.text, totalRight + priceColW / 2, midY);

          c.font = fontSpec(row.fittedTotal.sizePx, 700);
          c.textAlign = 'center';
          c.fillText(row.fittedTotal.text, left + totalColW / 2, midY);

          let subY = cy + row.mainH;
          c.font = fontSpec(subSize, 600);
          for (const sub of row.subs) {
            c.textAlign = 'right';
            c.fillText(sub, right - 4, subY + subLineH / 2);
            subY += subLineH;
          }

          if (idx < preparedItems.length - 1) {
            drawDashedHLine(c, left, right, cy + row.rowH - 4);
          }
          cy += row.rowH;
        });
      },
    });
  }

  // 4. Totals Card + Savings Banner (uniform crisp bold + zero double colliding solid borders)
  if (model.totalsRows.length > 0 || model.savingsBanner) {
    const tSize = ultra ? Math.max(14, base.totalFontPx - 2) : base.totalFontPx;
    const strongSize = ultra ? Math.max(16, base.totalStrongFontPx - 2) : base.totalStrongFontPx;
    const rowMetrics = model.totalsRows.map((row) => {
      const sz = row.strong ? strongSize : tSize;
      const rh = lineH(sz, base.lineHeightRatio) + (row.strong ? 8 : 4);
      return { row, sz, rh };
    });
    const savingsH = model.savingsBanner ? lineH(base.smallFontPx, base.lineHeightRatio) + 10 : 0;
    const totalH = padY * 2 + rowMetrics.reduce((s, r) => s + r.rh, 0) + (savingsH ? savingsH + 4 : 0);

    blocks.push({
      framed: boxed,
      dashedTop: !boxed && !ultra,
      height: totalH,
      draw: (c, x, y, w) => {
        const left = x + padX;
        const right = x + w - padX;
        let cy = y + padY;
        rowMetrics.forEach(({ row, sz, rh }, idx) => {
          const prevStrong = idx > 0 && Boolean(rowMetrics[idx - 1].row.strong);
          const nextStrong = idx < rowMetrics.length - 1 && Boolean(rowMetrics[idx + 1].row.strong);
          if (row.strong && boxed && !prevStrong && idx > 0) {
            c.lineWidth = 1.5;
            c.beginPath();
            c.moveTo(left, cy + 1);
            c.lineTo(right, cy + 1);
            c.stroke();
          } else if (row.strong && boxed && prevStrong) {
            drawDashedHLine(c, left, right, cy + 1);
          }
          const labelStr = row.noColon ? row.label : `${row.label}:`;
          const labelWeight: 600 | 700 = row.strong ? 700 : 600;
          const valueWeight: 700 | 800 = row.strong ? 800 : 700;
          const fitL = fitSingleLineText(c, labelStr, Math.floor(innerW * 0.56), sz, Math.max(14, sz - 2), labelWeight);
          const fitV = fitSingleLineText(c, row.value, Math.floor(innerW * 0.42), sz, Math.max(14, sz - 2), valueWeight);
          c.font = fontSpec(fitL.sizePx, labelWeight);
          c.textAlign = 'right';
          c.fillText(fitL.text, right, cy + rh / 2);
          c.font = fontSpec(fitV.sizePx, valueWeight);
          c.textAlign = 'left';
          c.fillText(fitV.text, left, cy + rh / 2);
          if (row.strong && boxed && !nextStrong) {
            c.lineWidth = 1.5;
            c.beginPath();
            c.moveTo(left, cy + rh - 1);
            c.lineTo(right, cy + rh - 1);
            c.stroke();
          }
          cy += rh;
        });
        if (model.savingsBanner && savingsH > 0) {
          cy += 4;
          c.lineWidth = 1.2;
          c.setLineDash([5, 3]);
          c.strokeRect(left, cy, innerW, savingsH);
          c.setLineDash([]);
          const fitS = fitSingleLineText(c, model.savingsBanner, innerW - 8, base.smallFontPx, 14, 700);
          c.font = fontSpec(fitS.sizePx, 700);
          c.textAlign = 'center';
          c.fillText(fitS.text, x + w / 2, cy + savingsH / 2);
        }
      },
    });
  }

  // 5. Payment Breakdown Card
  if (model.payments.length > 0) {
    const pSize = base.smallFontPx;
    const pLineH = lineH(pSize, base.lineHeightRatio);
    const chipH = pLineH + 6;
    const titleH = pLineH + 2;
    const totalH = padY * 2 + titleH + model.payments.length * (chipH + 3);
    blocks.push({
      framed: boxed,
      dashedTop: !boxed && !ultra,
      height: totalH,
      draw: (c, x, y, w) => {
        const left = x + padX;
        const right = x + w - padX;
        let cy = y + padY;
        c.font = fontSpec(pSize, 700);
        c.textAlign = 'right';
        c.fillText('تفصيل المدفوعات', right, cy + titleH / 2);
        cy += titleH;
        for (const p of model.payments) {
          c.lineWidth = 1;
          c.strokeRect(left, cy, innerW, chipH);
          c.font = fontSpec(pSize, 600);
          c.textAlign = 'right';
          c.fillText(p.label, right - 6, cy + chipH / 2);
          c.font = fontSpec(pSize, 700);
          c.textAlign = 'left';
          c.fillText(p.amountText, left + 6, cy + chipH / 2);
          cy += chipH + 3;
        }
      },
    });
  }

  // 6. Structured Extra Sections (packaging, customer balance box, transfer/branding)
  const addExtraSection = (extra: PosReceiptExtraSection) => {
    if (extra.kind === 'kv-row') {
      const s = base.smallFontPx;
      const rh = lineH(s, base.lineHeightRatio);
      const h = padY * 2 + rh;
      blocks.push({
        framed: boxed,
        dashedTop: !boxed && !ultra,
        height: h,
        draw: (c, x, y, w) => {
          c.font = fontSpec(s, 600);
          c.textAlign = 'right';
          c.fillText(`${extra.label}:`, x + w - padX, y + padY + rh / 2);
          c.textAlign = 'left';
          c.fillText(extra.value, x + padX, y + padY + rh / 2);
        },
      });
      return;
    }

    if (extra.kind === 'balance-box') {
      const titleSize = base.smallFontPx + 1;
      const rowSize = base.smallFontPx;
      const titleH = lineH(titleSize, base.lineHeightRatio) + 6;
      const rowH = lineH(rowSize, base.lineHeightRatio) + 6;
      const noticeH = extra.notice ? lineH(rowSize, base.lineHeightRatio) + 6 : 0;
      const h = padY * 2 + titleH + extra.rows.length * rowH + noticeH;
      blocks.push({
        framed: true, // Balance box always has a crisp solid border (same as HTML)
        height: h,
        draw: (c, x, y, w) => {
          const left = x + padX;
          const right = x + w - padX;
          let cy = y + padY;
          c.font = fontSpec(titleSize, 700);
          c.textAlign = 'center';
          c.fillText(extra.title, x + w / 2, cy + (titleH - 4) / 2);
          cy += titleH;
          drawDashedHLine(c, left, right, cy - 2);

          extra.rows.forEach((row, idx) => {
            if (idx > 0) drawDashedHLine(c, left, right, cy);
            const leftText = `${row.leftLabel}: ${row.leftValue}`;
            const rightText = `${row.rightLabel}: ${row.rightValue}`;
            const halfW = Math.floor((innerW - 8) / 2);
            const fitRight = fitSingleLineText(c, leftText, halfW, rowSize, Math.max(14, rowSize - 2), 600);
            const fitLeft = fitSingleLineText(
              c,
              rightText,
              halfW,
              row.emphasizeRight ? rowSize + 1 : rowSize,
              Math.max(14, rowSize - 2),
              row.emphasizeRight ? 700 : 600,
            );
            c.font = fontSpec(fitRight.sizePx, 600);
            c.textAlign = 'right';
            c.fillText(fitRight.text, right, cy + rowH / 2);
            c.font = fontSpec(fitLeft.sizePx, row.emphasizeRight ? 700 : 600);
            c.textAlign = 'left';
            c.fillText(fitLeft.text, left, cy + rowH / 2);
            cy += rowH;
          });

          if (extra.notice) {
            drawDashedHLine(c, left, right, cy);
            const fitNotice = fitSingleLineText(c, extra.notice, innerW, rowSize, Math.max(14, rowSize - 2), 700);
            c.font = fontSpec(fitNotice.sizePx, 700);
            c.textAlign = 'center';
            c.fillText(fitNotice.text, x + w / 2, cy + noticeH / 2);
          }
        },
      });
      return;
    }

    const visibleLines = extra.lines.filter((l) => String(l.text || '').trim());
    if (visibleLines.length === 0) return;
    const entries = visibleLines.map((l) => {
      const sz = l.size === 'small' ? Math.max(14, base.smallFontPx - 1) : base.smallFontPx;
      return { l, sz, rh: lineH(sz, base.lineHeightRatio) };
    });
    const h = padY * 2 + entries.reduce((s, e) => s + e.rh, 0);
    blocks.push({
      framed: boxed,
      dashedTop: !boxed && !ultra,
      height: h,
      draw: (c, x, y, w) => {
        let cy = y + padY;
        for (const { l, sz, rh } of entries) {
          // Uniform clean 600 weight for transfer/branding lines so phone digits
          // (01018017522) and small Arabic letters stay open and sharp on 203 DPI thermal heads.
          const weight = 600;
          const fit = fitSingleLineText(c, l.text, innerW, sz, Math.max(14, sz - 2), weight);
          c.font = fontSpec(fit.sizePx, weight);
          c.textAlign = 'center';
          c.fillText(fit.text, x + w / 2, cy + rh / 2);
          cy += rh;
        }
      },
    });
  };
  for (const extra of model.extraSections) addExtraSection(extra);

  // 7. Code 128 Invoice Barcode Card (pure vector bars on Canvas; skipped when native ESC/POS GS k barcode is used)
  if (model.barcodePayload && !options.skipBarcode) {
    const barsModel = buildCode128Bars(model.barcodePayload);
    if (barsModel) {
      const h = padY * 2 + base.barcodeHeightPx;
      blocks.push({
        framed: boxed,
        dashedTop: !boxed && !ultra,
        height: h,
        draw: (c, x, y, w) => {
          const maxBarW = Math.min(innerW - 8, widthMm === 80 ? 380 : 280);
          const scale = maxBarW / barsModel.totalModules;
          const drawW = barsModel.totalModules * scale;
          const startX = Math.round(x + (w - drawW) / 2);
          const barY = y + padY;
          c.fillStyle = '#000000';
          for (const bar of barsModel.bars) {
            const bx = startX + Math.floor(bar.x * scale);
            const bw = Math.max(1, Math.round(bar.width * scale));
            c.fillRect(bx, barY, bw, base.barcodeHeightPx);
          }
        },
      });
    }
  }

  // 8. Footer
  if (model.footerText) {
    const fSize = base.smallFontPx;
    const fLineH = lineH(fSize, base.lineHeightRatio);
    ctx.font = fontSpec(fSize, 600);
    const wrapped = wrapTextLines(ctx, model.footerText, innerW);
    const h = padY * 2 + wrapped.length * fLineH;
    blocks.push({
      framed: false,
      dashedTop: !ultra,
      height: h,
      draw: (c, x, y, w) => {
        c.font = fontSpec(fSize, 600);
        c.textAlign = 'center';
        wrapped.forEach((seg, i) => c.fillText(seg, x + w / 2, y + padY + i * fLineH + fLineH / 2));
      },
    });
  }

  // Final Canvas pass: exact pixel height, crisp #000 on #fff
  const totalHeight =
    base.outerPadY * 2 +
    blocks.reduce((sum, b) => sum + b.height, 0) +
    Math.max(0, blocks.length - 1) * cardGap;

  canvas.width = base.canvasWidthPx;
  canvas.height = Math.max(totalHeight, 1);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  ctx.strokeStyle = '#000000';
  ctx.direction = 'rtl';
  ctx.textBaseline = 'middle';

  let y = base.outerPadY;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block.framed) {
      cLineBox(ctx, cardX + 0.5, y + 0.5, cardW - 1, block.height - 1);
    } else if (block.dashedTop && i > 0) {
      drawDashedHLine(ctx, cardX, cardX + cardW, y);
    }
    block.draw(ctx, cardX, y, cardW);
    y += block.height + cardGap;
  }

  return canvas;
}

function cLineBox(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  // 2px crisp solid box border survives both m=0 (203 DPI) and optional m=2 fast mode.
  c.lineWidth = 2;
  c.strokeStyle = '#000000';
  c.setLineDash([]);
  c.strokeRect(x, y, w, h);
}
