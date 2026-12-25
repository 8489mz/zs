/*
Import/visits/map defect package (2026-12-25 device + census):
- INV-IMPORT-CUSTOMER-MATCHING / INV-IMPORT-SHARED-SHOP-MERGE /
  INV-IMPORT-OPENING-BALANCE-NEVER-SILENT / INV-IMPORT-NUMBER-PARSER
  driven on the REAL SettingsImportCustomers/Suppliers on PGlite.
- INV-VAN-BREADCRUMB-SALE-VISIT merge driven on the REAL
  breadcrumbs slice with sale+visit rows and no trail points.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { SettingsImportCustomers } from '../../src/modules/settings/services/settings-import/settings-import-customers';
import { SettingsImportSuppliersStock } from '../../src/modules/settings/services/settings-import/settings-import-suppliers-stock';
import {
  normalizeNumberText,
  normalizePhoneText,
  parseImportNumber,
} from '../../src/modules/settings/services/settings-import/settings-import-shared';
import { VanFieldExecutionBreadcrumbsSlice } from '../../src/modules/delivery-reps/services/van-field-execution/van-field-execution-breadcrumbs.slice';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const AUTH = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 7,
  username: 'admin',
  permissions: ['settings'],
} as unknown as AuthContext;

async function main(): Promise<void> {
  // Number/phone parser: thousands are not decimals.
  assert.equal(parseImportNumber('63,833'), 63833);
  assert.equal(parseImportNumber('1,250.50'), 1250.5);
  assert.equal(parseImportNumber('12,5'), 12.5);
  assert.equal(parseImportNumber('٥٠٠٠'), 5000);
  assert.equal(normalizeNumberText('63,833'), '63833');
  assert.equal(normalizePhoneText('+20 101-234-5678'), '01012345678');
  assert.equal(normalizePhoneText('00201012345678'), '01012345678');

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const opening: Array<{ id: number; amount: number }> = [];
  try {
    await pg.exec(`
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text,
        address text, customer_type text, credit_limit numeric DEFAULT 0, company_name text, tax_number text,
        balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, metadata text,
        is_active boolean DEFAULT true, updated_at timestamptz);
      CREATE TABLE suppliers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text,
        address text, notes text, balance numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
      CREATE TABLE delivery_representatives (id bigserial PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
      INSERT INTO delivery_representatives (id, tenant_id, name) VALUES (11,'t1','محمود'),(12,'t1','بيتر مجدي');
      CREATE TABLE van_rep_live_breadcrumbs (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint,
        rep_id bigint, latitude numeric, longitude numeric, speed_kmh numeric, battery_level numeric,
        recorded_at timestamptz, created_at timestamptz);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, van_trip_id bigint, customer_id bigint,
        customer_name text, customer_phone text, doc_no text, total numeric, payment_type text, note text,
        delivery_gps_lat numeric, delivery_gps_lng numeric, created_at timestamptz);
      CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, customer_id bigint,
        customer_name text, check_in_at timestamptz, check_in_lat numeric, check_in_lng numeric);
    `);
    const customers = new SettingsImportCustomers(db as never, { log: async () => {} } as never, {
      scope: () => ({ tenantId: 't1', accountId: 'a1' }) as never,
      tenantFields: () => ({ tenant_id: 't1', account_id: 'a1' }),
      addCustomerOpeningBalance: async (_t, id, amount) => {
        opening.push({ id, amount });
      },
      addCustomerOpeningStoreCredit: async () => {},
    });

    // Shared shop, first rep sheet: debt once, credit below debt warns.
    const first = await customers.importCustomers(
      [
        {
          'اسم العميل / المحل (إجباري)': 'أبو ياسين',
          'المندوبون المسؤولون': 'محمود',
          'أيام الزيارة': 'السبت',
          'نوع العميل (نقدي / آجل)': 'آجل',
          'الحد الائتماني': '20,000',
          'رصيد افتتاحي': '63,833',
          'العنوان التفصيلي': 'شارع الجمهورية',
          'خط السير / مسار التوزيع': 'عربية 1961 و 9471',
        },
      ],
      AUTH,
    );
    assert.equal(first.inserted, 1);
    assert.equal(opening[0].amount, 63833, 'thousands separator parsed as thousands');
    assert.ok(
      (first.warnings as string[]).some((w) => w.includes('أقل من الدين الافتتاحي')),
      'credit<debt warns',
    );

    // Second rep sheet, different spelling, same shop: merge reps,
    // opening balance ignored WITH warning, address/credit preserved.
    const second = await customers.importCustomers(
      [
        {
          'اسم العميل / المحل (إجباري)': 'ابو ياسين',
          'المندوبون المسؤولون': 'بيتر مجدي',
          'أيام الزيارة': 'الأحد',
          'رصيد افتتاحي': 63833,
        },
      ],
      AUTH,
    );
    assert.equal(second.inserted, 0, 'Arabic spelling variant does not duplicate');
    assert.equal(second.updated, 1);
    assert.equal(opening.length, 1, 'opening debt posted once only');
    assert.ok(
      (second.warnings as string[]).some((w) => w.includes('تجاهل الرصيد الافتتاحي')),
      'ignored balance warned',
    );
    const rows = (
      await sql<{ name: string; address: string; credit_limit: string; metadata: string }>`
        SELECT name, address, credit_limit, metadata FROM customers WHERE tenant_id='t1'
      `.execute(db)
    ).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].address, 'شارع الجمهورية', 'empty address cell does not wipe');
    assert.equal(Number(rows[0].credit_limit), 20000, 'absent credit cell does not wipe to 0');
    const meta = JSON.parse(rows[0].metadata);
    assert.deepEqual(meta.assigned_rep_ids, [11, 12], 'both reps linked after second sheet');
    assert.deepEqual(meta.visit_days, ['السبت', 'الأحد'], 'visit days union');
    assert.deepEqual(meta.routes, ['عربية 1961', 'عربية 9471'], 'shared route split into both vans');

    // Same phone, different shop: separate customer + warning.
    await customers.importCustomers(
      [{ 'اسم العميل / المحل (إجباري)': 'محل الهاتف', 'رقم الموبايل': '+201012345678' }],
      AUTH,
    );
    const phoneTwin = await customers.importCustomers(
      [{ 'اسم العميل / المحل (إجباري)': 'محل تاني بنفس الرقم', 'رقم الموبايل': '01012345678' }],
      AUTH,
    );
    assert.equal(phoneTwin.inserted, 1, 'same owner phone, two shops, no merge');
    assert.ok((phoneTwin.warnings as string[]).some((w) => w.includes('عميل آخر')));

    // Suppliers: Arabic digits, re-import balance warned, notes kept.
    const supplierOpening: number[] = [];
    const suppliers = new SettingsImportSuppliersStock(db as never, { log: async () => {} } as never, {
      scope: () => ({ tenantId: 't1', accountId: 'a1' }) as never,
      tenantFields: () => ({ tenant_id: 't1', account_id: 'a1' }),
      addSupplierOpeningBalance: async (_t, _id, amount) => {
        supplierOpening.push(amount);
      },
      ensureLocation: async () => null,
      postImportedOpeningStock: async () => {},
    });
    const sup1 = await suppliers.importSuppliers(
      [{ name: 'حسام حمايه', openingBalance: '١١٬٥٨٦', notes: 'كود المورد: 10002' }],
      AUTH,
    );
    assert.equal(sup1.inserted, 1);
    assert.deepEqual(supplierOpening, [11586]);
    const sup2 = await suppliers.importSuppliers([{ name: 'حسام حماية', openingBalance: 11586 }], AUTH);
    assert.equal(sup2.updated, 1, 'ة/ه variant matches same supplier');
    assert.equal(supplierOpening.length, 1, 'supplier opening posted once');
    assert.ok(((sup2.warnings as string[]) || []).some((w) => w.includes('تجاهل الرصيد الافتتاحي')));
    const supRows = (await sql<{ notes: string }>`SELECT notes FROM suppliers WHERE tenant_id='t1'`.execute(db)).rows;
    assert.equal(supRows.length, 1);
    assert.equal(supRows[0].notes, 'كود المورد: 10002', 'supplier code in notes survives re-import');

    // Breadcrumbs: no trail rows, sale + visit instants still map.
    await pg.exec(`
      INSERT INTO van_store_visits (tenant_id, trip_id, customer_id, customer_name, check_in_at, check_in_lat, check_in_lng)
      VALUES ('t1', 20, 1, 'أبو ياسين', '2026-12-25T08:00:00Z', 31.26, 32.30);
      INSERT INTO sales (tenant_id, van_trip_id, customer_id, customer_name, doc_no, total, payment_type, delivery_gps_lat, delivery_gps_lng, created_at)
      VALUES ('t1', 20, 1, 'أبو ياسين', 'VAN-1', 500, 'cash', 31.2601, 32.3001, '2026-12-25T08:10:00Z');
    `);
    const crumbs = new VanFieldExecutionBreadcrumbsSlice(db as never, {
      assertTripOwnedByRep: async () => {},
    });
    const trail = await crumbs.getLiveTripBreadcrumbs('t1', 20);
    assert.equal(trail.pointsCount, 2, 'visit + sale points without any breadcrumb row');
    assert.equal(trail.breadcrumbs[0].eventType, 'visit');
    assert.equal(trail.breadcrumbs[1].eventType, 'sale');
    assert.equal(trail.breadcrumbs[1].saleAmount, 500);

    console.log('van-import-visits-map-defects.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
