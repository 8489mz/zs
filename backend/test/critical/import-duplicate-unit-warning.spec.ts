/* Duplicate extra-unit warning in the import preview
 * (INV-IMPORT-DUPLICATE-UNIT-PREVIEW-BLOCK).
 *
 * The products import preview used to show the raw file cells with no
 * unit analysis at all, so a sheet with the same extra unit twice
 * reached استيراد الآن with no warning: the backend only reported the
 * dropped duplicate in result.warnings after the import, once a bogus
 * extra unit had already been stored. The preview now runs the same
 * per-row duplicate check the backend runs, on the exact normalized
 * rows the import would send, and the workbench blocks submit while
 * any warning exists.
 *
 * This spec pins both halves against the real code:
 *  1. the backend: the two unit-b fixture files
 *     (backend/test/fixtures/import/unit-b-duplicate-unit.xlsx and
 *     unit-b-box-carton.xlsx — the corrected sheets, verified
 *     cell by cell) are read by header, normalized to the exact
 *     English keys the workbench sends, and run through the real
 *     SettingsImportService on PGlite. The duplicate row returns
 *     exactly one warning naming the product, the dropped unit
 *     كرتونة and its multiplier 24, and stores قطعة ×1 + كرتونة ×24;
 *     the box/carton row returns no warnings and stores قطعة ×1 +
 *     صندوق ×6 + كرتونة ×24. The opening-stock path is excluded
 *     (stockQty dropped from the import call, after it is asserted
 *     as part of the normalized row) exactly as in the existing
 *     settings-import-3-units cases: it is covered by the
 *     opening-balances specs and does not touch unit dedupe.
 *  2. the frontend wiring: the shared workbench computes the
 *     duplicate warnings from the normalized rows, renders them in
 *     the preview, and disables استيراد الآن while any exist.
 *
 * Run with ts-node from backend/:
 *   ts-node test/critical/import-duplicate-unit-warning.spec.ts
 */
import 'reflect-metadata';
import { GUARD_TAIL_INV } from '../pins';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { Kysely } from 'kysely';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { SettingsImportService } from '../../src/modules/settings/services/settings-import.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import type { AuditService } from '../../src/core/audit/audit.service';

const NEW_INV = 'INV-IMPORT-DUPLICATE-UNIT-PREVIEW-BLOCK';
const NEW_SPEC = 'import-duplicate-unit-warning.spec.ts';

const BACKEND = path.join(__dirname, '..', '..');
const ROOT = path.join(BACKEND, '..');
const FIXTURES = path.join(BACKEND, 'test', 'fixtures', 'import');
const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');

/* The 21 fixture headers, in file order. A re-exported sheet with a
 * shifted column fails here before any unit assertion can go green
 * on wrong data again. */
const FIXTURE_HEADERS = [
  'اسم الصنف (إجباري)',
  'اسم الصنف (إنجليزي)',
  'الباركود',
  'القسم',
  'المورد',
  'سعر التكلفة',
  'سعر البيع',
  'سعر الجملة',
  'الحد الأدنى',
  'الكمية',
  'المخزن',
  'وحدة القياس الأساسية',
  'وحدة البيع',
  'وحدة الشراء',
  'اسم وحدة إضافية',
  'معامل الوحدة الإضافية',
  'باركود الوحدة الإضافية',
  'اسم وحدة إضافية 2',
  'معامل الوحدة الإضافية 2',
  'باركود الوحدة الإضافية 2',
  'ملاحظات',
];

/* Header -> normalized key, the same mapping the workbench's
 * normalizeImportRows applies (frontend PRODUCTS_RESOLVED). */
const HEADER_TO_KEY: Record<string, string> = {
  'اسم الصنف (إجباري)': 'name',
  'اسم الصنف (إنجليزي)': 'nameEn',
  الباركود: 'barcode',
  القسم: 'categoryName',
  المورد: 'supplierName',
  'سعر التكلفة': 'costPrice',
  'سعر البيع': 'retailPrice',
  'سعر الجملة': 'wholesalePrice',
  'الحد الأدنى': 'minStockQty',
  الكمية: 'stockQty',
  المخزن: 'warehouseName',
  'وحدة القياس الأساسية': 'unitName',
  'وحدة البيع': 'saleUnit',
  'وحدة الشراء': 'purchaseUnit',
  'اسم وحدة إضافية': 'extraUnitName',
  'معامل الوحدة الإضافية': 'extraUnitMultiplier',
  'باركود الوحدة الإضافية': 'extraUnitBarcode',
  'اسم وحدة إضافية 2': 'extraUnit2Name',
  'معامل الوحدة الإضافية 2': 'extraUnit2Multiplier',
  'باركود الوحدة الإضافية 2': 'extraUnit2Barcode',
  ملاحظات: 'notes',
};

/* The exact normalized rows of the two fixture files, read by header:
 * base قطعة, sale علبة, purchase كرتونة; the duplicate file carries
 * كرتونة ×24 twice (barcodes 777000000012 / 777000000013), the box
 * file صندوق ×6 (777000000002) then كرتونة ×24 (777000000003). */
const EXPECTED_DUP_ROW = {
  name: 'اختبار وحدة مكررة',
  nameEn: 'New product',
  barcode: '777000000011',
  categoryName: 'عام',
  supplierName: 'مورد تجريبي',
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

const EXPECTED_BOX_ROW = {
  name: 'اختبار صندوق كرتونة',
  nameEn: 'New product',
  barcode: '777000000001',
  categoryName: 'عام',
  supplierName: 'مورد تجريبي',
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

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/* Minimal .xlsx reader for the fixture files (one sheet, header row +
 * one data row; inline strings, shared strings if present). The
 * backend has no SheetJS dependency; AdmZip is already a backend
 * dependency and is used by other specs. Deliberately small: it
 * reads cell values by header, nothing more. */
function readXlsxRowsByHeader(fileName: string): Array<Record<string, string>> {
  const zip = new AdmZip(path.join(FIXTURES, fileName));
  const sheetEntry = zip.getEntry('xl/worksheets/sheet1.xml');
  assert.ok(sheetEntry, `${fileName} must contain xl/worksheets/sheet1.xml`);
  const sheetXml = sheetEntry.getData().toString('utf8');
  const shared: string[] = [];
  const sharedEntry = zip.getEntry('xl/sharedStrings.xml');
  if (sharedEntry) {
    const sharedXml = sharedEntry.getData().toString('utf8');
    for (const match of sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push(decodeXmlEntities(match[1].replace(/<[^>]+>/g, '')));
    }
  }
  const colIndex = (ref: string): number => {
    const letters = ref.replace(/\d+$/, '');
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };
  const cellValue = (attrs: string, inner: string | undefined): string => {
    const type = /t="([^"]*)"/.exec(attrs)?.[1] ?? '';
    const body = inner ?? '';
    if (type === 'inlineStr') {
      return [...body.matchAll(/<t>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1])).join('');
    }
    const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '';
    if (type === 's') {
      const idx = Number(raw);
      assert.ok(Number.isInteger(idx) && shared[idx] !== undefined, `${fileName}: bad shared-string index ${raw}`);
      return shared[idx];
    }
    return decodeXmlEntities(raw);
  };
  const grid: Array<Array<[number, string]>> = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: Array<[number, string]> = [];
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /r="([A-Z]+\d+)"/.exec(cellMatch[1])?.[1];
      assert.ok(ref, `${fileName}: cell without a ref`);
      cells.push([colIndex(ref), cellValue(cellMatch[1], cellMatch[2])]);
    }
    grid.push(cells);
  }
  assert.ok(grid.length >= 1, `${fileName} must have a header row`);
  const headers = grid[0].map(([, value]) => value);
  assert.deepEqual(headers, FIXTURE_HEADERS, `${fileName} headers must match the fixture column order`);
  return grid.slice(1).map((cells) => {
    const row: Record<string, string> = {};
    for (const [idx, value] of cells) row[headers[idx]] = value;
    for (const header of headers) row[header] ??= '';
    return row;
  });
}

function normalizeFixtureRow(raw: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [header, key] of Object.entries(HEADER_TO_KEY)) {
    if (raw[header] !== undefined && raw[header] !== '') normalized[key] = raw[header].trim();
  }
  return normalized;
}

const tenantId = 'tenant-dupunit-preview';
const accountId = 'account-dupunit-preview';

const actor: AuthContext = {
  userId: 1,
  username: 'admin',
  role: 'admin',
  permissions: ['settings', 'canManageSettings'],
  sessionId: 'sess-dupunit-preview',
  tenantId,
  accountId,
};

async function makeDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE product_categories (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      name text,
      is_active boolean DEFAULT true
    );
    CREATE TABLE suppliers (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      name text,
      phone text,
      address text,
      balance numeric DEFAULT 0,
      notes text,
      is_active boolean DEFAULT true
    );
    CREATE TABLE branches (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      name text,
      default_stock_location_id bigint,
      is_active boolean DEFAULT true
    );
    CREATE TABLE stock_locations (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      name text,
      branch_id bigint,
      location_type text,
      is_active boolean DEFAULT true
    );
    CREATE TABLE products (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      name text,
      name_en text,
      barcode text,
      category_id bigint,
      supplier_id bigint,
      item_type text,
      cost_price numeric DEFAULT 0,
      retail_price numeric DEFAULT 0,
      wholesale_price numeric DEFAULT 0,
      min_stock_qty numeric DEFAULT 0,
      stock_qty numeric DEFAULT 0,
      notes text,
      metadata text,
      is_active boolean DEFAULT true,
      created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE product_units (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      product_id bigint NOT NULL,
      name text NOT NULL,
      multiplier numeric NOT NULL,
      barcode text,
      is_base_unit boolean DEFAULT false,
      is_sale_unit_default boolean DEFAULT false,
      is_purchase_unit_default boolean DEFAULT false
    );
  `);
  await pg.exec(`
    INSERT INTO branches (id, tenant_id, account_id, name, default_stock_location_id, is_active)
    VALUES (1, '${tenantId}', '${accountId}', 'الفرع الرئيسي', 1, true);
    INSERT INTO stock_locations (id, tenant_id, account_id, name, branch_id, location_type, is_active)
    VALUES (1, '${tenantId}', '${accountId}', 'رصيد الفرع الرئيسي', 1, 'branch_stock', true);
  `);
  return db;
}

async function run(): Promise<void> {
  const db = await makeDb();
  try {
    const auditStub = { log: async () => undefined } as unknown as AuditService;
    const service = new SettingsImportService(db, auditStub);

    // 1) The duplicate fixture, read from the real file by header and
    // normalized to the exact keys the workbench sends. The second
    // كرتونة ×24 is dropped with one warning naming product, unit and
    // multiplier, and only the first extra unit is stored.
    const dupRawRows = readXlsxRowsByHeader('unit-b-duplicate-unit.xlsx');
    assert.equal(dupRawRows.length, 1, 'the duplicate fixture must hold exactly one data row');
    const dupRow = normalizeFixtureRow(dupRawRows[0]);
    assert.deepEqual(dupRow, EXPECTED_DUP_ROW, 'the duplicate fixture row must match the verified cells');
    const { stockQty: _dupStock, ...dupImportRow } = dupRow;
    const dup = await service.importProducts([dupImportRow], actor);
    assert.equal(dup.inserted, 1);
    const dupWarnings = dup.warnings as string[];
    assert.equal(dupWarnings.length, 1);
    assert.equal(
      dupWarnings[0],
      'الصنف "اختبار وحدة مكررة": تم تجاهل وحدة إضافية مكررة الاسم "كرتونة" (معامل 24) لأن وحدة بنفس الاسم موجودة بالفعل في نفس الصف. غيّر اسم إحدى الوحدتين في ملف الاستيراد.',
    );
    const dupProd = await db
      .selectFrom('products')
      .select(['id'])
      .where('barcode', '=', '777000000011')
      .executeTakeFirstOrThrow();
    const dupUnits = await db
      .selectFrom('product_units')
      .select(['name', 'multiplier', 'barcode', 'is_base_unit', 'is_sale_unit_default', 'is_purchase_unit_default'])
      .where('product_id', '=', Number(dupProd.id))
      .orderBy('multiplier', 'asc')
      .execute();
    assert.deepEqual(
      dupUnits.map((u) => ({
        name: u.name,
        multiplier: Number(u.multiplier),
        barcode: u.barcode,
        isBase: u.is_base_unit,
        isSaleDefault: u.is_sale_unit_default,
        isPurchaseDefault: u.is_purchase_unit_default,
      })),
      [
        {
          name: 'قطعة',
          multiplier: 1,
          barcode: '777000000011',
          isBase: true,
          isSaleDefault: true,
          isPurchaseDefault: false,
        },
        {
          name: 'كرتونة',
          multiplier: 24,
          barcode: '777000000012',
          isBase: false,
          isSaleDefault: false,
          isPurchaseDefault: true,
        },
      ],
    );

    // 2) The box/carton control fixture: distinct extra units, no
    // warning, all three levels stored.
    const boxRawRows = readXlsxRowsByHeader('unit-b-box-carton.xlsx');
    assert.equal(boxRawRows.length, 1, 'the box/carton fixture must hold exactly one data row');
    const boxRow = normalizeFixtureRow(boxRawRows[0]);
    assert.deepEqual(boxRow, EXPECTED_BOX_ROW, 'the box/carton fixture row must match the verified cells');
    const { stockQty: _boxStock, ...boxImportRow } = boxRow;
    const box = await service.importProducts([boxImportRow], actor);
    assert.equal(box.inserted, 1);
    assert.deepEqual(box.warnings, []);
    const boxProd = await db
      .selectFrom('products')
      .select(['id'])
      .where('barcode', '=', '777000000001')
      .executeTakeFirstOrThrow();
    const boxUnits = await db
      .selectFrom('product_units')
      .select(['name', 'multiplier', 'barcode', 'is_base_unit', 'is_sale_unit_default', 'is_purchase_unit_default'])
      .where('product_id', '=', Number(boxProd.id))
      .orderBy('multiplier', 'asc')
      .execute();
    assert.deepEqual(
      boxUnits.map((u) => ({
        name: u.name,
        multiplier: Number(u.multiplier),
        barcode: u.barcode,
        isBase: u.is_base_unit,
        isSaleDefault: u.is_sale_unit_default,
        isPurchaseDefault: u.is_purchase_unit_default,
      })),
      [
        {
          name: 'قطعة',
          multiplier: 1,
          barcode: '777000000001',
          isBase: true,
          isSaleDefault: true,
          isPurchaseDefault: false,
        },
        {
          name: 'صندوق',
          multiplier: 6,
          barcode: '777000000002',
          isBase: false,
          isSaleDefault: false,
          isPurchaseDefault: false,
        },
        {
          name: 'كرتونة',
          multiplier: 24,
          barcode: '777000000003',
          isBase: false,
          isSaleDefault: false,
          isPurchaseDefault: true,
        },
      ],
    );

    // 3) Frontend wiring: the shared workbench computes the duplicate
    // warnings from the normalized rows, renders them in the preview,
    // and disables استيراد الآن while any exist.
    const utils = read('frontend/src/shared/components/import-workbench.utils.ts');
    assert.ok(
      utils.includes('export function detectDuplicateImportUnits'),
      'the workbench utils must export the duplicate-unit check',
    );
    assert.ok(
      utils.includes('تم تجاهل وحدة إضافية مكررة الاسم'),
      'the preview warning must be verbatim the backend warning',
    );
    const workbench = read('frontend/src/shared/components/ImportWorkbench.tsx');
    assert.ok(
      workbench.includes('detectDuplicateImportUnits('),
      'the workbench must run the duplicate check on the preview rows',
    );
    assert.ok(
      workbench.includes('normalizeImportRows(rows, normalizedFieldMappings, resolvedHeaderByFieldKey)'),
      'the check must run on the exact normalized rows the import would send',
    );
    assert.ok(workbench.includes('shownUnitWarnings'), 'the preview must render the duplicate warnings');
    assert.ok(
      workbench.includes('unitWarnings.length > 0'),
      'submit must stay disabled while a duplicate-unit warning exists',
    );

    // 4) The invariant entry exists exactly once.
    const invariants = read('ARCHITECTURE_INVARIANTS.md');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, `${NEW_INV} must appear exactly once in ARCHITECTURE_INVARIANTS.md`);

    // 5) The guard tail holds the newest id exactly once. This spec's
    // own INV stays in the invariants file (step 4); the tail moved on
    // with later packages, so the guard pin uses the newest tail id.
    const guard = read('backend/test/critical/architecture-guard.spec.ts');
    const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
    assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');

    // 6) Wiring: this spec is present in both critical lists (presence
    // only — no hand-written count and no last-entry pin, so a later
    // package cannot turn this guard red by appending).
    const specsJson = JSON.parse(readFileSync(path.join(BACKEND, 'scripts', 'critical-specs.json'), 'utf8')) as {
      specs: string[];
    };
    const pkg = JSON.parse(readFileSync(path.join(BACKEND, 'package.json'), 'utf8')) as {
      scripts: { 'test:critical:serial': string };
    };
    const chain = pkg.scripts['test:critical:serial']
      .split('&&')
      .map((part) => part.trim().replace(/^ts-node\s+/, ''))
      .filter((part) => part.endsWith('.spec.ts'));
    assert.ok(specsJson.specs.includes(`test/critical/${NEW_SPEC}`), 'critical-specs.json must list this spec');
    assert.ok(chain.includes(`test/critical/${NEW_SPEC}`), 'the serial chain must list this spec');
    assert.deepEqual(
      [...specsJson.specs].sort(),
      [...chain].sort(),
      'critical-specs.json and the serial chain must list the same specs',
    );

    console.log('import-duplicate-unit-warning.spec: ok');
  } finally {
    await db.destroy();
  }
}

void run();
