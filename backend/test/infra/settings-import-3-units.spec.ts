import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { SettingsImportService } from '../../src/modules/settings/services/settings-import.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import type { AuditService } from '../../src/core/audit/audit.service';

const tenantId = 'tenant-3units';
const accountId = 'account-3units';

const actor: AuthContext = {
  userId: 1,
  username: 'admin',
  role: 'admin',
  permissions: ['settings', 'canManageSettings'],
  sessionId: 'sess-3units',
  tenantId,
  accountId,
};

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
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
  return { pg, db };
}

async function run(): Promise<void> {
  const { pg, db } = await makeDb();
  const auditStub = { log: async () => undefined } as unknown as AuditService;
  const service = new SettingsImportService(db, auditStub);

  // 1) Normalized English keys as emitted by ImportWorkbench (3 levels: قطعة + علبة + كرتونة)
  const res1 = await service.importProducts(
    [
      {
        name: 'بسكوت 3 وحدات',
        barcode: '622100100',
        categoryName: 'حلويات',
        costPrice: '4',
        retailPrice: '5',
        wholesalePrice: '4.5',
        unitName: 'قطعة',
        saleUnit: 'علبة',
        purchaseUnit: 'كرتونة',
        extraUnitName: 'علبة',
        extraUnitMultiplier: '12',
        extraUnitBarcode: '622100101',
        extraUnit2Name: 'كرتونة',
        extraUnit2Multiplier: '240',
        extraUnit2Barcode: '622100102',
      },
    ],
    actor,
  );
  assert.equal(res1.inserted, 1);

  const units1 = await db
    .selectFrom('product_units')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .orderBy('multiplier', 'asc')
    .execute();
  assert.equal(units1.length, 3, 'Should create all 3 unit levels');
  assert.deepEqual(
    units1.map((u) => ({
      name: u.name,
      multiplier: Number(u.multiplier),
      barcode: u.barcode,
      isBase: u.is_base_unit,
      isSale: u.is_sale_unit_default,
      isPurchase: u.is_purchase_unit_default,
    })),
    [
      { name: 'قطعة', multiplier: 1, barcode: '622100100', isBase: true, isSale: false, isPurchase: false },
      { name: 'علبة', multiplier: 12, barcode: '622100101', isBase: false, isSale: true, isPurchase: false },
      { name: 'كرتونة', multiplier: 240, barcode: '622100102', isBase: false, isSale: false, isPurchase: true },
    ],
  );

  // 2) Arabic headers directly, purchaseUnit omitted -> largest extra unit defaults to purchase,
  //    and duplicate barcode between extraUnit1 and extraUnit2 is nulled on extraUnit2.
  const res2 = await service.importProducts(
    [
      {
        'اسم الصنف (إجباري)': 'عصير 3 وحدات',
        الباركود: '622200200',
        'وحدة القياس الأساسية': 'قطعة',
        'اسم وحدة إضافية': 'باكت',
        'معامل الوحدة الإضافية': 6,
        'باركود الوحدة الإضافية': '622200201',
        'اسم وحدة إضافية 2': 'كرتونة',
        'معامل الوحدة الإضافية 2': 24,
        'باركود الوحدة الإضافية 2': '622200201',
      },
    ],
    actor,
  );
  assert.equal(res2.inserted, 1);

  const prod2 = await db
    .selectFrom('products')
    .select(['id'])
    .where('barcode', '=', '622200200')
    .executeTakeFirstOrThrow();
  const units2 = await db
    .selectFrom('product_units')
    .selectAll()
    .where('product_id', '=', Number(prod2.id))
    .orderBy('multiplier', 'asc')
    .execute();
  assert.equal(units2.length, 3);
  assert.equal(units2[1]?.barcode, '622200201');
  assert.equal(units2[2]?.barcode, null);
  assert.equal(units2[2]?.is_purchase_unit_default, true);
  assert.equal(units2[0]?.is_sale_unit_default, true);

  // 3) 2-unit backward compatibility: updating product with only 2 units replaces 3 units cleanly with 2
  const res3 = await service.importProducts(
    [
      {
        name: 'عصير 3 وحدات',
        barcode: '622200200',
        unitName: 'علبة',
        extraUnitName: 'كرتونة',
        extraUnitMultiplier: '12',
      },
    ],
    actor,
  );
  assert.equal(res3.updated, 1);
  const units3 = await db
    .selectFrom('product_units')
    .selectAll()
    .where('product_id', '=', Number(prod2.id))
    .orderBy('multiplier', 'asc')
    .execute();
  assert.equal(units3.length, 2);
  assert.equal(units3[0]?.name, 'علبة');
  assert.equal(units3[1]?.name, 'كرتونة');
  assert.equal(Number(units3[1]?.multiplier), 12);

  // 4) INV-IMPORT-UNIT-NAMES-DISTINCT: English piece/box/carton are
  //    three distinct pack levels (قطعة + صندوق + كرتونة). Box and
  //    carton both used to normalize to كرتونة, so the dedupe dropped
  //    one level and a 3-level product could never import intact.
  const res4 = await service.importProducts(
    [
      {
        name: 'شاي صندوق وكرتونة',
        barcode: '622300300',
        unitName: 'piece',
        extraUnitName: 'box',
        extraUnitMultiplier: '6',
        extraUnitBarcode: '622300301',
        extraUnit2Name: 'carton',
        extraUnit2Multiplier: '24',
        extraUnit2Barcode: '622300302',
      },
    ],
    actor,
  );
  assert.equal(res4.inserted, 1);
  assert.deepEqual(res4.warnings, []);
  const prod4 = await db
    .selectFrom('products')
    .select(['id'])
    .where('barcode', '=', '622300300')
    .executeTakeFirstOrThrow();
  const units4 = await db
    .selectFrom('product_units')
    .selectAll()
    .where('product_id', '=', Number(prod4.id))
    .orderBy('multiplier', 'asc')
    .execute();
  assert.deepEqual(
    units4.map((u) => ({ name: u.name, multiplier: Number(u.multiplier) })),
    [
      { name: 'قطعة', multiplier: 1 },
      { name: 'صندوق', multiplier: 6 },
      { name: 'كرتونة', multiplier: 24 },
    ],
  );

  // 5) A genuinely duplicate-named extra unit is still dropped, but
  //    never silently: the import result carries a row warning naming
  //    the product, the dropped unit and its multiplier.
  const res5 = await service.importProducts(
    [
      {
        name: 'قهوة وحدة مكررة',
        barcode: '622400400',
        unitName: 'piece',
        extraUnitName: 'كرتونة',
        extraUnitMultiplier: '6',
        extraUnit2Name: 'carton',
        extraUnit2Multiplier: '24',
      },
    ],
    actor,
  );
  assert.equal(res5.inserted, 1);
  const warnings5 = res5.warnings as string[];
  assert.equal(warnings5.length, 1);
  assert.ok(warnings5[0]?.includes('قهوة وحدة مكررة'));
  assert.ok(warnings5[0]?.includes('كرتونة'));
  assert.ok(warnings5[0]?.includes('24'));
  const prod5 = await db
    .selectFrom('products')
    .select(['id'])
    .where('barcode', '=', '622400400')
    .executeTakeFirstOrThrow();
  const units5 = await db
    .selectFrom('product_units')
    .selectAll()
    .where('product_id', '=', Number(prod5.id))
    .orderBy('multiplier', 'asc')
    .execute();
  assert.deepEqual(
    units5.map((u) => ({ name: u.name, multiplier: Number(u.multiplier) })),
    [
      { name: 'قطعة', multiplier: 1 },
      { name: 'كرتونة', multiplier: 6 },
    ],
  );

  await pg.close();
  console.log('settings-import-3-units.spec: ok');
}

void run();
