import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Logger } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { orderTablesForTenantDelete } from '../../src/modules/saas-admin/saas-admin/tenant-delete-order.helper';
import { SaasAdminLifecycle } from '../../src/modules/saas-admin/saas-admin/saas-admin-lifecycle';
import { up as up348, down as down348 } from '../../src/database/migrations/2040000000348_tenant_purge_fk_indexes';

/*
 * INV-TENANT-DELETE-FK-INDEXES-AND-TOPOLOGICAL-ORDER
 *
 * Proves:
 * 1. orderTablesForTenantDelete orders children strictly before parents, keeps
 *    settlement_allocations first among leaves, and handles mutual cycles without
 *    dropping tables.
 * 2. Migration 2040000000348_tenant_purge_fk_indexes is idempotent (up -> up -> down -> up)
 *    and creates all 10 FK indexes, enabling index scans on journal_entries self-FKs.
 * 3. Real SaasAdminLifecycle.deleteTenant deletes a tenant with linked multi-table FKs
 *    AND self-referencing journal_entries reversal cycles cleanly in one transaction,
 *    leaving another tenant's rows 100% intact.
 */

const PLATFORM_AUTH: AuthContext = {
  userId: 1,
  sessionId: 'sess-platform',
  username: 'superadmin',
  role: 'super_admin',
  permissions: ['*'],
  tenantId: 'zs',
  accountId: 'zs',
};

function testTopologicalOrder(): void {
  const tables = [
    'branches',
    'journal_entries',
    'journal_entry_lines',
    'products',
    'sale_line_stock_allocations',
    'sales',
    'settlement_allocations',
    'cycle_a',
    'cycle_b',
  ];
  const edges = [
    { child: 'journal_entry_lines', parent: 'journal_entries' },
    { child: 'journal_entries', parent: 'branches' },
    { child: 'sale_line_stock_allocations', parent: 'products' },
    { child: 'sale_line_stock_allocations', parent: 'sales' },
    { child: 'sales', parent: 'branches' },
    { child: 'journal_entries', parent: 'journal_entries' }, // self-ref ignored
    { child: 'cycle_a', parent: 'cycle_b' },
    { child: 'cycle_b', parent: 'cycle_a' },
  ];

  const ordered = orderTablesForTenantDelete(tables, edges);
  assert.equal(ordered.length, tables.length, 'must preserve every table');
  assert.equal(ordered[0], 'settlement_allocations', 'settlement_allocations must remain first leaf');
  assert.ok(
    ordered.indexOf('journal_entry_lines') < ordered.indexOf('journal_entries'),
    'journal_entry_lines must precede journal_entries',
  );
  assert.ok(ordered.indexOf('journal_entries') < ordered.indexOf('branches'), 'journal_entries must precede branches');
  assert.ok(
    ordered.indexOf('sale_line_stock_allocations') < ordered.indexOf('products'),
    'sale_line_stock_allocations must precede products',
  );
  assert.ok(
    ordered.indexOf('sale_line_stock_allocations') < ordered.indexOf('sales'),
    'sale_line_stock_allocations must precede sales',
  );
  assert.ok(ordered.indexOf('sales') < ordered.indexOf('branches'), 'sales must precede branches');
  assert.ok(ordered.includes('cycle_a') && ordered.includes('cycle_b'), 'mutual cycle tables must stay included');
  console.log('  PASS §1: orderTablesForTenantDelete topological sort + cycle preservation');
}

async function testMigrationAndLiveDeleteTenant(): Promise<void> {
  const pg = new PGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE branches (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        UNIQUE (tenant_id, id)
      );
      CREATE TABLE product_categories (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        parent_id BIGINT REFERENCES product_categories(id)
      );
      CREATE TABLE suppliers (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id)
      );
      CREATE TABLE products (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
        category_id BIGINT REFERENCES product_categories(id) ON DELETE SET NULL
      );
      CREATE TABLE sales (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id BIGINT REFERENCES branches(id)
      );
      CREATE TABLE purchases (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        exchange_sale_id BIGINT REFERENCES sales(id) ON DELETE SET NULL
      );
      CREATE TABLE return_documents (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        exchange_sale_id BIGINT REFERENCES sales(id) ON DELETE SET NULL
      );
      CREATE TABLE treasury_transactions (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        return_document_id BIGINT REFERENCES return_documents(id) ON DELETE SET NULL
      );
      CREATE TABLE sale_line_stock_allocations (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        sale_id BIGINT REFERENCES sales(id) ON DELETE CASCADE
      );
      CREATE TABLE stock_transfer_items (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        product_id BIGINT NOT NULL REFERENCES products(id)
      );
      CREATE TABLE stock_count_items (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        product_id BIGINT NOT NULL REFERENCES products(id)
      );
      CREATE TABLE journal_entries (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id BIGINT,
        reversal_of_entry_id BIGINT,
        reversed_by_entry_id BIGINT,
        UNIQUE (tenant_id, id),
        CONSTRAINT fk_core253_journal_entries_branch_id FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id),
        CONSTRAINT fk_core253_journal_entries_reversal_of_entry_id FOREIGN KEY (tenant_id, reversal_of_entry_id) REFERENCES journal_entries(tenant_id, id),
        CONSTRAINT fk_core253_journal_entries_reversed_by_entry_id FOREIGN KEY (tenant_id, reversed_by_entry_id) REFERENCES journal_entries(tenant_id, id)
      );
      CREATE TABLE journal_entry_lines (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        journal_entry_id BIGINT NOT NULL,
        CONSTRAINT fk_core253_journal_entry_lines_journal_entry_id FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES journal_entries(tenant_id, id)
      );
    `);

    // §2: Migration 0348 idempotency: up -> up -> down -> up
    await up348(db as unknown as Kysely<unknown>);
    await up348(db as unknown as Kysely<unknown>);

    const afterUp = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes
      WHERE indexname IN (
        'idx_journal_entries_tenant_reversal_of',
        'idx_journal_entries_tenant_reversed_by',
        'idx_sale_line_stock_allocations_product_id',
        'idx_stock_transfer_items_product_id',
        'idx_stock_count_items_product_id',
        'idx_treasury_transactions_return_doc_id',
        'idx_products_supplier_id',
        'idx_products_category_id',
        'idx_purchases_exchange_sale_id',
        'idx_return_documents_exchange_sale_id'
      )
    `.execute(db);
    assert.equal(afterUp.rows.length, 10, 'all 10 FK indexes must exist after up()');

    await down348(db as unknown as Kysely<unknown>);
    const afterDown = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes
      WHERE indexname IN (
        'idx_journal_entries_tenant_reversal_of',
        'idx_journal_entries_tenant_reversed_by',
        'idx_sale_line_stock_allocations_product_id'
      )
    `.execute(db);
    assert.equal(afterDown.rows.length, 0, 'down() must drop all created indexes');

    await up348(db as unknown as Kysely<unknown>);
    console.log('  PASS §2: migration 0348 up -> up -> down -> up verified');

    // §3: Seed two tenants, including mutual self-referencing reversal cycle in journal_entries
    await pg.exec(`
      INSERT INTO tenants (id, slug, status) VALUES
        ('target-tenant', 'target', 'suspended'),
        ('keep-tenant', 'keep', 'active');

      INSERT INTO branches (id, tenant_id) VALUES (1, 'target-tenant'), (2, 'keep-tenant');
      INSERT INTO suppliers (id, tenant_id) VALUES (1, 'target-tenant'), (2, 'keep-tenant');
      INSERT INTO product_categories (id, tenant_id, parent_id) VALUES (1, 'target-tenant', NULL), (2, 'target-tenant', 1), (3, 'keep-tenant', NULL);
      INSERT INTO products (id, tenant_id, supplier_id, category_id) VALUES (10, 'target-tenant', 1, 2), (20, 'keep-tenant', 2, 3);
      INSERT INTO sales (id, tenant_id, branch_id) VALUES (100, 'target-tenant', 1), (200, 'keep-tenant', 2);
      INSERT INTO purchases (id, tenant_id, exchange_sale_id) VALUES (1, 'target-tenant', 100), (2, 'keep-tenant', 200);
      INSERT INTO return_documents (id, tenant_id, exchange_sale_id) VALUES (1, 'target-tenant', 100), (2, 'keep-tenant', 200);
      INSERT INTO treasury_transactions (id, tenant_id, return_document_id) VALUES (1, 'target-tenant', 1), (2, 'keep-tenant', 2);
      INSERT INTO sale_line_stock_allocations (id, tenant_id, product_id, sale_id) VALUES (1, 'target-tenant', 10, 100), (2, 'keep-tenant', 20, 200);
      INSERT INTO stock_transfer_items (id, tenant_id, product_id) VALUES (1, 'target-tenant', 10), (2, 'keep-tenant', 20);
      INSERT INTO stock_count_items (id, tenant_id, product_id) VALUES (1, 'target-tenant', 10), (2, 'keep-tenant', 20);

      -- Mutual self-referencing cycle: entry 1 <-> entry 2 in target-tenant
      INSERT INTO journal_entries (id, tenant_id, branch_id, reversal_of_entry_id, reversed_by_entry_id) VALUES
        (1, 'target-tenant', 1, NULL, NULL),
        (2, 'target-tenant', 1, 1, NULL),
        (3, 'keep-tenant', 2, NULL, NULL);
      UPDATE journal_entries SET reversed_by_entry_id = 2 WHERE id = 1;

      INSERT INTO journal_entry_lines (id, tenant_id, journal_entry_id) VALUES
        (1, 'target-tenant', 1),
        (2, 'target-tenant', 2),
        (3, 'keep-tenant', 3);
    `);

    const auditCalls: string[] = [];
    const invalidated: string[] = [];
    const lifecycle = new SaasAdminLifecycle(
      db,
      { log: async (action: string) => auditCalls.push(action) } as never,
      { invalidateTenant: (tid: string) => invalidated.push(tid) } as never,
      new Logger('TenantDeleteSpec'),
      {
        assertPlatformAccess: () => undefined,
        getTenantForMutation: async (tid: string) => ({ id: tid, slug: 'target', status: 'suspended' }) as never,
        assertNotPlatformTenantTarget: () => undefined,
        normalizeOptional: (v: unknown) => (v == null ? null : String(v)),
        addDays: (d: Date, days: number) => new Date(d.getTime() + days * 86400000),
        getOwnerUserForTenant: async () => ({ id: 1 }) as never,
        generateStrongTemporaryPassword: () => 'TempPass123!',
        assertSuperAdminPassword: async () => undefined,
      },
    );

    const res = await lifecycle.deleteTenant('target-tenant', 'SuperPass123!', PLATFORM_AUTH);
    assert.equal(res.ok, true, 'deleteTenant must report ok=true');
    assert.deepEqual(invalidated, ['target-tenant'], 'must invalidate deleted tenant auth cache');
    assert.equal(auditCalls.length, 1, 'must log tenant deletion audit event');

    // Verify target-tenant is 100% purged across every table and keep-tenant is 100% preserved
    for (const tbl of [
      'tenants',
      'branches',
      'product_categories',
      'suppliers',
      'products',
      'sales',
      'purchases',
      'return_documents',
      'treasury_transactions',
      'sale_line_stock_allocations',
      'stock_transfer_items',
      'stock_count_items',
      'journal_entries',
      'journal_entry_lines',
    ]) {
      const col = tbl === 'tenants' ? 'id' : 'tenant_id';
      const targetRows = await sql<{
        n: string;
      }>`SELECT COUNT(*) AS n FROM ${sql.table(tbl)} WHERE ${sql.ref(col)} = 'target-tenant'`.execute(db);
      const keepRows = await sql<{
        n: string;
      }>`SELECT COUNT(*) AS n FROM ${sql.table(tbl)} WHERE ${sql.ref(col)} = 'keep-tenant'`.execute(db);
      assert.equal(Number(targetRows.rows[0]?.n ?? 0), 0, `${tbl} must have 0 rows left for target-tenant`);
      assert.equal(Number(keepRows.rows[0]?.n ?? 0), 1, `${tbl} must preserve keep-tenant untouched`);
    }
    console.log('  PASS §3: real SaasAdminLifecycle.deleteTenant purged linked & self-referencing tenant cleanly');
  } finally {
    await pg.close();
  }
}

async function main(): Promise<void> {
  testTopologicalOrder();
  await testMigrationAndLiveDeleteTenant();
  console.log('tenant-delete-fk-order-and-indexes.spec: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
