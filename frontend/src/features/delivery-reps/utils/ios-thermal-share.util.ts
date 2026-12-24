/**
 * iOS thermal receipt share path.
 *
 * iPhone Safari has no Web Bluetooth and no native VanPrinter bridge, so
 * the ESC/POS and native paths cannot reach a belt printer from iOS.
 * This module renders the same structured ReceiptPrintLine[] the native
 * raster renderer consumes (buildReceiptPrintLines /
 * buildCollectionPrintLines) to a black-and-white PNG at the printer's
 * dot width (576px for 80mm, 384px for 58mm at 203dpi) and hands it to
 * the iOS share sheet, where the rep picks the printer vendor app or
 * AirPrint. When file sharing is unavailable it opens the PNG in a new
 * tab, and only when that is blocked too does it call the caller's
 * fallbackPrint (the existing window.print path with the stored width).
 *
 * No external libraries and no heavy static imports: callers should
 * dynamic-import this module from the print tap handler so it stays out
 * of the entry chunk.
 */

import { hasNativeVanPrinter, type ReceiptPrintLine } from './native-printer.util';
import type { PosReceiptDocumentModel } from '@/lib/pos-printing/template-document';

export type IosThermalWidthMm = 58 | 80;

export type IosThermalShareResult =
  | { ok: true; method: 'share' | 'new-tab' | 'fallback-print' }
  | { ok: false; method: 'cancelled' | 'none'; error?: string };

export interface IosThermalMetrics {
  canvasWidthPx: number;
  paddingXPx: number;
  paddingYPx: number;
  normalFontSizePx: number;
  largeFontSizePx: number;
  separatorHeightPx: number;
  logoHeightPx: number;
}

/** Printable dot widths at 203dpi: 80mm paper prints 72mm, 58mm prints 48mm. */
export const IOS_THERMAL_METRICS: Record<IosThermalWidthMm, IosThermalMetrics> = {
  80: {
    canvasWidthPx: 576,
    paddingXPx: 16,
    paddingYPx: 10,
    normalFontSizePx: 28,
    largeFontSizePx: 38,
    separatorHeightPx: 20,
    logoHeightPx: 72,
  },
  58: {
    canvasWidthPx: 384,
    paddingXPx: 12,
    paddingYPx: 8,
    normalFontSizePx: 24,
    largeFontSizePx: 32,
    separatorHeightPx: 16,
    logoHeightPx: 56,
  },
};

const FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", Tahoma, Arial, sans-serif';
/**
 * One-line item rows shrink to fit before any truncation (owner
 * order 2026-12-24): the floor dropped 16 -> 12px at the printer's
 * dot width, so a full 48-char item line actually fits the paper
 * instead of overflowing at the old minimum. Native/ESC-POS text
 * lines keep their fixed-char truncation (formatVanReceiptItemLine).
 */
export const IOS_THERMAL_NO_WRAP_MIN_FONT_PX = 12;
// 1.3 not 1.5 (owner 2026-12-24: receipt too long/slow to send):
// every row is 72 raster bytes on the wire at 80mm, so line height
// is send time, not just paper.
const LINE_HEIGHT_RATIO = 1.3;
/** Cap the font wait so the share call keeps the tap's transient activation. */
const FONT_READY_TIMEOUT_MS = 300;
const OBJECT_URL_REVOKE_DELAY_MS = 60_000;

interface SharePayload {
  files: File[];
  title?: string;
}

interface ShareCapableNavigator {
  bluetooth?: unknown;
  canShare?: (data: SharePayload) => boolean;
  share?: (data: SharePayload) => Promise<void>;
}

function getShareNavigator(): ShareCapableNavigator | null {
  if (typeof navigator === 'undefined') return null;
  return navigator as unknown as ShareCapableNavigator;
}

/**
 * True only where the share path is the way to print: no native bridge
 * (Android APK), no Web Bluetooth (Chrome/Android), but the Web Share
 * API exists (iOS Safari). The per-file gate still runs inside
 * shareReceiptPng via navigator.canShare({ files }).
 */
export function canUseIosThermalShare(): boolean {
  const nav = getShareNavigator();
  if (!nav) return false;
  return !hasNativeVanPrinter() && !nav.bluetooth && !!nav.canShare;
}

export function resolveCanvasWidthPx(widthMm: IosThermalWidthMm): number {
  return IOS_THERMAL_METRICS[widthMm].canvasWidthPx;
}

function fontSizeForLine(line: ReceiptPrintLine, metrics: IosThermalMetrics): number {
  if (line.size === 'large') return metrics.largeFontSizePx;
  if (line.size === 'small') return Math.round(metrics.normalFontSizePx * 0.75);
  return metrics.normalFontSizePx;
}

function lineHeightForFontSize(fontSizePx: number): number {
  return Math.round(fontSizePx * LINE_HEIGHT_RATIO);
}

function fontForLine(line: ReceiptPrintLine, metrics: IosThermalMetrics): string {
  const weight = line.bold ? 700 : 400;
  return `${weight} ${fontSizeForLine(line, metrics)}px ${FONT_STACK}`;
}

/** Separator rows from the line builders: a run of '-' (dashed) or '=' (double rule). */
export function separatorKind(text: string): 'dashed' | 'double' | null {
  const trimmed = text.trim();
  if (trimmed.length < 8) return null;
  if (/^-+$/.test(trimmed)) return 'dashed';
  if (/^=+$/.test(trimmed)) return 'double';
  return null;
}

function hardBreakWord(
  word: string,
  maxWidth: number,
  measure: (text: string) => number,
): string[] {
  const chunks: string[] = [];
  let chunk = '';
  for (const char of Array.from(word)) {
    if (chunk && measure(chunk + char) > maxWidth) {
      chunks.push(chunk);
      chunk = char;
    } else {
      chunk += char;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks.length > 0 ? chunks : [''];
}

/**
 * Pure word wrap against an injected measure function (canvas
 * measureText in production, arithmetic in tests). Explicit newlines
 * are kept as paragraph breaks, runs of whitespace collapse to one
 * space, and a single word wider than maxWidth is hard-broken by
 * character. Blank text wraps to one empty segment so it still
 * occupies a line.
 */
export function wrapLineText(
  text: string,
  maxWidth: number,
  measure: (text: string) => number,
): string[] {
  if (!(maxWidth > 0)) return [text];
  const segments: string[] = [];
  for (const paragraph of text.split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      segments.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (measure(candidate) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current) segments.push(current);
      if (measure(word) <= maxWidth) {
        current = word;
      } else {
        const chunks = hardBreakWord(word, maxWidth, measure);
        segments.push(...chunks.slice(0, -1));
        current = chunks[chunks.length - 1];
      }
    }
    if (current) segments.push(current);
  }
  return segments.length > 0 ? segments : [''];
}

interface LayoutEntry {
  line: ReceiptPrintLine;
  segments: string[];
  fontSizePx: number;
  lineHeightPx: number;
  blockHeightPx: number;
  separator: 'dashed' | 'double' | null;
}

function layoutReceiptLines(
  lines: ReceiptPrintLine[],
  widthMm: IosThermalWidthMm,
  measure: (text: string, line: ReceiptPrintLine) => number,
): { entries: LayoutEntry[]; heightPx: number } {
  const metrics = IOS_THERMAL_METRICS[widthMm];
  const contentWidthPx = metrics.canvasWidthPx - metrics.paddingXPx * 2;
  const entries = lines.map((line): LayoutEntry => {
    const fontSizePx = fontSizeForLine(line, metrics);
    const lineHeightPx = lineHeightForFontSize(fontSizePx);
    const separator = separatorKind(line.text);
    if (line.imageData) {
      return {
        line,
        segments: [],
        fontSizePx,
        lineHeightPx,
        blockHeightPx: metrics.logoHeightPx,
        separator: null,
      };
    }
    if (separator) {
      return {
        line,
        segments: [],
        fontSizePx,
        lineHeightPx,
        blockHeightPx: metrics.separatorHeightPx,
        separator,
      };
    }
    // INV-VAN-RECEIPT-ONE-LINE-ITEM: item rows shrink their font to
    // fit one printed line instead of wrapping to a second line.
    if (line.noWrap) {
      const width = measure(line.text, line);
      const shrunk =
        width > contentWidthPx
          ? Math.max(
              IOS_THERMAL_NO_WRAP_MIN_FONT_PX,
              Math.floor((fontSizePx * contentWidthPx) / width),
            )
          : fontSizePx;
      const shrunkLineHeight = lineHeightForFontSize(shrunk);
      return {
        line,
        segments: [line.text],
        fontSizePx: shrunk,
        lineHeightPx: shrunkLineHeight,
        blockHeightPx: shrunkLineHeight,
        separator: null,
      };
    }
    const segments = wrapLineText(line.text, contentWidthPx, (text) => measure(text, line));
    return {
      line,
      segments,
      fontSizePx,
      lineHeightPx,
      blockHeightPx: segments.length * lineHeightPx,
      separator: null,
    };
  });
  const heightPx =
    metrics.paddingYPx * 2 + entries.reduce((sum, entry) => sum + entry.blockHeightPx, 0);
  return { entries, heightPx };
}

/**
 * Pure canvas height for a receipt: vertical padding plus every
 * wrapped segment at its line height, separators at their fixed block
 * height. The measure callback receives the source line so callers can
 * measure with that line's bold/size font.
 */
export function computeCanvasHeight(
  lines: ReceiptPrintLine[],
  widthMm: IosThermalWidthMm,
  measure: (text: string, line: ReceiptPrintLine) => number,
): number {
  return layoutReceiptLines(lines, widthMm, measure).heightPx;
}

async function waitForFonts(): Promise<void> {
  try {
    if (typeof document === 'undefined' || !document.fonts?.ready) return;
    await Promise.race([
      document.fonts.ready,
      new Promise<void>((resolve) => setTimeout(resolve, FONT_READY_TIMEOUT_MS)),
    ]);
  } catch {
    // System font fallback renders fine without the Font Loading API.
  }
}

/**
 * Render receipt lines to a black-on-white canvas at the paper's dot
 * width. Two passes: measure/wrap first to fix the height, then draw.
 * Text is RTL; each line's align decides its anchor edge.
 */
export async function renderReceiptLinesToCanvas(
  lines: ReceiptPrintLine[],
  widthMm: IosThermalWidthMm,
): Promise<HTMLCanvasElement> {
  await waitForFonts();
  const metrics = IOS_THERMAL_METRICS[widthMm];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas-2d-unavailable');

  const measure = (text: string, line: ReceiptPrintLine): number => {
    ctx.font = fontForLine(line, metrics);
    return ctx.measureText(text).width;
  };
  const { entries, heightPx } = layoutReceiptLines(lines, widthMm, measure);

  canvas.width = metrics.canvasWidthPx;
  canvas.height = heightPx;
  // Resizing resets all context state, so set the drawing state after it.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  ctx.strokeStyle = '#000000';
  ctx.direction = 'rtl';
  ctx.textBaseline = 'middle';

  const logoImages = new Map<string, HTMLImageElement>();
  for (const entry of entries) {
    const src = entry.line.imageData;
    if (!src || logoImages.has(src)) continue;
    const img = new Image();
    await new Promise<void>((resolve) => {
      img.onload = () => resolve();
      img.onerror = () => resolve();
      img.src = src;
    });
    if (img.naturalWidth > 0) logoImages.set(src, img);
  }

  let y = metrics.paddingYPx;
  for (const entry of entries) {
    if (entry.line.imageData) {
      const img = logoImages.get(entry.line.imageData);
      if (img) {
        const maxW = metrics.canvasWidthPx - metrics.paddingXPx * 2;
        const scale = Math.min(
          maxW / img.naturalWidth,
          entry.blockHeightPx / img.naturalHeight,
          1,
        );
        const w = Math.round(img.naturalWidth * scale);
        const h = Math.round(img.naturalHeight * scale);
        ctx.drawImage(
          img,
          Math.round((metrics.canvasWidthPx - w) / 2),
          y + Math.round((entry.blockHeightPx - h) / 2),
          w,
          h,
        );
      }
    } else if (entry.separator) {
      const midY = y + entry.blockHeightPx / 2;
      ctx.lineWidth = 2;
      ctx.setLineDash(entry.separator === 'dashed' ? [6, 4] : []);
      const offsets = entry.separator === 'double' ? [-3, 3] : [0];
      for (const offset of offsets) {
        ctx.beginPath();
        ctx.moveTo(metrics.paddingXPx, midY + offset);
        ctx.lineTo(metrics.canvasWidthPx - metrics.paddingXPx, midY + offset);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    } else {
      ctx.font = `${entry.line.bold ? 700 : 400} ${entry.fontSizePx}px ${FONT_STACK}`;
      const align = entry.line.align ?? 'right';
      ctx.textAlign = align;
      const x =
        align === 'center'
          ? metrics.canvasWidthPx / 2
          : align === 'left'
            ? metrics.paddingXPx
            : metrics.canvasWidthPx - metrics.paddingXPx;
      entry.segments.forEach((segment, index) => {
        if (segment) {
          ctx.fillText(segment, x, y + entry.lineHeightPx * index + entry.lineHeightPx / 2);
        }
      });
    }
    y += entry.blockHeightPx;
  }
  return canvas;
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    } catch {
      resolve(null);
    }
  });
}

function pngFileName(docNo: string): string {
  const safe = docNo.trim().replace(/[\\/:*?"<>|\s]+/g, '-');
  return `${safe || 'receipt'}.png`;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function shareRenderedCanvas(
  renderCanvas: () => Promise<HTMLCanvasElement>,
  docNo: string,
  fallbackPrint?: () => void | Promise<void>,
): Promise<IosThermalShareResult> {
  const runFallbackPrint = async (cause?: string): Promise<IosThermalShareResult> => {
    if (!fallbackPrint) {
      return { ok: false, method: 'none', error: cause };
    }
    try {
      await fallbackPrint();
      return { ok: true, method: 'fallback-print' };
    } catch (err) {
      return { ok: false, method: 'none', error: errorMessage(err) };
    }
  };

  let blob: Blob | null;
  try {
    const canvas = await renderCanvas();
    blob = await canvasToPngBlob(canvas);
  } catch (err) {
    return runFallbackPrint(errorMessage(err));
  }
  if (!blob) return runFallbackPrint('png-encode-failed');

  const nav = getShareNavigator();
  const file = new File([blob], pngFileName(docNo), { type: 'image/png' });
  if (nav?.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: docNo });
      return { ok: true, method: 'share' };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, method: 'cancelled' };
      // Share failed for a real reason: fall through to the tab fallback.
    }
  }

  try {
    const url = URL.createObjectURL(blob);
    const opened = typeof window === 'undefined' ? null : window.open(url, '_blank');
    if (opened) {
      opened.opener = null;
      const revokeTimer = setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_REVOKE_DELAY_MS);
      (revokeTimer as unknown as { unref?: () => void }).unref?.();
      return { ok: true, method: 'new-tab' };
    }
    URL.revokeObjectURL(url);
  } catch {
    // Tab fallback unavailable: fall through to fallbackPrint.
  }
  return runFallbackPrint('share-and-tab-unavailable');
}

/**
 * Share the receipt PNG through the iOS share sheet. Falls back to
 * opening the PNG in a new tab when file sharing is unavailable, then
 * to fallbackPrint when the tab is blocked (or rendering/encoding
 * failed). A user-cancelled share sheet (AbortError) resolves silently
 * as { ok: false, method: 'cancelled' } and never triggers a fallback.
 * Call directly from the tap handler so iOS keeps transient activation.
 */
export async function shareReceiptPng(
  lines: ReceiptPrintLine[],
  widthMm: IosThermalWidthMm,
  docNo: string,
  fallbackPrint?: () => void | Promise<void>,
): Promise<IosThermalShareResult> {
  return shareRenderedCanvas(
    () => renderReceiptLinesToCanvas(lines, widthMm),
    docNo,
    fallbackPrint,
  );
}

/**
 * INV-VAN-RECEIPT-UNIFIED-POS-MODEL: share the canonical POS Cashier
 * PosReceiptDocumentModel rendered via the shared Canvas renderer as a
 * crisp 203-DPI PNG on iOS Safari.
 */
export async function sharePosReceiptModelPng(
  model: PosReceiptDocumentModel,
  widthMm: IosThermalWidthMm,
  docNo: string,
  fallbackPrint?: () => void | Promise<void>,
): Promise<IosThermalShareResult> {
  return shareRenderedCanvas(async () => {
    const { renderPosReceiptModelToCanvas } = await import('@/lib/pos-printing/model-thermal-canvas');
    return renderPosReceiptModelToCanvas(model, widthMm);
  }, docNo, fallbackPrint);
}
