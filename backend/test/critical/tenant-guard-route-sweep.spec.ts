/*
 * TenantGuard assert route sweep (2026-12-22 production hotfix).
 *
 * Boots the REAL AppModule on a fully migrated PGlite database with
 * TenantGuardKyselyPlugin('assert') recording every violation, seeds
 * a platform tenant (zs, super_admin) and a normal tenant with core
 * rows (branch/location/customer/supplier/rep/vehicle/accounts/
 * journal entry+line) so list joins actually execute, then:
 *  1. enumerates every GET route from the live Express router
 *     (legacy spelling; the api/v1 twins share handlers) and calls
 *     each one — saas-admin/developer as Platform Super Admin, the
 *     rest as the normal tenant admin;
 *  2. asserts the three production 500s are 200 (saas-admin tenants,
 *     delivery-reps, journal-entries);
 *  3. asserts ZERO TenantGuard violations across the whole sweep;
 *  4. asserts no 500 outside the exact allowlist below (each entry
 *     is a sweep artifact or missing external config, never a tenant
 *     scope failure — shrinking the list is welcome, growing it is a
 *     reviewed edit);
 *  5. drives critical writes over HTTP (customer, supplier, product,
 *     delivery rep, journal entry) under assert.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as path from 'node:path';

process.env.APP_MODE = 'CLOUD_SAAS';
process.env.TENANT_GUARD_MODE = 'assert';
process.env.NODE_ENV = 'test';
process.env.GLOBAL_RATE_LIMIT_MAX = '100000';
process.env.ENABLE_BOOTSTRAP_ADMIN = 'false';
process.env.SESSION_CSRF_SECRET = 'sweep-secret-0123456789';
process.env.SMTP_HOST = '';
process.env.DATABASE_HOST = '127.0.0.1';
process.env.DATABASE_NAME = 'sweep';
process.env.DATABASE_USER = 'sweep';
process.env.DATABASE_PASSWORD = 'sweep';

const BE = path.resolve(__dirname, '../..');

// Exact 500 allowlist: uuid-typed :id params fed the sweep's numeric
// placeholder, and tax-integration endpoints needing ETA/ZATCA
// credentials that a seeded tenant does not have.
const ALLOWED_500 = new Set([
  '/api/import-sales/aci-compliance/:id',
  '/api/import-sales/customs-brokers/:id/statement',
  '/api/import-sales/partners/:id/ledger',
  '/api/import-sales/proforma-invoices/:id',
  '/api/import-sales/projects/:id',
  '/api/import-sales/projects/:id/partners',
  '/api/import-sales/shipments/:id',
  '/api/import-sales/shipments/:id/autopsy',
  '/api/tax-integration/eta/invoices/:id/canonical',
  '/api/tax-integration/zatca/invoice/:id',
  '/api/tax-integration/zatca/invoice/:id/qr',
  '/api/tax-integration/zatca/invoice/:id/xml',
]);

async function main(): Promise<void> {
  const { freshPGlite } = await import('../helpers/pglite-clone');
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
  const origQuery = pg.query.bind(pg);
  (pg as any).query = async (query: string, params?: any[], options?: any) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };

  const { Kysely, Migrator } = await import('kysely');
  const { PGliteDialect } = await import('kysely-pglite-dialect');
  const { FileMigrationProvider } = await import('../../src/database/migration-provider');
  const { TenantGuardKyselyPlugin } = await import('../../src/database/tenant-guard-kysely.plugin');

  const violations: string[] = [];
  class RecordingPlugin extends TenantGuardKyselyPlugin {
    transformQuery(args: any): any {
      try {
        return super.transformQuery(args);
      } catch (error) {
        violations.push(String((error as Error).message));
        throw error;
      }
    }
  }

  const migDb = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const db = new Kysely<any>({
    dialect: new PGliteDialect(pg),
    plugins: [new RecordingPlugin('assert')],
  });
  const migrator = new Migrator({
    db: migDb,
    provider: new FileMigrationProvider(path.join(BE, 'src/database/migrations')),
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) throw error;
  assert.ok((results?.length ?? 0) > 400, 'migrations applied');

  const { runWithoutTenantScope } = await import('../../src/core/tenant/tenant-scope.storage');
  const { createPasswordRecord } = await import('../../src/core/auth/utils/password-hasher');
  const { SUPER_ADMIN_PERMISSIONS } = await import('../../src/core/auth/constants/super-admin-permissions');
  const secret = await createPasswordRecord('SweepPass!2026#x');
  const accountIds: number[] = [];

  await runWithoutTenantScope('sweep:seed', async () => {
    for (const id of ['zs', 'tenant-a']) {
      await db
        .insertInto('tenants')
        .values({
          id,
          slug: id,
          business_name: id,
          owner_name: 'Sweep',
          owner_phone: '01000000000',
          owner_email: `${id}@example.invalid`,
          activity_type: 'retail_general',
          status: 'active',
          plan_id: 'plan_omnichannel',
          country_code: 'EG',
          trial_starts_at: new Date(),
          trial_ends_at: new Date('2100-01-01'),
          activated_at: new Date(),
          extra_features: '[]',
        })
        .onConflict((oc: any) => oc.column('id').doNothing())
        .execute();
    }
    await db
      .insertInto('tenant_subscriptions')
      .values({
        tenant_id: 'tenant-a',
        plan_id: 1,
        status: 'active',
        starts_at: new Date(),
        ends_at: new Date('2100-01-01'),
        grace_ends_at: null,
        auto_renew: true,
      })
      .execute();
    const mkUser = async (tenant: string, username: string, role: string) => {
      const user = await db
        .insertInto('users')
        .values({
          tenant_id: tenant,
          account_id: tenant,
          username,
          phone: '01111111111',
          password_hash: secret.hash,
          password_salt: secret.salt,
          role,
          is_active: true,
          must_change_password: false,
          permissions_json: JSON.stringify(SUPER_ADMIN_PERMISSIONS),
          display_name: username,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('sessions')
        .values({
          id: `sess-${tenant}`,
          user_id: Number(user.id),
          tenant_id: tenant,
          account_id: tenant,
          expires_at: new Date('2100-01-01'),
          ip_address: '127.0.0.1',
          user_agent: 'sweep',
        })
        .execute();
      return Number(user.id);
    };
    await mkUser('zs', 'platform', 'super_admin');
    const tenantUser = await mkUser('tenant-a', 'admin-a', 'admin');
    const branch = await db
      .insertInto('branches')
      .values({ tenant_id: 'tenant-a', account_id: 'tenant-a', name: 'Main', code: 'MAIN' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const location = await db
      .insertInto('stock_locations')
      .values({
        tenant_id: 'tenant-a',
        account_id: 'tenant-a',
        branch_id: Number(branch.id),
        name: 'Main WH',
        code: 'WH1',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('customers')
      .values({ tenant_id: 'tenant-a', account_id: 'tenant-a', name: 'Cust A', phone: '01222222222' })
      .execute();
    await db
      .insertInto('suppliers')
      .values({ tenant_id: 'tenant-a', account_id: 'tenant-a', name: 'Sup A' })
      .execute();
    const rep = await db
      .insertInto('delivery_representatives')
      .values({
        tenant_id: 'tenant-a',
        account_id: 'tenant-a',
        name: 'Rep A',
        phone: '01333333333',
        is_active: true,
        van_location_id: Number(location.id),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('fleet_vehicles')
      .values({
        tenant_id: 'tenant-a',
        account_id: 'tenant-a',
        plate_number: 'ABC-123',
        assigned_rep_id: Number(rep.id),
        van_location_id: Number(location.id),
        status: 'assigned',
      })
      .execute();
    for (const [code, name] of [
      ['1010', 'Cash'],
      ['4010', 'Sales'],
    ] as const) {
      const account = await db
        .insertInto('accounting_accounts')
        .values({
          tenant_id: 'tenant-a',
          account_id: 'tenant-a',
          code,
          name_ar: name,
          name_en: name,
          account_type: code === '1010' ? 'asset' : 'revenue',
          account_group: 'sweep',
          normal_balance: code === '1010' ? 'debit' : 'credit',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      accountIds.push(Number(account.id));
    }
    const journal = await db
      .insertInto('journal_entries')
      .values({
        tenant_id: 'tenant-a',
        account_id: 'tenant-a',
        entry_no: 'JE-00000001',
        entry_date: new Date(),
        description: 'sweep',
        source_type: 'manual',
        status: 'posted',
        created_by: tenantUser,
        posted_by: tenantUser,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('journal_entry_lines')
      .values({
        tenant_id: 'tenant-a',
        journal_entry_id: Number(journal.id),
        account_id: accountIds[0],
        debit: 100,
        credit: 0,
        partner_type: 'none',
      })
      .execute();
  });

  const { Test } = await import('@nestjs/testing');
  const { AppModule } = await import('../../src/app.module');
  const { KYSELY_DB } = await import('../../src/database/database.constants');
  const { createCsrfToken } = await import('../../src/core/auth/utils/csrf-token');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(KYSELY_DB)
    .useValue(db)
    .compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  const server = app.getHttpServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const expressApp = app.getHttpAdapter().getInstance();
    const routes = new Set<string>();
    const walk = (stack: any[]): void => {
      for (const layer of stack || []) {
        if (layer.route) {
          for (const method of Object.keys(layer.route.methods).filter((m) => layer.route.methods[m])) {
            routes.add(`${method.toUpperCase()} ${layer.route.path}`);
          }
        } else if (layer.name === 'router' && layer.handle?.stack) {
          walk(layer.handle.stack);
        }
      }
    };
    walk(expressApp._router?.stack || expressApp.router?.stack || []);
    const getRoutes = [...routes]
      .filter((route) => route.startsWith('GET ') && !route.includes('/api/v1/'))
      .map((route) => route.slice(4))
      .sort();
    assert.ok(getRoutes.length >= 700, `GET route census too small: ${getRoutes.length}`);

    const statuses = new Map<string, number>();
    const unexpected500: string[] = [];
    for (const route of getRoutes) {
      const urlPath = route.replace(/:[A-Za-z0-9_]+/g, '1').replace(/\*/g, 'x');
      const cookie = `session_id=${/saas-admin|developer/.test(urlPath) ? 'sess-zs' : 'sess-tenant-a'}`;
      const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        headers: { cookie },
        signal: AbortSignal.timeout(20_000),
      });
      await response.text();
      statuses.set(route, response.status);
      if (response.status >= 500 && !ALLOWED_500.has(route)) unexpected500.push(`${route} -> ${response.status}`);
    }

    for (const route of ['/api/saas-admin/tenants', '/api/delivery-reps', '/api/accounting/journal-entries']) {
      assert.equal(statuses.get(route), 200, `production 500 route must be 200 under assert: ${route}`);
    }
    assert.deepEqual(unexpected500, [], 'no 500 outside the exact allowlist');

    const csrf = createCsrfToken('sess-tenant-a', process.env.SESSION_CSRF_SECRET as string);
    const writeHeaders = {
      cookie: `session_id=sess-tenant-a; csrf_token=${csrf}`,
      'x-csrf-token': csrf,
      'content-type': 'application/json',
    };
    const writes: Array<[string, unknown]> = [
      ['/api/customers', { name: 'Sweep Customer', phone: '01444444444' }],
      ['/api/suppliers', { name: 'Sweep Supplier', phone: '01555555555' }],
      ['/api/products', { name: 'Sweep Product', retailPrice: 25, costPrice: 10 }],
      ['/api/delivery-reps', { name: 'Sweep Rep', phone: '01666666666' }],
      [
        '/api/accounting/journal-entries',
        {
          entryDate: new Date().toISOString(),
          description: 'sweep journal',
          lines: [
            { accountId: accountIds[0], debit: 50, credit: 0 },
            { accountId: accountIds[1], debit: 0, credit: 50 },
          ],
        },
      ],
    ];
    for (const [route, body] of writes) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers: writeHeaders,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await response.text();
      assert.ok(
        response.status < 500,
        `critical write ${route} must not 500 under assert (got ${response.status}: ${text.slice(0, 200)})`,
      );
    }

    assert.deepEqual(violations, [], 'zero TenantGuard violations across the route sweep');
    const byStatus: Record<string, number> = {};
    for (const status of statuses.values()) byStatus[status] = (byStatus[status] || 0) + 1;
    console.log(
      `tenant-guard route sweep OK: ${getRoutes.length} GET routes ${JSON.stringify(byStatus)}, ` +
        `${writes.length} critical writes, zero TenantGuard violations`,
    );
  } finally {
    await app.close().catch(() => undefined);
    await db.destroy().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
