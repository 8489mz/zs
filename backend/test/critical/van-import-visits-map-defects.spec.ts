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
import { VanFieldExecutionVisitsSlice } from '../../src/modules/delivery-reps/services/van-field-execution/van-field-execution-visits.slice';
import { VanFieldExecutionHistorySlice } from '../../src/modules/delivery-reps/services/van-field-execution/van-field-execution-history.slice';
import { VanRoutesSupervisorSlice } from '../../src/modules/delivery-reps/services/van-routes/van-routes-supervisor.slice';
import {
  linkOpenVisitToSale,
  resolveEffectiveSaleGps,
  resolveOpenVisitForSale,
} from '../../src/modules/delivery-reps/services/van-field-sales/van-visit-sale-link.helper';
import { getCustomerLocationState } from '../../src/modules/delivery-reps/services/van-customer-location.helper';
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

    // Visit-sale root fixes (2026-12-25):
    // (1) Sale with NO prior check-in opens a real van_store_visits row with GPS + dwell.
    // (2) Open visit GPS is inherited when checkout GPS times out (no fake timeout reason).
    // (3) checkOutVisit({}) preserves has_sale=true stamped by linkOpenVisitToSale.
    // (4) getSupervisorCustomerRoutes returns gpsLat/gpsLng/gpsObservationCount.
    // (5) getCustomerLocationState resolves tripId via COALESCE(obs.trip_id, vfv.trip_id).
    const pg2 = await freshPGlite();
    const db2 = new Kysely<Database>({ dialect: new PGliteDialect(pg2) });
    try {
      await pg2.exec(`
        CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
        CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
        INSERT INTO settings (tenant_id, key, value) VALUES ('t2', 'currency', '"EGP"'), ('t2', 'timezone', '"Africa/Cairo"');
        INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('t2', 'EGP', 1, true);
        CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text,
          address text, customer_type text, credit_limit numeric DEFAULT 0, balance numeric DEFAULT 0,
          metadata text, gps_lat numeric, gps_lng numeric, gps_location_source text, gps_location_confirmed_at timestamptz,
          is_active boolean DEFAULT true, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
        CREATE TABLE delivery_representatives (id bigserial PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
        CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, van_trip_id bigint, delivery_rep_id bigint,
          customer_id bigint, customer_name text, doc_no text, total numeric, payment_type text,
          delivery_gps_lat numeric, delivery_gps_lng numeric, gps_missing_reason text, created_at timestamptz DEFAULT NOW());
        CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, van_trip_id bigint, rep_id bigint,
          customer_id bigint, amount numeric, created_at timestamptz DEFAULT NOW());
        CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, rep_id bigint,
          van_trip_id bigint, entry_type text, amount numeric, reference_type text, reference_id bigint, created_at timestamptz DEFAULT NOW());
        CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint);
        CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint);
        CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, invoice_id bigint, return_type text);
        CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, rep_id bigint, customer_id bigint);
        CREATE TABLE van_store_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint,
          rep_id bigint, customer_id bigint, customer_name text, check_in_at timestamptz, check_out_at timestamptz,
          dwell_time_seconds integer DEFAULT 0, check_in_lat numeric, check_in_lng numeric,
          is_geofence_valid boolean DEFAULT false, geofence_distance_meters numeric, is_unmapped_customer boolean DEFAULT false,
          has_sale boolean DEFAULT false, sale_id bigint, sale_amount numeric DEFAULT 0,
          has_collection boolean DEFAULT false, collection_amount numeric DEFAULT 0,
          no_sale_reason text, no_sale_notes text, store_inventory text DEFAULT '[]',
          created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
        CREATE TABLE van_rep_live_breadcrumbs (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint,
          rep_id bigint, latitude numeric, longitude numeric, speed_kmh numeric, battery_level numeric,
          recorded_at timestamptz, created_at timestamptz);
        CREATE TABLE van_customer_location_observations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
          customer_id bigint, rep_id bigint, trip_id bigint, visit_id bigint, sale_id bigint, source text,
          lat numeric, lng numeric, accuracy_meters numeric, observed_at timestamptz DEFAULT NOW());
        INSERT INTO delivery_representatives (id, tenant_id, name) VALUES (5, 't2', 'حسين');
        INSERT INTO customers (id, tenant_id, account_id, name, phone, metadata, gps_lat, gps_lng, gps_location_source)
        VALUES
          (10, 't2', '1', 'ماركت متعلم', '01000000010', '{"route":"حي العرب والمناخ"}', 31.261, 32.301, 'gps_learned'),
          (11, 't2', '1', 'ماركت جديد', '01000000011', '{"route":"حي العرب والمناخ"}', NULL, NULL, NULL);
        INSERT INTO van_customer_location_observations (tenant_id, account_id, customer_id, rep_id, trip_id, sale_id, source, lat, lng)
        VALUES
          ('t2', '1', 11, 5, 18, 900, 'sale', 31.265, 32.305),
          ('t2', '1', 11, 5, 18, 901, 'sale', 31.2651, 32.3051);
      `);

      // (1) Direct sale with NO prior check-in creates a real van_store_visits row with GPS + dwell.
      const saleAt = new Date('2026-12-25T10:10:00Z');
      const arrivedAt = new Date('2026-12-25T10:06:00Z'); // 4 minutes earlier
      await linkOpenVisitToSale(db2 as any, {
        tenantId: 't2',
        accountId: '1',
        tripId: 18,
        repId: 5,
        resolvedCustomerId: 11,
        customerName: 'ماركت جديد',
        createdSaleId: 501,
        totalSale: 750,
        deliveryGpsLat: 31.265,
        deliveryGpsLng: 32.305,
        saleInstant: saleAt,
        visitStartedAt: arrivedAt.toISOString(),
      });
      const autoVisit = await (db2 as any)
        .selectFrom('van_store_visits')
        .selectAll()
        .where('tenant_id', '=', 't2')
        .where('sale_id', '=', 501)
        .executeTakeFirst();
      assert.ok(autoVisit, 'direct sale auto-opens a van_store_visits row');
      assert.equal(autoVisit.has_sale, true);
      assert.equal(Number(autoVisit.dwell_time_seconds), 240, 'real arrival-to-sale dwell (4 min)');
      assert.equal(Number(autoVisit.check_in_lat), 31.265);
      assert.equal(autoVisit.is_unmapped_customer, true);

      // (2) Open visit GPS inheritance when checkout GPS times out + (3) checkOutVisit({}) preserves has_sale=true.
      const openIn = new Date(Date.now() - 180_000);
      const [insertedOpen] = await (db2 as any)
        .insertInto('van_store_visits')
        .values({
          tenant_id: 't2',
          account_id: '1',
          trip_id: null, // opened before trip started
          rep_id: 5,
          customer_id: 10,
          customer_name: 'ماركت متعلم',
          check_in_at: openIn.toISOString(),
          check_in_lat: 31.261,
          check_in_lng: 32.301,
          is_geofence_valid: true,
          geofence_distance_meters: 10,
          is_unmapped_customer: false,
          has_sale: false,
        })
        .returning(['id'])
        .execute();
      const openVisit = await resolveOpenVisitForSale(db2 as any, {
        tenantId: 't2',
        tripId: 18,
        repId: 5,
        resolvedCustomerId: 10,
      });
      assert.ok(openVisit, 'finds open visit even when trip_id was null');
      const effGps = resolveEffectiveSaleGps({
        payloadLat: null,
        payloadLng: null,
        openVisit,
        gpsMissingReason: 'timeout',
      });
      assert.equal(effGps.lat, 31.261, 'inherits open visit latitude');
      assert.equal(effGps.lng, 32.301, 'inherits open visit longitude');
      assert.equal(effGps.gpsMissingReason, null, 'clears false timeout reason when visit GPS exists');

      await linkOpenVisitToSale(db2 as any, {
        tenantId: 't2',
        accountId: '1',
        tripId: 18,
        repId: 5,
        resolvedCustomerId: 10,
        customerName: 'ماركت متعلم',
        createdSaleId: 502,
        totalSale: 1200,
        deliveryGpsLat: effGps.lat,
        deliveryGpsLng: effGps.lng,
        openVisit,
      });
      // Immediately check out with empty `{}` (exactly what mobile useVanSale -> handleEndVisit does).
      const visitsSlice = new VanFieldExecutionVisitsSlice(db2 as any, {} as any);
      const checkedOut = await visitsSlice.checkOutVisit('t2', Number(insertedOpen.id), {}, 5);
      assert.equal(checkedOut.hasSale, true, 'checkOutVisit({}) must preserve has_sale=true');
      assert.ok(checkedOut.dwellTimeSeconds >= 170, 'checkOutVisit computes real dwell >= 170s');

      const historySlice = new VanFieldExecutionHistorySlice(db2 as any);
      const hist = await historySlice.getVisitsHistory('t2', { tripId: 18 });
      assert.equal(hist.visits.length, 2);
      assert.ok(hist.metrics.avgDwellTimeMinutes > 0, 'average dwell is positive, never 0');
      assert.ok(hist.visits.every((v: any) => v.hasSale === true && v.dwellKnown === true));
      assert.ok(hist.visits.every((v: any) => v.gpsMissingReason === null));

      // (4) getSupervisorCustomerRoutes returns confirmed gpsLat/gpsLng and gpsObservationCount.
      const supSlice = new VanRoutesSupervisorSlice(db2 as any, {} as any);
      const routesList = await supSlice.getSupervisorCustomerRoutes('t2');
      const learned = routesList.find((c: any) => c.customerId === 10);
      const pending = routesList.find((c: any) => c.customerId === 11);
      assert.equal(learned?.gpsLat, 31.261, 'confirmed customer exposes gpsLat');
      assert.equal(learned?.gpsLng, 32.301, 'confirmed customer exposes gpsLng');
      assert.equal(learned?.gpsLocationSource, 'gps_learned');
      assert.equal(pending?.gpsLat, null);
      assert.equal(pending?.gpsObservationCount, 2, 'learning customer exposes observation count');

      // (5) getCustomerLocationState resolves tripId for sale observations with visit_id = null.
      const locState = await getCustomerLocationState(db2 as any, 't2', 11);
      assert.equal(locState?.observationCount, 2);
      assert.equal(locState?.observations[0].tripId, 18, 'sale observation keeps its tripId');
    } finally {
      await db2.destroy();
    }

    console.log('van-import-visits-map-defects.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
