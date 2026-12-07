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
 *  1. the backend: the exact normalized payloads of the two unit-b
 *     fixtures (unit-b-duplicate-unit.xlsx and
 *     unit-b-box-carton.xlsx, read by header) through the real
 *     SettingsImportService on PGlite — the duplicate row returns
 *     exactly one warning naming the product, the dropped unit and
 *     its multiplier, and stores only the first extra unit; the
 *     box/carton row returns no warnings. The opening-stock path is
 *     excluded (stockQty omitted) exactly as in the existing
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
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { Kysely } from 'kysely';
import { PGlite } from '@electric-sql/pglite';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { SettingsImportService } from '../../src/modules/settings/services/settings-import.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import type { AuditService } from '../../src/core/audit/audit.service';

const NEW_INV = 'INV-IMPORT-DUPLICATE-UNIT-PREVIEW-BLOCK';
const NEW_SPEC = 'import-duplicate-unit-warning.spec.ts';

const BACKEND = path.join(__dirname, '..', '..');
const ROOT = path.join(BACKEND, '..');
const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');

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
  const pg = new PGlite();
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

    // 1) The duplicate fixture, exactly as the workbench normalizes it
    // (by header): the extra-unit columns hold the factor in the name
    // cell, so the backend reads both extras as the unit "24" — the
    // second is dropped with one warning naming product, unit and
    // multiplier, and only the first extra unit is stored.
    const dup = await service.importProducts(
      [
        {
          name: 'اختبار وحدة مكررة',
          nameEn: 'New product',
          barcode: '777000000011',
          categoryName: 'عام',
          supplierName: 'مورد تجريبي',
          costPrice: '50',
          retailPrice: '70',
          wholesalePrice: '60',
          minStockQty: '5',
          warehouseName: 'رصيد الفرع الرئيسي',
          unitName: 'قطعة',
          saleUnit: 'علبة',
          purchaseUnit: 'كرتونة',
          extraUnitName: '24',
          extraUnitMultiplier: '777000000012',
          extraUnitBarcode: 'كرتونة',
          extraUnit2Name: '24',
          extraUnit2Multiplier: '777000000013',
          extraUnit2Barcode: '123456789014',
          notes: 'ملاحظات',
        },
      ],
      actor,
    );
    assert.equal(dup.inserted, 1);
    const dupWarnings = dup.warnings as string[];
    assert.equal(dupWarnings.length, 1);
    assert.equal(
      dupWarnings[0],
      'الصنف "اختبار وحدة مكررة": تم تجاهل وحدة إضافية مكررة الاسم "24" (معامل 777000000013) لأن وحدة بنفس الاسم موجودة بالفعل في نفس الصف. غيّر اسم إحدى الوحدتين في ملف الاستيراد.',
    );
    const dupProd = await db
      .selectFrom('products')
      .select(['id'])
      .where('barcode', '=', '777000000011')
      .executeTakeFirstOrThrow();
    const dupUnits = await db
      .selectFrom('product_units')
      .selectAll()
      .where('product_id', '=', Number(dupProd.id))
      .orderBy('multiplier', 'asc')
      .execute();
    assert.deepEqual(
      dupUnits.map((u) => ({ name: u.name, multiplier: Number(u.multiplier) })),
      [
        { name: 'قطعة', multiplier: 1 },
        { name: '24', multiplier: 777000000012 },
      ],
    );

    // 2) The box/carton control fixture: distinct extra units, no
    // warning, all three levels stored.
    const box = await service.importProducts(
      [
        {
          name: 'اختبار صندوق كرتونة',
          nameEn: 'New product',
          barcode: '777000000001',
          categoryName: 'عام',
          supplierName: 'مورد تجريبي',
          costPrice: '50',
          retailPrice: '70',
          wholesalePrice: '60',
          minStockQty: '5',
          warehouseName: 'رصيد الفرع الرئيسي',
          unitName: 'قطعة',
          saleUnit: 'علبة',
          purchaseUnit: 'صندوق',
          extraUnitName: '6',
          extraUnitMultiplier: '777000000002',
          extraUnitBarcode: 'كرتونة',
          extraUnit2Name: '24',
          extraUnit2Multiplier: '777000000003',
          extraUnit2Barcode: '123456789014',
          notes: 'ملاحظات',
        },
      ],
      actor,
    );
    assert.equal(box.inserted, 1);
    assert.deepEqual(box.warnings, []);
    const boxProd = await db
      .selectFrom('products')
      .select(['id'])
      .where('barcode', '=', '777000000001')
      .executeTakeFirstOrThrow();
    const boxUnits = await db
      .selectFrom('product_units')
      .selectAll()
      .where('product_id', '=', Number(boxProd.id))
      .orderBy('multiplier', 'asc')
      .execute();
    assert.deepEqual(
      boxUnits.map((u) => ({ name: u.name, multiplier: Number(u.multiplier) })),
      [
        { name: 'قطعة', multiplier: 1 },
        { name: '6', multiplier: 777000000002 },
        { name: '24', multiplier: 777000000003 },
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
    assert.ok(
      workbench.includes('shownUnitWarnings'),
      'the preview must render the duplicate warnings',
    );
    assert.ok(
      workbench.includes('unitWarnings.length > 0'),
      'submit must stay disabled while a duplicate-unit warning exists',
    );

    // 4) The invariant entry exists exactly once.
    const invariants = read('ARCHITECTURE_INVARIANTS.md');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, `${NEW_INV} must appear exactly once in ARCHITECTURE_INVARIANTS.md`);

    // 5) The guard tail holds the newest id exactly once.
    const guard = read('backend/test/critical/architecture-guard.spec.ts');
    const guardCount = (guard.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');

    // 6) Wiring: this spec is present in both critical lists (presence
    // only — no hand-written count and no last-entry pin, so a later
    // package cannot turn this guard red by appending).
    const specsJson = JSON.parse(
      readFileSync(path.join(BACKEND, 'scripts', 'critical-specs.json'), 'utf8'),
    ) as { specs: string[] };
    const pkg = JSON.parse(readFileSync(path.join(BACKEND, 'package.json'), 'utf8')) as {
      scripts: { 'test:critical:serial': string };
    };
    const chain = pkg.scripts['test:critical:serial']
      .split('&&')
      .map((part) => part.trim().replace(/^ts-node\s+/, ''))
      .filter((part) => part.endsWith('.spec.ts'));
    assert.ok(
      specsJson.specs.includes(`test/critical/${NEW_SPEC}`),
      'critical-specs.json must list this spec',
    );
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
