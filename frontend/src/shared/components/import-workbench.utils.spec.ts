/* INV-IMPORT-PRODUCTS-BILINGUAL-NAMES-PAYLOAD: the products import sends ONLY
 * the normalized English field keys — the raw Arabic-header row is never spread
 * into the payload — so a 10,000-row import stays under the 10mb JSON limit. */

import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseImportFile } from '@/lib/browser';
import {
  aggregateImportResults,
  ChunkImportError,
  chunkImportRows,
  detectDuplicateImportUnits,
  IMPORT_CHUNK_SIZE,
  importRowsInChunks,
  normalizeImportRows,
  summarizeImportResult,
  type CsvRow,
  type ImportFieldMapping,
} from './import-workbench.utils';

// The products field mappings, as wired in SettingsBackupImportSection.
const PRODUCTS_MAPPINGS: ImportFieldMapping[] = [
  { key: 'name', label: 'اسم الصنف' },
  { key: 'nameEn', label: 'اسم الصنف (إنجليزي)' },
  { key: 'categoryName', label: 'القسم' },
  { key: 'supplierName', label: 'المورد' },
  { key: 'itemType', label: 'النوع' },
  { key: 'barcode', label: 'الباركود' },
  { key: 'costPrice', label: 'سعر التكلفة' },
  { key: 'retailPrice', label: 'سعر البيع' },
  { key: 'wholesalePrice', label: 'سعر الجملة' },
  { key: 'minStockQty', label: 'الحد الأدنى' },
  { key: 'stockQty', label: 'الكمية' },
  { key: 'warehouseName', label: 'المخزن' },
  { key: 'unitName', label: 'وحدة القياس الأساسية' },
  { key: 'saleUnit', label: 'وحدة البيع' },
  { key: 'purchaseUnit', label: 'وحدة الشراء' },
  { key: 'extraUnitName', label: 'اسم وحدة إضافية' },
  { key: 'extraUnitMultiplier', label: 'معامل الوحدة الإضافية' },
  { key: 'extraUnitBarcode', label: 'باركود الوحدة الإضافية' },
  { key: 'extraUnit2Name', label: 'اسم وحدة إضافية 2' },
  { key: 'extraUnit2Multiplier', label: 'معامل الوحدة الإضافية 2' },
  { key: 'extraUnit2Barcode', label: 'باركود الوحدة الإضافية 2' },
  { key: 'notes', label: 'ملاحظات' },
];

const PRODUCTS_RESOLVED: Record<string, string> = {
  name: 'اسم الصنف (إجباري)',
  nameEn: 'اسم الصنف (إنجليزي)',
  categoryName: 'القسم',
  supplierName: 'المورد',
  itemType: 'النوع',
  barcode: 'الباركود',
  costPrice: 'سعر التكلفة',
  retailPrice: 'سعر البيع',
  wholesalePrice: 'سعر الجملة',
  minStockQty: 'الحد الأدنى',
  stockQty: 'الكمية',
  warehouseName: 'المخزن',
  unitName: 'وحدة القياس الأساسية',
  saleUnit: 'وحدة البيع',
  purchaseUnit: 'وحدة الشراء',
  extraUnitName: 'اسم وحدة إضافية',
  extraUnitMultiplier: 'معامل الوحدة الإضافية',
  extraUnitBarcode: 'باركود الوحدة الإضافية',
  extraUnit2Name: 'اسم وحدة إضافية 2',
  extraUnit2Multiplier: 'معامل الوحدة الإضافية 2',
  extraUnit2Barcode: 'باركود الوحدة الإضافية 2',
  notes: 'ملاحظات',
};

function buildRawProductRow(i: number): CsvRow {
  const n = String(i + 1).padStart(6, '0');
  return {
    'اسم الصنف (إجباري)': `منتج اختبار ${i + 1}`,
    'اسم الصنف (إنجليزي)': `Test product ${i + 1}`,
    'الباركود': `T10K-${n}`,
    'القسم': 'عام',
    'المورد': 'مورد تجريبي',
    'النوع': 'product',
    'سعر التكلفة': '50',
    'سعر البيع': '70',
    'سعر الجملة': '60',
    'الحد الأدنى': '5',
    'الكمية': '24',
    'المخزن': '',
    'وحدة القياس الأساسية': 'قطعة',
    'وحدة البيع': 'علبة',
    'وحدة الشراء': 'كرتونة',
    'اسم وحدة إضافية': 'علبة',
    'معامل الوحدة الإضافية': '12',
    'باركود الوحدة الإضافية': '123456789013',
    'اسم وحدة إضافية 2': 'كرتونة',
    'معامل الوحدة الإضافية 2': '240',
    'باركود الوحدة الإضافية 2': '123456789014',
    'ملاحظات': 'ملاحظات',
  };
}

describe('normalizeImportRows', () => {
  it('sends only the normalized English keys — no Arabic-header key survives', () => {
    const raw: CsvRow = { ...buildRawProductRow(0), 'عمود غريب': 'يجب أن يسقط' };
    const [normalized] = normalizeImportRows([raw], PRODUCTS_MAPPINGS, PRODUCTS_RESOLVED);
    expect(Object.keys(normalized).sort()).toEqual(PRODUCTS_MAPPINGS.map((f) => f.key).sort());
    for (const key of Object.keys(raw)) {
      expect(normalized).not.toHaveProperty(key);
    }
    expect(normalized).toEqual({
      name: 'منتج اختبار 1',
      nameEn: 'Test product 1',
      barcode: 'T10K-000001',
      categoryName: 'عام',
      supplierName: 'مورد تجريبي',
      itemType: 'product',
      costPrice: '50',
      retailPrice: '70',
      wholesalePrice: '60',
      minStockQty: '5',
      stockQty: '24',
      warehouseName: '',
      unitName: 'قطعة',
      saleUnit: 'علبة',
      purchaseUnit: 'كرتونة',
      extraUnitName: 'علبة',
      extraUnitMultiplier: '12',
      extraUnitBarcode: '123456789013',
      extraUnit2Name: 'كرتونة',
      extraUnit2Multiplier: '240',
      extraUnit2Barcode: '123456789014',
      notes: 'ملاحظات',
    });
  });

  it('leaves out a field whose header was not found and trims values', () => {
    const raw: CsvRow = { 'اسم الصنف (إجباري)': '  منتج جديد  ', 'الباركود': '123' };
    const resolved = { name: 'اسم الصنف (إجباري)', barcode: 'الباركود' };
    const [normalized] = normalizeImportRows([raw], PRODUCTS_MAPPINGS, resolved);
    expect(normalized).toEqual({ name: 'منتج جديد', barcode: '123' });
  });

  it('keeps a 10,000-row products payload under the 10mb JSON limit', () => {
    const rawRows = Array.from({ length: 10000 }, (_, i) => buildRawProductRow(i));
    const normalizedRows = normalizeImportRows(rawRows, PRODUCTS_MAPPINGS, PRODUCTS_RESOLVED);
    const bodyBytes = new TextEncoder().encode(JSON.stringify({ rows: normalizedRows })).byteLength;
    expect(bodyBytes).toBeLessThan(10 * 1024 * 1024);
    expect(bodyBytes).toBeGreaterThan(2 * 1024 * 1024);
  });
});

/*
 * Chunked import (INV-IMPORT-CHUNKED-1000): one request carries at most 1,000
 * rows, so a 10,000-row file never runs as one minutes-long transaction that
 * the edge answers with a 504.
 */
describe('import workbench chunking', () => {
  const makeRows = (count: number): CsvRow[] =>
    Array.from({ length: count }, (_, i) => ({ name: `product-${i}`, barcode: `${i}` }));

  it('splits 10,000 rows into ten 1,000-row chunks in order', () => {
    const rows = makeRows(10000);
    const chunks = chunkImportRows(rows);
    expect(chunks).toHaveLength(10);
    for (const chunk of chunks) expect(chunk).toHaveLength(1000);
    expect(chunks[0][0]).toEqual({ name: 'product-0', barcode: '0' });
    expect(chunks[9][999]).toEqual({ name: 'product-9999', barcode: '9999' });
    expect(IMPORT_CHUNK_SIZE).toBe(1000);
  });

  it('keeps a remainder chunk and handles small inputs', () => {
    expect(chunkImportRows(makeRows(2500)).map((c) => c.length)).toEqual([1000, 1000, 500]);
    expect(chunkImportRows(makeRows(1000))).toHaveLength(1);
    expect(chunkImportRows(makeRows(1))).toHaveLength(1);
    expect(chunkImportRows([])).toEqual([]);
    expect(chunkImportRows(makeRows(1001)).map((c) => c.length)).toEqual([1000, 1]);
  });

  it('aggregates per-chunk counts and dedups repeated warnings', () => {
    const aggregate = aggregateImportResults([
      { ok: true, inserted: 1000, updated: 0, warnings: ['same warning'] },
      { ok: true, inserted: 800, updated: 200, skipped: 3, warnings: ['same warning', 'other warning'] },
      { ok: true, inserted: 0, updated: 0 },
    ]);
    expect(aggregate).toEqual({
      inserted: 1800,
      updated: 200,
      skipped: 3,
      warnings: ['same warning', 'other warning'],
    });
    expect(aggregateImportResults([])).toEqual({ inserted: 0, updated: 0, skipped: 0, warnings: [] });
  });

  it('sends each chunk in order and reports progress per chunk', async () => {
    const rows = makeRows(2500);
    const sent: CsvRow[][] = [];
    const progress: Array<{ doneRows: number; chunkIndex: number; chunkCount: number }> = [];
    const aggregate = await importRowsInChunks(
      rows,
      async (chunk) => {
        sent.push(chunk);
        return { inserted: chunk.length, updated: 0 };
      },
      (p) => progress.push({ doneRows: p.doneRows, chunkIndex: p.chunkIndex, chunkCount: p.chunkCount }),
    );
    expect(sent.map((c) => c.length)).toEqual([1000, 1000, 500]);
    expect(sent[0][0]).toEqual({ name: 'product-0', barcode: '0' });
    expect(sent[2][0]).toEqual({ name: 'product-2000', barcode: '2000' });
    expect(progress).toEqual([
      { doneRows: 1000, chunkIndex: 1, chunkCount: 3 },
      { doneRows: 2000, chunkIndex: 2, chunkCount: 3 },
      { doneRows: 2500, chunkIndex: 3, chunkCount: 3 },
    ]);
    expect(aggregate.inserted).toBe(2500);
  });

  it('stops at the first failed chunk and keeps the completed part', async () => {
    const rows = makeRows(2500);
    const sent: CsvRow[][] = [];
    let caught: unknown;
    try {
      await importRowsInChunks(rows, async (chunk) => {
        sent.push(chunk);
        if (sent.length === 2) throw new Error('network down');
        return { inserted: chunk.length, updated: 0 };
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChunkImportError);
    const failure = caught as ChunkImportError;
    expect(failure.partial).toEqual({ inserted: 1000, updated: 0, skipped: 0, warnings: [] });
    expect(failure.doneRows).toBe(1000);
    expect(failure.totalRows).toBe(2500);
    expect(failure.chunkIndex).toBe(2);
    expect(failure.chunkCount).toBe(3);
    expect(sent).toHaveLength(2);
  });

  it('sends nothing for an empty file', async () => {
    const sendChunk = () => {
      throw new Error('must not be called');
    };
    await expect(importRowsInChunks([], sendChunk)).resolves.toEqual({
      inserted: 0,
      updated: 0,
      skipped: 0,
      warnings: [],
    });
  });

  it('summarizes the aggregated result including skipped rows', () => {
    expect(summarizeImportResult({ inserted: 9000, updated: 800, skipped: 200 }, 10000, 'products.xlsx'))
      .toEqual({ kind: 'success', text: 'تمت العملية بنجاح (إضافة 9000، تحديث 800، تخطي 200) من products.xlsx.', warnings: [], warningGroups: [] });
    expect(summarizeImportResult({}, 10, 'f.csv').text).toContain('معالجة 10');
  });

  it('keeps a warned import a clear success and groups repeated row warnings by count', () => {
    const warnings = [
      'الصف 6 (محمصه فرح): العميل موجود مسبقًا، فتم تجاهل الرصيد الافتتاحي 63833 ولم يتغير رصيده الحالي.',
      'الصف 7 (كشك ذا ليون): العميل موجود مسبقًا، فتم تجاهل الرصيد الافتتاحي 14200 ولم يتغير رصيده الحالي.',
      'الصف 54 (امان السلام): خط سير مشترك "عربية 1961 و 9471" — اتسجل في الخطين عربية 1961 و عربية 9471.',
    ];
    const summary = summarizeImportResult({ inserted: 2, updated: 214, warnings }, 216, 'عملاء.xlsx');
    expect(summary.kind).toBe('success');
    expect(summary.text).toContain('تمت العملية بنجاح (إضافة 2، تحديث 214)');
    expect(summary.text).toContain('3 ملاحظة (اكتمل الاستيراد بنجاح دون أخطاء)');
    expect(summary.text).toContain('تم تجاهل الرصيد الافتتاحي');
    expect(summary.text).toContain(': 2');
    expect(summary.text).not.toContain('محمصه فرح');
    expect(summary.warnings).toEqual(warnings);
    expect(summary.warningGroups).toHaveLength(2);
  });
});

/*
 * INV-IMPORT-DUPLICATE-UNIT-PREVIEW-BLOCK: the import preview never
 * analysed units at all — it dumped the raw cells — so a sheet with
 * the same extra unit twice reached استيراد الآن with no warning and
 * the backend only reported the dropped duplicate after the import
 * (and after a bogus unit had been stored). The preview now runs the
 * same per-row duplicate check the backend runs in
 * syncProductUnitsFromImport, on the exact normalized rows the import
 * would send, and the workbench blocks submit while any warning
 * exists. The two fixture files below are the real
 * backend/test/fixtures/import/unit-b-duplicate-unit.xlsx and
 * unit-b-box-carton.xlsx, read through the real parseImportFile +
 * normalizeImportRows path: base قطعة, sale علبة, purchase كرتونة;
 * the duplicate file carries كرتونة ×24 twice, the box file
 * صندوق ×6 then كرتونة ×24. The warning names the unit exactly as
 * the backend will import it, so the preview warning and the
 * backend warning are the same string.
 */
describe('detectDuplicateImportUnits', () => {
  const FIXTURES_DIR = path.resolve(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    'backend',
    'test',
    'fixtures',
    'import',
  );

  async function readFixtureRows(fileName: string): Promise<CsvRow[]> {
    const bytes = readFileSync(path.join(FIXTURES_DIR, fileName));
    return parseImportFile(
      new File([bytes], fileName, {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    );
  }

  /* The exact normalized rows of the two fixture files (verified
   * cell by cell), so a re-exported sheet with a shifted column
   * fails here instead of silently re-pinning wrong data. */
  const EXPECTED_DUP_NORMALIZED = {
    name: 'اختبار وحدة مكررة',
    nameEn: 'New product',
    barcode: '777000000011',
    categoryName: 'عام',
    supplierName: 'مورد تجريبي',
    itemType: '',
    costPrice: '50',
    retailPrice: '70',
    wholesalePrice: '60',
    minStockQty: '5',
    stockQty: '240',
    warehouseName: 'رصيد الفرع الرئيسي',
    unitName: 'قطعة',
    saleUnit: 'علبة',
    purchaseUnit: 'كرتونة',
    extraUnitName: 'كرتونة',
    extraUnitMultiplier: '24',
    extraUnitBarcode: '777000000012',
    extraUnit2Name: 'كرتونة',
    extraUnit2Multiplier: '24',
    extraUnit2Barcode: '777000000013',
    notes: 'ملاحظات',
  };

  const EXPECTED_BOX_NORMALIZED = {
    name: 'اختبار صندوق كرتونة',
    nameEn: 'New product',
    barcode: '777000000001',
    categoryName: 'عام',
    supplierName: 'مورد تجريبي',
    itemType: '',
    costPrice: '50',
    retailPrice: '70',
    wholesalePrice: '60',
    minStockQty: '5',
    stockQty: '240',
    warehouseName: 'رصيد الفرع الرئيسي',
    unitName: 'قطعة',
    saleUnit: 'علبة',
    purchaseUnit: 'كرتونة',
    extraUnitName: 'صندوق',
    extraUnitMultiplier: '6',
    extraUnitBarcode: '777000000002',
    extraUnit2Name: 'كرتونة',
    extraUnit2Multiplier: '24',
    extraUnit2Barcode: '777000000003',
    notes: 'ملاحظات',
  };

  const normalized = (rows: CsvRow[]) => normalizeImportRows(rows, PRODUCTS_MAPPINGS, PRODUCTS_RESOLVED);

  let dupNormalized: CsvRow[];
  let boxNormalized: CsvRow[];

  beforeAll(async () => {
    dupNormalized = normalized(await readFixtureRows('unit-b-duplicate-unit.xlsx'));
    boxNormalized = normalized(await readFixtureRows('unit-b-box-carton.xlsx'));
  });

  it('reads the duplicate fixture file: كرتونة ×24 twice, exact backend warning', () => {
    expect(dupNormalized).toEqual([EXPECTED_DUP_NORMALIZED]);
    const warnings = detectDuplicateImportUnits(dupNormalized);
    expect(warnings).toEqual([
      'الصنف "اختبار وحدة مكررة": تم تجاهل وحدة إضافية مكررة الاسم "كرتونة" (معامل 24) لأن وحدة بنفس الاسم موجودة بالفعل في نفس الصف. غيّر اسم إحدى الوحدتين في ملف الاستيراد.',
    ]);
  });

  it('reads the box/carton fixture file: صندوق ×6 + كرتونة ×24, no warning', () => {
    expect(boxNormalized).toEqual([EXPECTED_BOX_NORMALIZED]);
    expect(detectDuplicateImportUnits(boxNormalized)).toEqual([]);
  });

  it('passes the clean template row: علبة ×12 + كرتونة ×240', () => {
    expect(detectDuplicateImportUnits(normalized([buildRawProductRow(0)]))).toEqual([]);
  });

  it('flags an extra unit that repeats the base unit name', () => {
    const warnings = detectDuplicateImportUnits([
      { name: 'منتج', unitName: 'قطعة', extraUnitName: 'قطعة', extraUnitMultiplier: '2' },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('منتج');
    expect(warnings[0]).toContain('"قطعة"');
    expect(warnings[0]).toContain('2');
  });

  it('normalizes English aliases before comparing: carton vs كرتونة is a duplicate', () => {
    const warnings = detectDuplicateImportUnits([
      {
        name: 'منتج',
        unitName: 'piece',
        extraUnitName: 'carton',
        extraUnitMultiplier: '24',
        extraUnit2Name: 'كرتونة',
        extraUnit2Multiplier: '6',
      },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"كرتونة"');
    expect(warnings[0]).toContain('6');
  });

  it('infers the first extra from the purchase unit, then flags the repeated second extra', () => {
    const warnings = detectDuplicateImportUnits([
      {
        name: 'منتج',
        unitName: 'قطعة',
        saleUnit: 'علبة',
        purchaseUnit: 'كرتونة',
        extraUnitName: '',
        extraUnitMultiplier: '24',
        extraUnit2Name: 'كرتونة',
        extraUnit2Multiplier: '12',
      },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"كرتونة"');
    expect(warnings[0]).toContain('12');
  });

  it('skips an extra unit smaller than the base without warning, like the backend', () => {
    expect(
      detectDuplicateImportUnits([
        {
          name: 'منتج',
          unitName: 'علبة',
          extraUnitName: 'قطعة',
          extraUnitMultiplier: '5',
          extraUnit2Name: 'قطعة',
          extraUnit2Multiplier: '10',
        },
      ]),
    ).toEqual([]);
  });

  it('ignores rows with no product name, like the backend skips them', () => {
    expect(
      detectDuplicateImportUnits([
        { name: '', nameEn: '', extraUnitName: 'كرتونة', extraUnitMultiplier: '24', extraUnit2Name: 'كرتونة', extraUnit2Multiplier: '6' },
      ]),
    ).toEqual([]);
  });

  it('ignores rows without unit fields (non-products workbenches never warn)', () => {
    expect(detectDuplicateImportUnits([{ name: 'x', barcode: '1' }])).toEqual([]);
    expect(detectDuplicateImportUnits([])).toEqual([]);
  });

  it('parses Arabic-Indic multipliers and skips non-numeric ones', () => {
    expect(
      detectDuplicateImportUnits([
        {
          name: 'منتج',
          unitName: 'قطعة',
          extraUnitName: 'كرتونة',
          extraUnitMultiplier: '٢٤',
          extraUnit2Name: 'كرتونة',
          extraUnit2Multiplier: '٦',
        },
      ]),
    ).toHaveLength(1);
    expect(
      detectDuplicateImportUnits([
        { name: 'منتج', unitName: 'قطعة', extraUnitName: 'كرتونة', extraUnitMultiplier: 'abc', extraUnit2Name: 'كرتونة', extraUnit2Multiplier: '6' },
      ]),
    ).toEqual([]);
  });

  it('reports one warning per duplicate row and nothing for clean rows', () => {
    const warnings = detectDuplicateImportUnits([...dupNormalized, ...boxNormalized, ...normalized([buildRawProductRow(0)])]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('اختبار وحدة مكررة');
  });
});
