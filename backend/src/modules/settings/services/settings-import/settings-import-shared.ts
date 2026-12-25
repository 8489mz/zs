import type { Kysely } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';

export type DbExecutor = Kysely<Database>;
export type TenantScope = { tenantId: string; accountId: string };

/**
 * INV-IMPORT-CHUNKED-1000: one import request carries at most 1,000 rows.
 * A 10,000-row file sent as a single request runs one minutes-long
 * transaction and the edge answers 504 while the server keeps working, so
 * the workbench sends 1,000-row chunks (frontend ImportWorkbench) and the
 * server enforces the same cap here so no caller can re-create the 504.
 */
export const MAX_IMPORT_ROWS_PER_REQUEST = 1000;

export function cleanString(value: unknown): string {
  return String(value ?? '').trim();
}

export function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeImportKey(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

export function normalizeArabicDigits(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0660-\u0669]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[\u06F0-\u06F9]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));
}

export function normalizeNumberText(value: unknown): string {
  // INV-IMPORT-NUMBER-PARSER: a thousands separator is not a decimal
  // point. "63,833" is sixty-three thousand (the old blanket
  // comma->dot turned it into 63.833), "1,250.50" keeps its cents,
  // and a lone decimal comma ("12,5" / "12،5") still reads as 12.5.
  let text = normalizeArabicDigits(value).replace(/[\s_]/g, '').trim();
  if (/^[+-]?\d{1,3}([,\u066C]\d{3})+(\.\d+)?$/.test(text)) {
    text = text.replace(/[,\u066C]/g, '');
  } else {
    text = text
      .replace(/\u066C/g, '')
      .replace(/،/g, '.')
      .replace(/,/g, '.');
  }
  return text;
}

export function parseImportNumber(value: unknown): number {
  return toNumber(normalizeNumberText(value));
}

/** Arabic-insensitive name key for import matching only (display
 *  name is never rewritten): أبو/ابو, ة/ه, ى/ي and doubled spaces
 *  are the same shop, not two customers splitting one debt. */
export function normalizeArabicNameKey(value: unknown): string {
  return cleanString(value)
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

export function digitsOnly(value: unknown): string {
  return normalizeArabicDigits(value).replace(/\D/g, '');
}

export function normalizePhoneText(value: unknown): string {
  // Egyptian mobiles arrive as 010..., +2010..., 002010... and with
  // dashes/spaces; all are one phone for import matching.
  let text = normalizeArabicDigits(value)
    .replace(/[\s\-()]/g, '')
    .trim();
  if (/^\+20\d{10}$/.test(text)) text = `0${text.slice(3)}`;
  else if (/^0020\d{10}$/.test(text)) text = `0${text.slice(4)}`;
  else if (/^20\d{10}$/.test(text)) text = `0${text.slice(2)}`;
  return text;
}

export function normalizeBarcodeText(value: unknown): string {
  let text = cleanString(value);
  if (!text) return '';
  text = normalizeArabicDigits(text);
  if (/^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(text)) {
    const num = Number(text);
    if (Number.isFinite(num) && Math.floor(num) === num) {
      try {
        text = BigInt(Math.round(num)).toString();
      } catch {
        text = num.toLocaleString('fullwide', { useGrouping: false });
      }
    }
  }
  return text;
}

export function parseDateOnly(value: unknown): string | null {
  const text = normalizeArabicDigits(value).trim();
  if (!text) return null;

  const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const ymdSlash = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (ymdSlash) {
    const month = Number(ymdSlash[2]);
    const day = Number(ymdSlash[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${ymdSlash[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const mdYSlash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdYSlash) {
    const month = Number(mdYSlash[1]);
    const day = Number(mdYSlash[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${mdYSlash[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return null;
}

export function toNumericOrNull(value: unknown): number | null {
  const text = normalizeNumberText(value);
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}
