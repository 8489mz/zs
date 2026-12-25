import * as path from 'node:path';
import { Kysely, Migrator, sql, type LogEvent } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import type { Database } from '../../src/database/database.types';
import { AuditService } from '../../src/core/audit/audit.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { freshPGlite } from './pglite-clone';

/*
 * Van field-sale harness on the REAL migrated schema.
 *
 * The other van specs hand-write their tables with `account_id text`
 * everywhere, so a write that Postgres refuses in production (the van
 * visit/trail tables carry an INTEGER account_id, migration 0222)
 * passes there. This fixture applies every migration and seeds a
 * tenant the way trial provisioning does: account id
 * `<tenantId>:main`, never a number.
 */

export interface VanTenant {
  tenantId: string;
  accountId: string;
  branchId: number;
  warehouseId: number;
  repId: number;
  tripId: number;
  productIds: [number, number];
  customerId: number;
}

export async function bootMigratedDb(log?: (event: LogEvent) => void): Promise<Kysely<Database>> {
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
  // Multi-statement raw SQL migrations need exec() (same shim as
  // migrations-from-scratch.spec.ts).
  const origQuery = pg.query.bind(pg);
  (pg as any).query = async (query: string, params?: any[], options?: any) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg), log });
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider(path.resolve(__dirname, '../../src/database/migrations')),
  });
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
  return db;
}

async function insertId(db: Kysely<Database>, table: string, values: Record<string, unknown>): Promise<number> {
  const row = await (db as any).insertInto(table).values(values).returning(['id']).executeTakeFirstOrThrow();
  return Number(row.id);
}

export async function seedVanTenant(
  db: Kysely<Database>,
  tenantId: string,
  accountId = `${tenantId}:main`,
): Promise<VanTenant> {
  const scope = { tenant_id: tenantId, account_id: accountId };
  const branchId = await insertId(db, 'branches', { ...scope, name: `${tenantId} branch`, is_active: true });
  const vanId = await insertId(db, 'stock_locations', {
    ...scope,
    branch_id: branchId,
    name: `${tenantId} van`,
    location_type: 'van_stock',
    is_active: true,
  });
  const warehouseId = await insertId(db, 'stock_locations', {
    ...scope,
    branch_id: branchId,
    name: `${tenantId} warehouse`,
    location_type: 'branch_stock',
    is_active: true,
  });
  const repId = await insertId(db, 'delivery_representatives', {
    ...scope,
    name: `${tenantId} rep`,
    phone: '01122334455',
    van_location_id: vanId,
    is_van_rep: true,
    is_active: true,
  });
  const tripId = await insertId(db, 'van_sales_trips', {
    ...scope,
    rep_id: repId,
    van_location_id: vanId,
    source_warehouse_id: warehouseId,
    status: 'open',
  });
  const productIds: number[] = [];
  for (const [index, price] of [100, 50].entries()) {
    const productId = await insertId(db, 'products', {
      ...scope,
      name: `${tenantId} product ${index}`,
      retail_price: price,
      wholesale_price: 0,
      cost_price: 10,
      stock_qty: 2000,
      is_active: true,
    });
    productIds.push(productId);
    for (const locationId of [vanId, warehouseId])
      await insertId(db, 'product_location_stock', {
        ...scope,
        product_id: productId,
        location_id: locationId,
        branch_id: branchId,
        qty: 1000,
      });
  }
  const customerId = await insertId(db, 'customers', {
    ...scope,
    name: `${tenantId} shop`,
    phone: '01000000001',
    customer_type: 'cash',
    credit_limit: 100000,
    is_active: true,
    metadata: JSON.stringify({ assigned_rep_id: repId, assigned_rep_ids: [repId] }),
  });
  for (const [key, value] of [
    ['currency', 'EGP'],
    ['timezone', 'Africa/Cairo'],
  ]) {
    await sql`
      INSERT INTO settings (tenant_id, account_id, key, value)
      VALUES (${tenantId}, ${accountId}, ${key}, ${JSON.stringify(value)})
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value
    `.execute(db);
  }
  await new AccountingTenantFoundationService().ensureForScope(db, { tenantId, accountId });
  return {
    tenantId,
    accountId,
    branchId,
    warehouseId,
    repId,
    tripId,
    productIds: [productIds[0], productIds[1]],
    customerId,
  };
}

export function buildRealVanSales(db: Kysely<Database>): VanSalesService {
  return new VanSalesService(
    db,
    new AuditService(db),
    {} as never,
    new AccountingPostingService(new AccountingTenantFoundationService()),
  );
}
