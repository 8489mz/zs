import { sql, type Kysely } from 'kysely';

/**
 * 0371 — Core Pack 6: schema immutability, atomic document
 * sequences, money scale, tenant-first scale indexes.
 *
 * INV-CORE6-DOCUMENT-SEQUENCE-ATOMIC: tenant_document_sequences is
 * the single counter behind daily document numbers and the former
 * COUNT(*) + 1 generators; increments are one atomic
 * INSERT .. ON CONFLICT .. RETURNING seeded from issued numbers.
 *
 * INV-CORE6-HISTORY-DELETE-IMMUTABILITY: posted history tables
 * refuse DELETE at the storage layer. The only bypass is an
 * explicit SET LOCAL app.allow_demo_wipe = 'on' inside the demo
 * wipe / tenant purge transaction (or session_replication_role
 * restore paths, which already bypass triggers and run the orphan
 * check). Ordinary code paths never set it, so a stray deleteFrom
 * on journals/ledgers/stock/treasury fails loudly instead of
 * silently rewriting history. Forward-only.
 *
 * INV-CORE6-MONEY-SCALE-3: money columns still at NUMERIC scale 2
 * in the financial tables widen to scale 3 (precision +1 so the
 * integer part never shrinks), matching 3-decimal currencies.
 * Widening scale never changes a stored value. Percentage/rate
 * columns are excluded by name.
 */
const HISTORY_TABLES = [
  'journal_entries',
  'journal_entry_lines',
  'stock_movements',
  'treasury_transactions',
  'customer_ledger',
  'supplier_ledger',
] as const;

const MONEY_TABLES = [
  'sales',
  'sale_items',
  'sale_payments',
  'purchases',
  'purchase_items',
  'returns',
  'return_items',
  'customer_payments',
  'supplier_payments',
  'treasury_transactions',
  'customer_ledger',
  'supplier_ledger',
  'journal_entry_lines',
  'cashier_shifts',
  'goods_receipt_notes',
  'purchase_orders',
  'sales_orders',
  'quotations',
] as const;

const INDEXES: Array<{ name: string; ddl: string }> = [
  { name: 'idx_sales_tenant_created_desc6', ddl: 'sales (tenant_id, created_at DESC)' },
  { name: 'idx_journal_entries_tenant_date6', ddl: 'journal_entries (tenant_id, entry_date DESC)' },
  {
    name: 'idx_stock_movements_tenant_product_created6',
    ddl: 'stock_movements (tenant_id, product_id, created_at DESC)',
  },
  { name: 'idx_sale_items_tenant_sale6', ddl: 'sale_items (tenant_id, sale_id)' },
  {
    name: 'idx_customer_ledger_tenant_customer_created6',
    ddl: 'customer_ledger (tenant_id, customer_id, created_at DESC)',
  },
  {
    name: 'idx_supplier_ledger_tenant_supplier_created6',
    ddl: 'supplier_ledger (tenant_id, supplier_id, created_at DESC)',
  },
];

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const result = await sql<{ reg: string | null }>`SELECT to_regclass(${table})::text AS reg`.execute(db);
  return Boolean(result.rows[0]?.reg);
}

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS tenant_document_sequences (
      tenant_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      last_value BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, scope_key)
    )
  `.execute(db);

  await sql`
    CREATE OR REPLACE FUNCTION zs_block_history_delete() RETURNS trigger AS $$
    BEGIN
      IF current_setting('app.allow_demo_wipe', true) = 'on' OR current_setting('app.allow_tenant_purge', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'history table % is immutable: DELETE refused (INV-CORE6-HISTORY-DELETE-IMMUTABILITY)', TG_TABLE_NAME
        USING ERRCODE = '23001';
    END;
    $$ LANGUAGE plpgsql
  `.execute(db);

  for (const table of HISTORY_TABLES) {
    if (!(await tableExists(db, table))) continue;
    await sql.raw(`DROP TRIGGER IF EXISTS trg_zs_history_immutable ON "${table}"`).execute(db);
    await sql
      .raw(
        `CREATE TRIGGER trg_zs_history_immutable BEFORE DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION zs_block_history_delete()`,
      )
      .execute(db);
  }

  // Money scale widening: only scale-2 numeric money-named columns.
  const cols = await sql<{ table_name: string; column_name: string; numeric_precision: number }>`
    SELECT table_name, column_name, numeric_precision
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type = 'numeric'
      AND numeric_scale = 2
      AND table_name IN (${sql.join(MONEY_TABLES.map((t) => sql`${t}`))})
      AND (column_name LIKE '%amount%' OR column_name LIKE '%total%' OR column_name LIKE '%balance%'
        OR column_name LIKE '%paid%' OR column_name LIKE '%price%' OR column_name LIKE '%cost%'
        OR column_name IN ('debit', 'credit', 'subtotal', 'discount', 'tax', 'change_due', 'tendered'))
      AND column_name NOT LIKE '%rate%' AND column_name NOT LIKE '%percent%' AND column_name NOT LIKE '%pct%'
    ORDER BY table_name, column_name
  `.execute(db);
  for (const col of cols.rows) {
    const precision = Number(col.numeric_precision) + 1;
    await sql
      .raw(`ALTER TABLE "${col.table_name}" ALTER COLUMN "${col.column_name}" TYPE NUMERIC(${precision}, 3)`)
      .execute(db);
  }

  for (const index of INDEXES) {
    const table = index.ddl.split(' ')[0];
    if (!(await tableExists(db, table))) continue;
    await sql.raw(`CREATE INDEX IF NOT EXISTS "${index.name}" ON ${index.ddl}`).execute(db);
  }
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: dropping the counter/immutability would re-open
  // duplicate numbering and silent history deletion.
}
export const migration = { up, down };
