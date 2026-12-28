/*
 * بند 4 + provisional + PIN (Claude review 2026-12-28):
 * - INV-DAMAGED-SWAP-CUSTOMER-PRICE: damaged swap prices the damaged
 *   side at what THIS customer actually paid (wholesale 10, not
 *   retail 50); same-product swap difference is zero; a different
 *   replacement prices at the customer's tier.
 * - INV-LINE-DISCOUNT-NOT-ALLOCATED-TWICE: allocated_discount carries
 *   only the invoice-level discount. 400 gross, 20 line discount =>
 *   total 380, net lines sum 380 (was 360). Legacy derivation from
 *   stored rows agrees; old rows are never rewritten.
 * - Monthly rep figures exclude reversed collections.
 * - INV-EMPLOYEE-PIN-SESSION-INVALIDATION: setEmployeePin writes an
 *   audit row naming actor + employee (never the PIN) and kills
 *   tokens issued under the old PIN on BOTH employee surfaces
 *   (mobile punch + employee portal share the PIN).
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  fetchLateDiscountTotals,
  resolveDamagedSwapPrices,
} from '../../src/modules/delivery-reps/services/van-returns/refund-legs-cluster.slice';
import { getRepMonthlyFigures } from '../../src/modules/delivery-reps/services/rep-month-figures.helper';
import {
  allocateInvoiceDiscount,
  allocateLegacySaleLines,
  deriveInvoiceLevelDiscount,
} from '../../src/modules/sales/engines/invoice-discount.engine';
import { MobileAttendanceService } from '../../src/modules/hr/mobile-attendance.service';
import { EmployeePortalService } from '../../src/modules/hr/employee-portal.service';
import { AuditService } from '../../src/core/audit/audit.service';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

async function main(): Promise<void> {
  const savedSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'spec-secret-item4';
  const pg: InstanceType<typeof PGlite> = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, slug text, custom_domain text, business_name text, status text, trial_ends_at timestamptz, plan_id text, extra_features jsonb, activity_type text);
      CREATE TABLE tenant_subscriptions (id bigserial PRIMARY KEY, tenant_id text, status text, created_at timestamptz DEFAULT NOW(), ends_at timestamptz, grace_ends_at timestamptz, updated_at timestamptz DEFAULT NOW());
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, latitude numeric, longitude numeric, geofence_radius_meters numeric);
      CREATE TABLE hr_departments (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE hr_positions (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE hr_employees (id bigint PRIMARY KEY, tenant_id text, account_id text, employee_no text, display_name text, first_name text, last_name text, pin_hash text, pin_salt text, pin_version integer NOT NULL DEFAULT 0, mobile_punch_enabled boolean DEFAULT false, hire_date date, status text, branch_id bigint, department_id bigint, position_id bigint, updated_at timestamptz);
      CREATE TABLE hr_employee_contacts (id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, value text, contact_type text);
      CREATE TABLE hr_attendance_records (id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, work_date date, check_in_at timestamptz, check_out_at timestamptz, distance_meters numeric);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, idempotency_key text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, customer_id bigint, payment_type text, total numeric, discount numeric, tax_amount numeric, delivery_fee numeric, service_charge numeric, tip_amount numeric, status text, delivery_rep_id bigint, created_at timestamptz);
      CREATE TABLE sale_items (id bigint PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, unit_multiplier numeric DEFAULT 1, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, customer_type text, balance numeric DEFAULT 0);
      CREATE TABLE customer_payments (id bigint PRIMARY KEY, tenant_id text, customer_id bigint, amount numeric, van_trip_id bigint, rep_id bigint, created_at timestamptz);
      CREATE TABLE journal_entries (id bigint PRIMARY KEY, tenant_id text, source_type text, source_id bigint);
    `);

    // ---- Damaged swap: wholesale customer paid 10, retail is 50 ----
    await anyDb
      .insertInto('customers')
      .values({ id: 5, tenant_id: 't1', name: 'Shop', customer_type: 'wholesale' })
      .execute();
    await anyDb
      .insertInto('sales')
      .values({
        id: 1,
        tenant_id: 't1',
        customer_id: 5,
        payment_type: 'credit',
        total: 100,
        discount: 0,
        tax_amount: 0,
        status: 'posted',
        delivery_rep_id: 7,
        created_at: new Date(),
      })
      .execute();
    await anyDb
      .insertInto('sale_items')
      .values({
        id: 10,
        sale_id: 1,
        tenant_id: 't1',
        product_id: 100,
        qty: 10,
        unit_price: 10,
        line_total: 100,
        unit_multiplier: 1,
      })
      .execute();
    const same = await resolveDamagedSwapPrices(anyDb, 't1', {
      saleId: 1,
      customerId: 5,
      damagedProductId: 100,
      replacementProductId: 100,
      replacementProd: { retail_price: 50, wholesale_price: 10 },
      moneyDigits: 2,
    });
    assert.equal(same.damagedUnitPrice, 10, 'damaged side is the customer price 10, not retail 50');
    assert.equal(same.replacementUnitPrice, 10, 'same-product replacement matches: difference zero');
    const diff = await resolveDamagedSwapPrices(anyDb, 't1', {
      saleId: 1,
      customerId: 5,
      damagedProductId: 100,
      replacementProductId: 101,
      replacementProd: { retail_price: 60, wholesale_price: 12, credit_price: 15 },
      moneyDigits: 2,
    });
    assert.equal(diff.damagedUnitPrice, 10);
    assert.equal(diff.replacementUnitPrice, 12, 'different replacement at wholesale tier, not retail 60');

    // ---- Line discount allocated once ----
    // 400 gross, 20 line discount, no invoice discount: total 380.
    const derivedNone = deriveInvoiceLevelDiscount({
      sale: { total: 380, tax_amount: 0, delivery_fee: 0, service_charge: 0, tip_amount: 0 },
      lines: [{ line_total: 380 }],
      digits: 2,
    });
    assert.equal(derivedNone, 0, 'line discount is not invoice-level');
    const allocNone = allocateInvoiceDiscount({
      lines: [{ lineTotal: 380, qty: 1 }],
      invoiceDiscount: derivedNone,
      invoiceTax: 0,
      pricesIncludeTax: false,
      digits: 2,
    });
    assert.equal(allocNone[0].netLineTotal, 380, 'net lines sum to the invoice total');
    assert.equal(allocNone[0].allocatedDiscount, 0);
    // Same + 10 invoice discount: total 370, allocated exactly 10.
    const derivedTen = deriveInvoiceLevelDiscount({
      sale: { total: 370, tax_amount: 0, delivery_fee: 0, service_charge: 0, tip_amount: 0 },
      lines: [{ line_total: 380 }],
      digits: 2,
    });
    assert.equal(derivedTen, 10, 'only the invoice-level 10 derives');
    const allocTen = allocateInvoiceDiscount({
      lines: [{ lineTotal: 380, qty: 1 }],
      invoiceDiscount: derivedTen,
      invoiceTax: 0,
      pricesIncludeTax: false,
      digits: 2,
    });
    assert.equal(allocTen[0].netLineTotal, 370);
    assert.equal(allocTen[0].allocatedDiscount, 10);

    // ---- Tax-inclusive derivation (Claude PR94): tax is not a discount ----
    const inclNone = {
      total: 114,
      tax_amount: 14,
      delivery_fee: 0,
      service_charge: 0,
      tip_amount: 0,
      prices_include_tax: true,
    };
    assert.equal(deriveInvoiceLevelDiscount({ sale: inclNone, lines: [{ line_total: 114 }], digits: 2 }), 0);
    const inclAlloc = allocateLegacySaleLines(inclNone, [{ line_total: 114, qty: 1 }], 2);
    assert.equal(inclAlloc[0].allocatedDiscount, 0);
    assert.equal(inclAlloc[0].allocatedTax, 14);
    assert.equal(inclAlloc[0].netLineTotal, 100);
    const inclDisc = {
      total: 102.6,
      tax_amount: 12.6,
      delivery_fee: 0,
      service_charge: 0,
      tip_amount: 0,
      prices_include_tax: true,
    };
    assert.equal(deriveInvoiceLevelDiscount({ sale: inclDisc, lines: [{ line_total: 114 }], digits: 2 }), 11.4);
    assert.equal(allocateLegacySaleLines(inclDisc, [{ line_total: 114, qty: 1 }], 2)[0].netLineTotal, 90);
    const inclFees = {
      total: 129,
      tax_amount: 14,
      delivery_fee: 10,
      service_charge: 11.4,
      tip_amount: 5,
      prices_include_tax: true,
    };
    assert.equal(deriveInvoiceLevelDiscount({ sale: inclFees, lines: [{ line_total: 114 }], digits: 2 }), 11.4);
    const exclFees = {
      total: 129,
      tax_amount: 14,
      delivery_fee: 10,
      service_charge: 10,
      tip_amount: 5,
      prices_include_tax: false,
    };
    assert.equal(deriveInvoiceLevelDiscount({ sale: exclFees, lines: [{ line_total: 100 }], digits: 2 }), 10);
    assert.equal(allocateLegacySaleLines(exclFees, [{ line_total: 100, qty: 1 }], 2)[0].netLineTotal, 90);
    const exclNone = {
      total: 114,
      tax_amount: 14,
      delivery_fee: 0,
      service_charge: 0,
      tip_amount: 0,
      prices_include_tax: false,
    };
    assert.equal(deriveInvoiceLevelDiscount({ sale: exclNone, lines: [{ line_total: 100 }], digits: 2 }), 0);

    // ---- Late-discount read fails closed (Claude PR94 item 4) ----
    assert.deepEqual(
      await fetchLateDiscountTotals(anyDb, 't1', 1),
      { amount: 0, cashAmount: 0, creditAmount: 0, electronicAmount: 0 },
      'missing table reads zero',
    );
    await pg.exec(`CREATE TABLE van_late_discounts (tenant_id text, sale_id bigint, amount numeric)`);
    await assert.rejects(() => fetchLateDiscountTotals(anyDb, 't1', 1), 'broken table must throw, not read zero');
    await pg.exec(`DROP TABLE van_late_discounts`);
    await pg.exec(
      `CREATE TABLE van_late_discounts (tenant_id text, sale_id bigint, amount numeric, cash_amount numeric, credit_amount numeric, electronic_amount numeric)`,
    );
    await pg.exec(`INSERT INTO van_late_discounts VALUES ('t1', 1, 40, 10, 10, 10)`);
    await assert.rejects(() => fetchLateDiscountTotals(anyDb, 't1', 1), 'legs not summing to amount must throw');
    await pg.exec(`UPDATE van_late_discounts SET cash_amount = 40, credit_amount = 0, electronic_amount = 0`);
    assert.equal((await fetchLateDiscountTotals(anyDb, 't1', 1)).cashAmount, 40);

    // ---- Monthly figures exclude reversed collections ----
    const now = new Date();
    await anyDb
      .insertInto('customer_payments')
      .values([
        { id: 1, tenant_id: 't1', customer_id: 5, amount: 100, van_trip_id: 1, rep_id: 7, created_at: now },
        { id: 2, tenant_id: 't1', customer_id: 5, amount: 40, van_trip_id: 1, rep_id: 7, created_at: now },
      ])
      .execute();
    await anyDb
      .insertInto('journal_entries')
      .values({ id: 1, tenant_id: 't1', source_type: 'van_field_collection_reversal', source_id: 2 })
      .execute();
    const bounds = { start: new Date(now.getTime() - 86400000), end: new Date(now.getTime() + 86400000) };
    const figures = await getRepMonthlyFigures(db, 't1', bounds, 7);
    assert.equal(figures.get(7)?.collections, 100, 'reversed 40 excluded, real 100 counted');

    // ---- PIN: audit + session invalidation on both surfaces ----
    await anyDb
      .insertInto('tenants')
      .values({ id: 't1', slug: 't1', business_name: 'Co', status: 'active', extra_features: JSON.stringify(['hr']) })
      .execute();
    await anyDb
      .insertInto('tenant_subscriptions')
      .values({ tenant_id: 't1', status: 'active', ends_at: new Date(Date.now() + 30 * 86400000).toISOString() })
      .execute();
    await anyDb.insertInto('branches').values({ id: 1, tenant_id: 't1', name: 'Main' }).execute();
    const pin = await createPasswordRecord('5678');
    await anyDb
      .insertInto('hr_employees')
      .values({
        id: 1,
        tenant_id: 't1',
        account_id: 'a1',
        employee_no: '001',
        display_name: 'Emp One',
        first_name: 'Emp',
        last_name: 'One',
        pin_hash: pin.hash,
        pin_salt: pin.salt,
        mobile_punch_enabled: true,
        hire_date: '2020-01-01',
        status: 'active',
        branch_id: 1,
      })
      .execute();
    await anyDb
      .insertInto('hr_employee_contacts')
      .values({ tenant_id: 't1', employee_id: 1, value: '01000000001', contact_type: 'phone' })
      .execute();

    const portal = new EmployeePortalService(db);
    const mobile = new MobileAttendanceService(db, undefined, new AuditService(db));
    const portalLogin = await portal.login({ identifier: '01000000001', pinCode: '5678' });
    const mobileLogin = await mobile.employeeLogin({ phone: '01000000001', pinCode: '5678', tenantId: 't1' });
    await portal.verifyToken(`Bearer ${portalLogin.token}`);
    await mobile.verifyToken(`Bearer ${mobileLogin.token}`);

    const adminAuth: any = {
      userId: 9,
      username: 'hr-admin',
      role: 'admin',
      permissions: ['hrEmployees'],
      tenantId: 't1',
      accountId: 'a1',
    };
    await mobile.setEmployeePin(1, adminAuth, '4815');

    const auditRows = await anyDb.selectFrom('audit_logs').selectAll().execute();
    assert.equal(auditRows.length, 1, 'setEmployeePin writes exactly one audit row');
    assert.equal(auditRows[0].event_code, 'EMPLOYEE_PIN_SET');
    assert.match(String(auditRows[0].details), /hr-admin/, 'audit names the actor');
    assert.match(String(auditRows[0].details), /Emp One/, 'audit names the employee');
    assert.ok(!String(auditRows[0].details).includes('4815'), 'PIN never in audit');

    await assert.rejects(
      () => portal.verifyToken(`Bearer ${portalLogin.token}`),
      (e: any) => e.code === 'PIN_CHANGED_SESSION_INVALIDATED',
      'old portal token dies at PIN change',
    );
    await assert.rejects(
      () => mobile.verifyToken(`Bearer ${mobileLogin.token}`),
      (e: any) => e.code === 'PIN_CHANGED_SESSION_INVALIDATED',
      'old mobile token dies at PIN change',
    );
    const relogin = await portal.login({ identifier: '01000000001', pinCode: '4815' });
    await portal.verifyToken(`Bearer ${relogin.token}`);
    await assert.rejects(
      () => mobile.setEmployeePin(999, adminAuth, '4815'),
      (e: any) => e.code === 'EMPLOYEE_NOT_FOUND',
      'missing employee is a loud 404, not a silent no-op',
    );

    console.log('van-item4-money-pin: all assertions passed');
  } finally {
    await db.destroy();
    if (savedSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = savedSecret;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
