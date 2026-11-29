import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000348: missing FK indexes that caused super-admin
 * tenant deletion (`POST /api/saas-admin/tenants/:id/delete`) to hit
 * PostgreSQL statement_timeout (code 57014) on large tenants
 * (INV-TENANT-DELETE-FK-INDEXES-AND-TOPOLOGICAL-ORDER).
 *
 * Proven live on production Oracle Cloud VPS (2026-11-29, tenant
 * b69c6ff3-dfa6-4fb6-b543-280533e7e37e with 14,870 journal_entries,
 * 57,978 journal_entry_lines, 12,140 products, 26,116
 * sale_line_stock_allocations):
 * - EXPLAIN of PostgreSQL's RI FK trigger check on
 *   fk_core253_journal_entries_reversed_by_entry_id showed a full
 *   Seq Scan on journal_entries per deleted row (14,870 x 15,447 =
 *   229M row scans per self-FK = 459M total), aborting at the 15s
 *   statement_timeout.
 * - pg_constraint + pg_index audit also exposed unindexed FKs on
 *   sale_line_stock_allocations(product_id), stock_transfer_items(product_id),
 *   stock_count_items(product_id), and sparse nullable FKs on
 *   treasury_transactions(return_document_id), products(supplier_id,
 *   category_id), purchases(exchange_sale_id), and
 *   return_documents(exchange_sale_id) that cause O(N*M) scans during
 *   tenant purge when other tenants hold tens of thousands of rows.
 *
 * Performance (PERF-9 / P9 / P10):
 * - Every sparse/nullable FK uses a partial index (`WHERE col IS NOT NULL`)
 *   so hot-path writes pay near-zero overhead (e.g. only 4 reversed
 *   journal_entries exist across all production tenants).
 * - All statements are strictly additive and idempotent
 *   (`CREATE INDEX IF NOT EXISTS` / `DROP INDEX IF EXISTS`).
 * - Post-check asserts every index exists after creation.
 */

const INDEX_SPECS: ReadonlyArray<{ name: string; ddl: string }> = [
  {
    name: 'idx_journal_entries_tenant_reversal_of',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_journal_entries_tenant_reversal_of ON journal_entries (tenant_id, reversal_of_entry_id) WHERE reversal_of_entry_id IS NOT NULL',
  },
  {
    name: 'idx_journal_entries_tenant_reversed_by',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_journal_entries_tenant_reversed_by ON journal_entries (tenant_id, reversed_by_entry_id) WHERE reversed_by_entry_id IS NOT NULL',
  },
  {
    name: 'idx_sale_line_stock_allocations_product_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_sale_line_stock_allocations_product_id ON sale_line_stock_allocations (product_id)',
  },
  {
    name: 'idx_stock_transfer_items_product_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_stock_transfer_items_product_id ON stock_transfer_items (product_id)',
  },
  {
    name: 'idx_stock_count_items_product_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_stock_count_items_product_id ON stock_count_items (product_id)',
  },
  {
    name: 'idx_treasury_transactions_return_doc_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_treasury_transactions_return_doc_id ON treasury_transactions (return_document_id) WHERE return_document_id IS NOT NULL',
  },
  {
    name: 'idx_products_supplier_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_products_supplier_id ON products (supplier_id) WHERE supplier_id IS NOT NULL',
  },
  {
    name: 'idx_products_category_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_products_category_id ON products (category_id) WHERE category_id IS NOT NULL',
  },
  {
    name: 'idx_purchases_exchange_sale_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_purchases_exchange_sale_id ON purchases (exchange_sale_id) WHERE exchange_sale_id IS NOT NULL',
  },
  {
    name: 'idx_return_documents_exchange_sale_id',
    ddl: 'CREATE INDEX IF NOT EXISTS idx_return_documents_exchange_sale_id ON return_documents (exchange_sale_id) WHERE exchange_sale_id IS NOT NULL',
  },
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const spec of INDEX_SPECS) {
    await sql.raw(spec.ddl).execute(db);
  }

  const names = INDEX_SPECS.map((s) => s.name);
  const found = await sql<{ n: string }>`
    SELECT COUNT(*) AS n FROM pg_indexes
    WHERE indexname = ANY(${names}::text[])
  `.execute(db);
  if (Number(found.rows[0]?.n ?? 0) !== INDEX_SPECS.length) {
    throw new Error(
      `tenant purge FK index migration incomplete: expected ${INDEX_SPECS.length} indexes, found ${found.rows[0]?.n ?? 0}`,
    );
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const spec of [...INDEX_SPECS].reverse()) {
    await sql`DROP INDEX IF EXISTS ${sql.ref(spec.name)}`.execute(db);
  }
}

export const migration = { up, down };
