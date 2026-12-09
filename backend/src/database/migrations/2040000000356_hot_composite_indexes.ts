import { sql, type Kysely } from 'kysely';

/**
 * PERF-3 (PERFORMANCE_CONSTITUTION.md / ARCHITECTURE_INVARIANTS.md §2.6):
 * Hot-path tenant-leading composite indexes from the Priority 2 maintenance audit.
 *
 * Note on non-duplication (PERF-3):
 *   `treasury_transactions (tenant_id, created_at DESC)` is already covered by
 *   `idx_treasury_tenant_created` in migration `2040000000136_performance_hot_path_indexes.ts`
 *   and is deliberately NOT duplicated here.
 *
 * Covered hot tenant-scoped query patterns:
 * - treasury_transactions (tenant_id, reference_type, reference_id): reverse lookups by source doc
 * - sales (tenant_id, van_trip_id) WHERE van_trip_id IS NOT NULL: van trip sales & settlement audits
 * - journal_entry_lines (tenant_id, partner_type, partner_id): partner sub-ledger & reconciliation
 * - cashier_shifts (tenant_id, created_at DESC): shift history pagination per tenant
 * - cashier_shifts (tenant_id, branch_id, status, created_at DESC): open/branch shift lookups
 * - customer_ledger (tenant_id, reference_type, reference_id): sale/return/payment linkage lookups
 * - customer_ledger (tenant_id, created_at DESC): tenant-wide customer ledger feeds & reconciliation
 * - supplier_ledger (tenant_id, reference_type, reference_id): purchase/return/payment linkage lookups
 * - supplier_ledger (tenant_id, created_at DESC): tenant-wide supplier ledger feeds & reconciliation
 *
 * Plain CREATE INDEX IF NOT EXISTS (not CONCURRENTLY): Kysely runs migrations
 * inside a transaction and desktop builds execute the exact same migration.
 */
export const HOT_COMPOSITE_INDEXES: ReadonlyArray<{ name: string; table: string; ddl: string }> = [
  {
    name: 'idx_treasury_tenant_ref',
    table: 'treasury_transactions',
    ddl: 'treasury_transactions (tenant_id, reference_type, reference_id)',
  },
  {
    name: 'idx_sales_tenant_van_trip',
    table: 'sales',
    ddl: 'sales (tenant_id, van_trip_id) WHERE van_trip_id IS NOT NULL',
  },
  {
    name: 'idx_je_lines_tenant_partner',
    table: 'journal_entry_lines',
    ddl: 'journal_entry_lines (tenant_id, partner_type, partner_id)',
  },
  {
    name: 'idx_cashier_shifts_tenant_created_desc',
    table: 'cashier_shifts',
    ddl: 'cashier_shifts (tenant_id, created_at DESC)',
  },
  {
    name: 'idx_cashier_shifts_tenant_branch_status_created',
    table: 'cashier_shifts',
    ddl: 'cashier_shifts (tenant_id, branch_id, status, created_at DESC)',
  },
  {
    name: 'idx_customer_ledger_tenant_ref',
    table: 'customer_ledger',
    ddl: 'customer_ledger (tenant_id, reference_type, reference_id)',
  },
  {
    name: 'idx_customer_ledger_tenant_created_desc',
    table: 'customer_ledger',
    ddl: 'customer_ledger (tenant_id, created_at DESC)',
  },
  {
    name: 'idx_supplier_ledger_tenant_ref',
    table: 'supplier_ledger',
    ddl: 'supplier_ledger (tenant_id, reference_type, reference_id)',
  },
  {
    name: 'idx_supplier_ledger_tenant_created_desc',
    table: 'supplier_ledger',
    ddl: 'supplier_ledger (tenant_id, created_at DESC)',
  },
];

async function tableExists(db: Kysely<unknown>, table: string): Promise<boolean> {
  const result = await sql<{ reg: string | null }>`SELECT to_regclass(${table})::text AS reg`.execute(db);
  return Boolean(result.rows[0]?.reg);
}

export const migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    for (const index of HOT_COMPOSITE_INDEXES) {
      if (!(await tableExists(db, index.table))) continue;
      await sql.raw(`CREATE INDEX IF NOT EXISTS ${index.name} ON ${index.ddl}`).execute(db);
    }
  },

  async down(db: Kysely<unknown>): Promise<void> {
    for (const index of HOT_COMPOSITE_INDEXES) {
      await sql.raw(`DROP INDEX IF EXISTS ${index.name}`).execute(db);
    }
  },
};
