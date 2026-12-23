/*
 * Pins INV-WAREHOUSE-VALUE-ONE-SOURCE (2026-12-23): the warehouses
 * list and the warehouse detail read ONE server valuation (the
 * advanced-overview payload), so their totals cannot disagree the
 * way the old server list total (qty > 0 only, strict
 * products.account_id) and the browser-computed detail total
 * (negative rows in, inactive products out, catalog caps) did.
 *
 * Driving the REAL InventoryScopeService.getAdvancedOverview on
 * PGlite, the fixture proves:
 * - positive, negative, inactive-product and zero rows: value sums
 *   every non-zero qty x cost, product count keeps counting only
 *   positive-stock products;
 * - a product whose account_id carries the tenant id (and a stock
 *   row with NULL account_id) is valued, not silently dropped by a
 *   strict account equality;
 * - two locations in one tenant get separate totals that sum to the
 *   global total, and an inactive location holding only negative
 *   stock is still listed with its negative value;
 * - a second tenant's stock never leaks into the first tenant's
 *   totals, and the second tenant sees only its own.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';

function auth(tenantId: string, accountId: string): AuthContext {
  return {
    tenantId,
    accountId,
    role: 'admin',
    userId: 1,
    username: 'admin',
    permissions: ['inventory'],
  } as unknown as AuthContext;
}

interface OverviewLocation {
  id: string;
  name: string;
  totalValue: number;
  categories: Array<{ id: string; name: string; productCount: number; inventoryValue: number }>;
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const service = new InventoryScopeService(db as never);

  try {
    await pg.exec(`
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, category_id bigint, name text, stock_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, is_active boolean DEFAULT true);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0);

      INSERT INTO stock_locations (id, tenant_id, account_id, branch_id, name, is_active) VALUES
        (1, 't1', 'a1', NULL, 'Main', true),
        (2, 't1', 'a1', NULL, 'Second', true),
        (3, 't1', 'a1', NULL, 'Closed', false),
        (4, 't2', 'a2', NULL, 'Other tenant store', true);
      INSERT INTO product_categories (id, tenant_id, account_id, name) VALUES
        (10, 't1', 'a1', 'Cat A'),
        (20, 't1', 'a1', 'Cat B');

      -- p1: plain positive. p2: account_id carries the tenant id (the
      -- strict-equality drop). p3: inactive product, NULL account.
      -- p4: negative qty. p5: zero qty. p6: second location.
      -- p7: second tenant. p8: negative-only inactive location.
      INSERT INTO products (id, tenant_id, account_id, category_id, name, cost_price, is_active) VALUES
        (1, 't1', 'a1', 10, 'P1', 100, true),
        (2, 't1', 't1', 10, 'P2', 50, true),
        (3, 't1', NULL, 10, 'P3', 10, false),
        (4, 't1', 'a1', 10, 'P4', 20, true),
        (5, 't1', 'a1', 10, 'P5', 7, true),
        (6, 't1', 'a1', 20, 'P6', 30, true),
        (7, 't2', 'a2', 10, 'P7', 999, true),
        (8, 't1', 'a1', 10, 'P8', 40, true);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, location_id, qty) VALUES
        ('t1', 'a1', 1, 1, 10),
        ('t1', NULL, 2, 1, 4),
        ('t1', 'a1', 3, 1, 5),
        ('t1', 'a1', 4, 1, -3),
        ('t1', 'a1', 5, 1, 0),
        ('t1', 'a1', 6, 2, 2),
        ('t2', 'a2', 7, 1, 100),
        ('t2', 'a2', 7, 4, 1),
        ('t1', 'a1', 8, 3, -2);
    `);

    const overview = (await service.getAdvancedOverview(auth('t1', 'a1'))) as {
      locations: OverviewLocation[];
      totalGlobalValue: number;
    };
    const byId = new Map(overview.locations.map((loc) => [loc.id, loc]));

    // Location 1: 10x100 + 4x50 + 5x10 - 3x20 = 1190; the zero row
    // and the other tenant's 100x999 contribute nothing.
    assert.equal(byId.get('1')?.totalValue, 1190, 'location 1 values positive+negative+inactive+tenant-account rows');
    const catA = byId.get('1')?.categories.find((c) => c.id === '10');
    assert.equal(catA?.inventoryValue, 1190);
    assert.equal(catA?.productCount, 3, 'product count keeps the positive-stock-only rule (P1, P2, P3)');

    assert.equal(byId.get('2')?.totalValue, 60, 'second location valued separately');
    assert.equal(byId.get('3')?.totalValue, -80, 'inactive location with only negative stock is listed and valued');
    assert.equal(byId.has('4'), false, 'other tenant location never appears');
    assert.equal(overview.totalGlobalValue, 1190 + 60 - 80, 'global total is the sum of the location totals');

    const other = (await service.getAdvancedOverview(auth('t2', 'a2'))) as {
      locations: OverviewLocation[];
      totalGlobalValue: number;
    };
    assert.deepEqual(
      other.locations.map((loc) => [loc.id, loc.totalValue]),
      [['4', 999]],
      'second tenant sees only its own location and value',
    );
    assert.equal(other.totalGlobalValue, 999);

    console.log('warehouse-valuation-one-source: all assertions passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
