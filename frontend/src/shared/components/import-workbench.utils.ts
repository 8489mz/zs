// Pure row-normalization for ImportWorkbench (frontend/src/shared/components/
// ImportWorkbench.tsx). Kept free of React so the spec can drive it directly.
import { normalizeArabicDigits } from '@/lib/arabic-normalization';
import { normalizeUnitName, unitSizeRank } from '@/shared/utils/unit-name';

export type CsvRow = Record<string, string>;

export interface ImportFieldMapping {
  key: string;
  label: string;
  aliases?: string[];
}

/**
 * Build the rows sent to the backend: ONLY the normalized English field keys.
 *
 * The raw parsed row carries the file's original headers (Arabic template
 * headers), so spreading it into the payload — `{ ...row, [key]: value }` —
 * sent every row twice and a 2,500-row products file (2.71 MB) already exceeded
 * the 2 MB Express JSON limit. Unmapped headers are dropped, and a field whose
 * header was not found in the file is left out entirely.
 *
 * INV-IMPORT-PRODUCTS-BILINGUAL-NAMES-PAYLOAD (ARCHITECTURE_INVARIANTS.md).
 */
export function normalizeImportRows(
  rows: CsvRow[],
  fieldMappings: ImportFieldMapping[],
  resolvedHeaderByFieldKey: Record<string, string>,
): CsvRow[] {
  return rows.map((row) => {
    const nextRow: CsvRow = {};
    for (const field of fieldMappings) {
      const actualHeader = resolvedHeaderByFieldKey[field.key];
      if (!actualHeader) continue;
      nextRow[field.key] = String(row[actualHeader] || '').trim();
    }
    return nextRow;
  });
}

/**
 * Chunked import (INV-IMPORT-CHUNKED-1000): one request carries at most
 * 1,000 rows. A 10,000-row file sent as a single request runs one
 * minutes-long transaction on the server while the edge (Cloudflare, ~100 s)
 * answers 504 — so the workbench sends 1,000-row chunks sequentially with
 * progress. The backend enforces the same 1,000 cap per request
 * (SettingsImportService.MAX_IMPORT_ROWS_PER_REQUEST), so a chunk can never
 * silently grow back into a single-shot 504.
 */
export const IMPORT_CHUNK_SIZE = 1000;

export interface ImportChunkProgress {
  doneRows: number;
  totalRows: number;
  chunkIndex: number;
  chunkCount: number;
}

export interface AggregatedImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  warnings: string[];
}

/** A chunked import that stopped early: `partial` is what completed before the failure. */
export class ChunkImportError extends Error {
  readonly partial: AggregatedImportResult;
  readonly doneRows: number;
  readonly totalRows: number;
  readonly chunkIndex: number;
  readonly chunkCount: number;

  constructor(message: string, partial: AggregatedImportResult, progress: ImportChunkProgress) {
    super(message);
    this.name = 'ChunkImportError';
    this.partial = partial;
    this.doneRows = progress.doneRows;
    this.totalRows = progress.totalRows;
    this.chunkIndex = progress.chunkIndex;
    this.chunkCount = progress.chunkCount;
  }
}

export function chunkImportRows(rows: CsvRow[], chunkSize: number = IMPORT_CHUNK_SIZE): CsvRow[][] {
  const size = Math.max(1, Math.floor(chunkSize) || IMPORT_CHUNK_SIZE);
  const chunks: CsvRow[][] = [];
  for (let start = 0; start < rows.length; start += size) {
    chunks.push(rows.slice(start, start + size));
  }
  return chunks;
}

export function aggregateImportResults(results: unknown[]): AggregatedImportResult {
  const aggregate: AggregatedImportResult = { inserted: 0, updated: 0, skipped: 0, warnings: [] };
  const seenWarnings = new Set<string>();
  for (const result of results) {
    const payload = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
    aggregate.inserted += Number(payload.inserted || 0);
    aggregate.updated += Number(payload.updated || 0);
    aggregate.skipped += Number(payload.skipped || 0);
    if (Array.isArray(payload.warnings)) {
      for (const entry of payload.warnings) {
        const text = String(entry || '').trim();
        if (text && !seenWarnings.has(text)) {
          seenWarnings.add(text);
          aggregate.warnings.push(text);
        }
      }
    }
  }
  return aggregate;
}

export async function importRowsInChunks(
  rows: CsvRow[],
  sendChunk: (chunk: CsvRow[]) => Promise<unknown>,
  onProgress?: (progress: ImportChunkProgress) => void,
): Promise<AggregatedImportResult> {
  const chunks = chunkImportRows(rows);
  const results: unknown[] = [];
  let doneRows = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    let result: unknown;
    try {
      result = await sendChunk(chunk);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'تعذر استيراد الشريحة.';
      throw new ChunkImportError(reason, aggregateImportResults(results), {
        doneRows,
        totalRows: rows.length,
        chunkIndex: index + 1,
        chunkCount: chunks.length,
      });
    }
    results.push(result);
    doneRows += chunk.length;
    onProgress?.({ doneRows, totalRows: rows.length, chunkIndex: index + 1, chunkCount: chunks.length });
  }
  return aggregateImportResults(results);
}

export interface ImportWarningGroup { label: string; count: number }

export interface ImportResultSummary {
  kind: 'success';
  text: string;
  warnings: string[];
  warningGroups: ImportWarningGroup[];
}

/*
 * A re-upload of an existing sheet returns one warning per row (e.g. 60x
 * "opening balance ignored, customer already exists"). Dumping them all
 * into the status line reads as a failure even though the import
 * succeeded. Group warnings by template (row number, name and amounts
 * stripped) and report counts; the full list stays available collapsed
 * under the success banner. Kind stays 'success' — warnings never turn
 * a completed import into a warning/failure banner.
 */
export function groupImportWarnings(warnings: string[]): ImportWarningGroup[] {
  const groups = new Map<string, ImportWarningGroup>();
  for (const warning of warnings) {
    let label: string;
    if (warning.includes('الرصيد الافتتاحي') && warning.includes('موجود مسبق')) {
      label = 'تم تجاهل الرصيد الافتتاحي لعملاء/موردين مسجلين مسبقاً (لم يتغير رصيدهم الحالي)';
    } else if (warning.includes('خط سير مشترك')) {
      label = 'تم تسجيل خط سير مشترك في الخطين';
    } else if (warning.includes('خط السير في الشيت')) {
      label = 'تم اعتماد خط السير من الملف بدلاً من المسجل (مع حفظ ربط المناديب)';
    } else {
      label = warning
        .replace(/^الصف \d+ \([^)]*\):\s*/, '')
        .replace(/\d[\d,.]*/g, '…')
        .trim();
      if (label.length > 110) label = `${label.slice(0, 110)}…`;
    }
    const group = groups.get(label);
    if (group) group.count += 1;
    else groups.set(label, { label, count: 1 });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

export function summarizeImportResult(result: unknown, rowCount: number, fileName: string): ImportResultSummary {
  const payload = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const inserted = Number(payload.inserted || 0);
  const updated = Number(payload.updated || 0);
  const skipped = Number(payload.skipped || 0);
  const warnings = Array.isArray(payload.warnings)
    ? payload.warnings.map((entry) => String(entry || '').trim()).filter(Boolean)
    : [];

  const summaryParts: string[] = [];
  if (inserted > 0) summaryParts.push(`إضافة ${inserted}`);
  if (updated > 0) summaryParts.push(`تحديث ${updated}`);
  if (skipped > 0) summaryParts.push(`تخطي ${skipped}`);
  if (!summaryParts.length) summaryParts.push(`معالجة ${rowCount}`);

  const baseText = `تمت العملية بنجاح (${summaryParts.join('، ')}) من ${fileName || 'الملف المحدد'}.`;
  const warningGroups = groupImportWarnings(warnings);
  if (!warnings.length) {
    return { kind: 'success', text: baseText, warnings, warningGroups };
  }

  const groupText = warningGroups.map((group) => `${group.label}: ${group.count}`).join(' · ');
  return {
    kind: 'success',
    text: `${baseText} وتوجد ${warnings.length} ملاحظة (اكتمل الاستيراد بنجاح دون أخطاء): ${groupText}.`,
    warnings,
    warningGroups,
  };
}

/*
 * INV-IMPORT-DUPLICATE-UNIT-PREVIEW-BLOCK: pre-import duplicate
 * extra-unit check, mirroring the backend dedupe in
 * syncProductUnitsFromImport (settings-import-products.ts) so the
 * preview warns about exactly what the import would drop. The backend
 * only reports the duplicate after the import — and after a bogus
 * extra unit has already been stored — while the preview used to show
 * the raw cells with no warning at all. Runs on the normalized rows
 * the import would send, so it can never disagree with the payload.
 * Rows without any unit field come from a workbench with no unit
 * mappings (customers, employees, ...) and never warn. A row with no
 * product name is skipped, like the backend skips it before syncing
 * units. The warning text is verbatim the backend warning, so the
 * preview warning and the post-import warning are the same string.
 */
function parseImportMultiplier(value: unknown): number | null {
  if (value == null) return null;
  const str = normalizeArabicDigits(value)
    .replace(/[،,]/g, '.')
    .replace(/[^\d.]/g, '');
  if (!str) return null;
  const num = Number(str);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function normalizeImportUnitNameOrEmpty(value: unknown): string {
  const raw = String(value || '').trim();
  // normalizeUnitName falls back to قطعة for an empty name; the backend
  // normaliser returns '' there, and an empty extra must stay empty so
  // the purchase/sale inference below can run (and so it never
  // collides with a قطعة base).
  return raw ? normalizeUnitName(raw) : '';
}

export function detectDuplicateImportUnits(rows: CsvRow[]): string[] {
  const warnings: string[] = [];
  for (const row of rows) {
    const productName = String(row.name || row.nameEn || '').trim();
    if (!productName) continue;
    if (
      row.unitName == null &&
      row.saleUnit == null &&
      row.purchaseUnit == null &&
      row.extraUnitName == null &&
      row.extraUnitMultiplier == null &&
      row.extraUnit2Name == null &&
      row.extraUnit2Multiplier == null
    ) {
      continue;
    }

    const baseUnitName = normalizeUnitName(row.unitName);
    let extraUnitName = normalizeImportUnitNameOrEmpty(row.extraUnitName);
    const extraUnit2Name = normalizeImportUnitNameOrEmpty(row.extraUnit2Name);
    const saleUnitName = normalizeImportUnitNameOrEmpty(row.saleUnit);
    const purchaseUnitName = normalizeImportUnitNameOrEmpty(row.purchaseUnit);
    const multiplier = parseImportMultiplier(row.extraUnitMultiplier);
    const multiplier2 = parseImportMultiplier(row.extraUnit2Multiplier);

    // Same inference as the backend: an empty first extra takes the
    // purchase (else sale) unit when it differs from the base and its
    // multiplier is above 1.
    if (
      !extraUnitName &&
      purchaseUnitName &&
      purchaseUnitName.toLowerCase() !== baseUnitName.toLowerCase() &&
      multiplier &&
      multiplier > 1
    ) {
      extraUnitName = purchaseUnitName;
    }
    if (
      !extraUnitName &&
      saleUnitName &&
      saleUnitName.toLowerCase() !== baseUnitName.toLowerCase() &&
      multiplier &&
      multiplier > 1
    ) {
      extraUnitName = saleUnitName;
    }

    const seenUnitNames = new Set<string>([baseUnitName.toLowerCase()]);
    for (const candidate of [
      { name: extraUnitName, multiplier },
      { name: extraUnit2Name, multiplier: multiplier2 },
    ]) {
      if (!candidate.name || !candidate.multiplier || candidate.multiplier <= 0) continue;
      // Same base-is-smallest skip as the backend: an extra unit
      // physically smaller than the base is dropped silently, never
      // warned about.
      const baseRank = unitSizeRank(baseUnitName);
      const candidateRank = unitSizeRank(candidate.name);
      if (baseRank !== null && candidateRank !== null && candidateRank < baseRank) continue;
      const key = candidate.name.toLowerCase();
      if (seenUnitNames.has(key)) {
        warnings.push(
          `الصنف "${productName}": تم تجاهل وحدة إضافية مكررة الاسم "${candidate.name}" (معامل ${candidate.multiplier}) لأن وحدة بنفس الاسم موجودة بالفعل في نفس الصف. غيّر اسم إحدى الوحدتين في ملف الاستيراد.`,
        );
        continue;
      }
      seenUnitNames.add(key);
    }
  }
  return warnings;
}
