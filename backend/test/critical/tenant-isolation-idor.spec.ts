/*
 * Axis 5 — tenant isolation / IDOR behaviour locks (real PGlite).
 *
 * 1. assertTenantOwnsIds: same-tenant ids pass, foreign/missing ids
 *    throw the same 404 (no existence oracle), optional refs skip.
 * 2. Service-level IDOR: CRM createDeal with another tenant's customer
 *    and product-serials addSerials with another tenant's branch are
 *    refused before any row is written; same-tenant refs succeed.
 * 3. Biometric ADMS lock: handshake/push require the tenant-paired
 *    path tenant + the per-device push secret. Wrong tenant, wrong
 *    secret, legacy secret-less device, and >64KB bodies are refused;
 *    the correctly paired device handshakes. Same serial may exist in
 *    two tenants (tenant-scoped uniqueness).
 * 4. TenantGuardKyselyPlugin: warn mode records, assert mode throws
 *    on an unscoped tenant-table query inside a tenant scope, and
 *    runWithoutTenantScope(reason, fn) is the explicit escape hatch.
 * 5. tenant-scope.storage AsyncLocalStorage round-trip.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { assertTenantOwnsIds } from '../../src/core/tenant/assert-tenant-owns-ids';
import {
  getTenantScope,
  isTenantScopeBypassed,
  runWithTenantScope,
  runWithoutTenantScope,
} from '../../src/core/tenant/tenant-scope.storage';
import { TenantGuardKyselyPlugin } from '../../src/database/tenant-guard-kysely.plugin';
import { CrmService } from '../../src/modules/crm/crm.service';
import { ProductSerialsService } from '../../src/modules/catalog/services/product-serials.service';
import { BiometricAttendanceService } from '../../src/modules/hr/services/biometric-attendance.service';
import { BiometricStagingService } from '../../src/modules/hr/services/biometric-staging.service';
import { migration as migration0365 } from '../../src/database/migrations/2040000000365_biometric_device_push_secret_tenant_serial';
import { migration as migration0366 } from '../../src/database/migrations/2040000000366_manufacturing_child_tenant_id_not_null';
import { migration as migration0367 } from '../../src/database/migrations/2040000000367_fiscal_year_archive_status';

function auth(tenantId: string): AuthContext {
  return {
    userId: 1,
    sessionId: 's',
    username: 'admin',
    role: 'admin',
    permissions: [],
    tenantId,
    accountId: tenantId,
  } as AuthContext;
}

async function main(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;

  await pg.exec(`
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, account_id text, username text);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, account_id text, name text);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, branch_id bigint);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, qty numeric);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text);
    CREATE TABLE purchase_items (id bigint PRIMARY KEY, tenant_id text, account_id text);
    CREATE TABLE crm_deals (
      id bigserial PRIMARY KEY, tenant_id text, title text, expected_amount numeric,
      currency text, probability numeric, stage text, expected_close_date date,
      contact_name text, contact_phone text, contact_email text, company_name text,
      source text, priority text, assigned_user_id bigint, customer_id bigint,
      lost_reason text, notes text, created_by bigint
    );
    CREATE TABLE crm_activities (
      id bigserial PRIMARY KEY, tenant_id text, deal_id bigint, activity_type text,
      summary text, created_by bigint
    );
    CREATE TABLE product_serials (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      serial_number text, imei_2 text, status text, branch_id bigint, location_id bigint,
      cost_price numeric, purchase_id bigint, purchase_item_id bigint,
      warranty_end_date date, notes text
    );
    CREATE TABLE audit_logs (
      id bigserial PRIMARY KEY, action text, details text, event_code text,
      target_tenant_id text, created_by bigint, impersonated_by bigint,
      tenant_id text, account_id text, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE hr_employees (id bigint PRIMARY KEY, tenant_id text);
    INSERT INTO users VALUES (1,'t-a','t-a','a'),(2,'t-b','t-b','b');
    INSERT INTO customers VALUES (10,'t-a','t-a','A cust'),(20,'t-b','t-b','B cust');
    INSERT INTO branches VALUES (100,'t-a','t-a','A branch'),(200,'t-b','t-b','B branch');
    INSERT INTO stock_locations VALUES (500,'t-a','t-a','A location',100);
    INSERT INTO products VALUES (1000,'t-a','t-a','A product',5,10),(2000,'t-b','t-b','B product',0,0);
    INSERT INTO stock_movements (tenant_id, product_id, qty) VALUES ('t-a',1000,5);
  `);

  // 1) assertTenantOwnsIds
  await assertTenantOwnsIds(anyDb, 't-a', [
    { table: 'customers', ids: [10, null, undefined, '', 0] },
    { table: 'branches', ids: [] },
  ]);
  await assert.rejects(
    () => assertTenantOwnsIds(anyDb, 't-a', [{ table: 'customers', ids: [20] }]),
    (err: any) => err?.code === 'TENANT_REF_NOT_FOUND' && err?.statusCode === 404,
    'foreign customer id must throw TENANT_REF_NOT_FOUND 404',
  );
  await assert.rejects(
    () => assertTenantOwnsIds(anyDb, 't-a', [{ table: 'customers', ids: [999999] }]),
    (err: any) => err?.code === 'TENANT_REF_NOT_FOUND',
    'missing id must be indistinguishable from foreign id',
  );
  await assert.rejects(
    () => assertTenantOwnsIds(anyDb, '', [{ table: 'customers', ids: [10] }]),
    (err: any) => err?.statusCode === 403,
    'empty tenant scope must be refused',
  );
  console.log('  1) assertTenantOwnsIds: OK');

  // 2) service-level IDOR
  const crm = new CrmService(db);
  await assert.rejects(
    () => crm.createDeal({ title: 'x', expectedCloseDate: '2027-01-01', customerId: 20 } as any, auth('t-a')),
    (err: any) => err?.code === 'TENANT_REF_NOT_FOUND',
    'createDeal with foreign customer must be refused',
  );
  const deal = await crm.createDeal(
    { title: 'ok', expectedCloseDate: '2027-01-01', customerId: 10, assignedUserId: 1 } as any,
    auth('t-a'),
  );
  assert.equal(deal.ok, true);
  assert.equal((await anyDb.selectFrom('crm_deals').select('id').execute()).length, 1, 'only the valid deal written');

  const auditStub = { log: async () => undefined } as any;
  const serials = new ProductSerialsService(db, auditStub);
  await assert.rejects(
    () => serials.addSerials(1000, [{ serialNumber: 'SN-1', branchId: 200 } as any], auth('t-a')),
    (err: any) => err?.code === 'TENANT_REF_NOT_FOUND',
    'addSerials with foreign branch must be refused',
  );
  await assert.rejects(
    () => serials.addSerials(2000, [{ serialNumber: 'SN-2' } as any], auth('t-a')),
    (err: any) => err?.code === 'TENANT_REF_NOT_FOUND',
    'addSerials on foreign product must be refused',
  );
  const added = await serials.addSerials(1000, [{ serialNumber: 'SN-3', branchId: 100 } as any], auth('t-a'));
  assert.equal(added.count, 1);
  console.log('  2) service-level IDOR (crm, product-serials): OK');

  // 3) biometric ADMS lock
  const staging = new BiometricStagingService(db, {} as any, auditStub);
  const biometric = new BiometricAttendanceService(db, {} as any, auditStub, staging);
  await staging.ensureBiometricDevicesSchema();
  await pg.exec(`
    INSERT INTO hr_biometric_devices (tenant_id, account_id, device_name, serial_number, status, device_push_secret)
    VALUES ('t-a','t-a','Door A','SN100','active','secret-a'),
           ('t-b','t-b','Door B','sn100','active','secret-b'),
           ('t-a','t-a','Legacy','SN200','active',NULL);
  `);
  assert.match(await biometric.handleAdmsHandshake('t-a', 'sn100', 'secret-a'), /GET OPTION FROM/);
  assert.equal(
    await biometric.handleAdmsHandshake('t-b', 'SN100', 'secret-a'),
    'UNKNOWN DEVICE',
    'wrong tenant pairing refused',
  );
  assert.equal(await biometric.handleAdmsHandshake('t-a', 'SN100', 'wrong'), 'UNKNOWN DEVICE', 'wrong secret refused');
  assert.equal(await biometric.handleAdmsHandshake('t-a', 'SN100', ''), 'UNKNOWN DEVICE', 'missing secret refused');
  assert.equal(
    await biometric.handleAdmsHandshake('t-a', 'SN200', 'anything'),
    'UNKNOWN DEVICE',
    'legacy secret-less device refused',
  );
  assert.equal(
    await biometric.handleAdmsPush('t-a', 'SN100', 'ATTLOG', 'x'.repeat(64 * 1024 + 1), 'secret-a'),
    'ERROR: PAYLOAD TOO LARGE',
  );
  assert.equal(
    await biometric.handleAdmsPush('t-a', 'SN100', 'ATTLOG', '1\t2026-12-19 08:00:00', 'wrong'),
    'ERROR: UNREGISTERED DEVICE',
  );
  assert.equal(await biometric.handleAdmsPush('t-a', 'SN100', 'OPERLOG', '', 'secret-a'), 'OK');
  console.log('  3) biometric ADMS tenant-pairing + secret + 64KB cap: OK');

  // 4) TenantGuard plugin modes
  const warnPlugin = new TenantGuardKyselyPlugin('warn');
  const assertPlugin = new TenantGuardKyselyPlugin('assert');
  const mkDb = (plugin: TenantGuardKyselyPlugin) =>
    new Kysely<Database>({ dialect: new PGliteDialect(pg), plugins: [plugin] }) as any;

  await runWithTenantScope({ tenantId: 't-a', accountId: 't-a' }, async () => {
    assert.equal(getTenantScope()?.tenantId, 't-a');
    // warn: unscoped query executes (violation logged once, not thrown)
    const warnRows = await mkDb(warnPlugin).selectFrom('customers').select('id').execute();
    assert.equal(warnRows.length, 2, 'warn mode must not block the query');
    // assert: unscoped query throws before reaching the database
    await assert.rejects(
      () => mkDb(assertPlugin).selectFrom('customers').select('id').execute(),
      /TenantGuard|tenant_id/,
      'assert mode must throw on unscoped tenant-table query',
    );
    // scoped query passes assert mode
    const rows = await mkDb(assertPlugin).selectFrom('customers').select('id').where('tenant_id', '=', 't-a').execute();
    assert.equal(rows.length, 1);
    // explicit bypass is the documented escape hatch
    await runWithoutTenantScope('test:platform-scan', async () => {
      assert.equal(isTenantScopeBypassed(), true);
      await mkDb(assertPlugin).selectFrom('customers').select('id').execute();
    });
  });
  assert.throws(() => runWithoutTenantScope('', () => undefined), /reason/);
  console.log('  4) TenantGuardKyselyPlugin warn/assert/bypass: OK');

  // 5) ALS isolation between concurrent scopes
  const seen = await Promise.all([
    runWithTenantScope({ tenantId: 't-a' }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return getTenantScope()?.tenantId;
    }),
    runWithTenantScope({ tenantId: 't-b' }, async () => getTenantScope()?.tenantId),
  ]);
  assert.deepEqual(seen, ['t-a', 't-b']);
  console.log('  5) tenant-scope AsyncLocalStorage: OK');

  await db.destroy();

  // 6) migrations 0365/0366/0367 on legacy-shaped data
  const pg2: PGlite = await freshPGlite();
  const db2 = new Kysely<Database>({ dialect: new PGliteDialect(pg2) });
  await pg2.exec(`
    CREATE TABLE hr_biometric_devices (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, serial_number text NOT NULL
    );
    CREATE UNIQUE INDEX idx_hr_biometric_devices_serial_unique ON hr_biometric_devices (serial_number);
    INSERT INTO hr_biometric_devices (tenant_id, serial_number) VALUES ('t-a','abc'),('t-a','ABC');
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text NOT NULL DEFAULT '');
    CREATE TABLE manufacturing_bom_lines (tenant_id text, id bigint PRIMARY KEY, bom_id bigint);
    CREATE TABLE manufacturing_work_orders (id bigint PRIMARY KEY, tenant_id text NOT NULL DEFAULT '', account_id text);
    CREATE TABLE manufacturing_wo_consumptions (tenant_id text, id bigint PRIMARY KEY, work_order_id bigint);
    INSERT INTO manufacturing_boms VALUES (1,'t-a'),(2,'');
    INSERT INTO manufacturing_bom_lines (tenant_id, id, bom_id) VALUES (NULL,1,1),(NULL,2,2),(NULL,3,999);
    INSERT INTO manufacturing_work_orders VALUES (1,'t-a','t-a');
    INSERT INTO manufacturing_wo_consumptions (tenant_id, id, work_order_id) VALUES (NULL,1,1);
    CREATE TABLE accounting_fiscal_years (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, name text,
      start_date date NOT NULL, end_date date NOT NULL, status varchar NOT NULL DEFAULT 'open'
    );
    INSERT INTO accounting_fiscal_years (tenant_id, name, start_date, end_date)
    VALUES ('t-a','2026','2026-01-01','2026-12-31');
  `);
  // 0365 must fail loudly on case-variant dupes inside one tenant
  await assert.rejects(
    () => migration0365.up(db2 as any),
    /duplicate|UPPER/i,
    '0365 must fail loudly on legacy case-variant serial dupes',
  );
  await pg2.exec(`DELETE FROM hr_biometric_devices WHERE serial_number = 'ABC'`);
  await migration0365.up(db2 as any);
  await pg2.exec(`INSERT INTO hr_biometric_devices (tenant_id, serial_number) VALUES ('t-b','ABC')`);
  await assert.rejects(
    () => pg2.exec(`INSERT INTO hr_biometric_devices (tenant_id, serial_number) VALUES ('t-a','ABC')`),
    /unique|duplicate/i,
    'same-tenant UPPER(serial) dupe must violate the new unique index',
  );
  // 0366 backfill: orphan lines (parent BOM missing) fail loudly;
  // after resolving them the re-run backfills from the parent (''
  // parent rows stay '' — documented risk) and NOT NULL holds.
  await assert.rejects(
    () => migration0366.up(db2 as any),
    /orphan|NULL tenant_id/i,
    '0366 must fail loudly on orphan bom lines',
  );
  await pg2.exec('DELETE FROM manufacturing_bom_lines WHERE id = 3');
  await migration0366.up(db2 as any);
  const lines = await pg2.query<{ id: number; tenant_id: string }>(
    'SELECT id, tenant_id FROM manufacturing_bom_lines ORDER BY id',
  );
  assert.deepEqual(
    lines.rows.map((r) => r.tenant_id),
    ['t-a', ''],
  );
  await assert.rejects(
    () => pg2.exec(`INSERT INTO manufacturing_bom_lines (id, bom_id, tenant_id) VALUES (9,1,NULL)`),
    /not-null|null/i,
  );
  // 0367: status CHECK (open|closed|archived). PGlite has no
  // btree_gist/exclusion support, so the migration's exclusion rebuild
  // cannot run here — it must fail at that step (never silently skip),
  // after the CHECK is in place. Exclusion behaviour is verified on
  // real Postgres by the migration chain in CI.
  await assert.rejects(
    () => migration0367.up(db2 as any),
    /btree_gist|exclusion|gist|not supported|0A000/i,
    '0367 exclusion rebuild is unsupported on PGlite and must fail loudly there',
  );
  await pg2.exec(`UPDATE accounting_fiscal_years SET status='archived' WHERE tenant_id='t-a'`);
  await pg2.exec(
    `INSERT INTO accounting_fiscal_years (tenant_id, name, start_date, end_date) VALUES ('t-a','2026b','2026-01-01','2026-12-31')`,
  );
  await assert.rejects(
    () =>
      pg2.exec(
        `INSERT INTO accounting_fiscal_years (tenant_id, name, start_date, end_date, status) VALUES ('t-a','x','2027-01-01','2027-12-31','bogus')`,
      ),
    /check/i,
  );
  await db2.destroy();
  console.log('  6) migrations 0365/0366/0367 legacy-data sanity: OK');

  console.log('tenant-isolation-idor: OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
