/**
 * Adds, to a spec's hand-rolled PGlite schema, the tables and columns the
 * financial summary reads (the daily rollup is built on it). Schema only:
 * nothing is seeded and no existing table or column is changed.
 */
const SCOPE = { tenant_id: 'text', branch_id: 'bigint', location_id: 'bigint', created_by: 'bigint' };
const TABLES: Record<string, Record<string, string>> = {
  settings: { key: 'text', value: 'text' },
  sales: {
    ...SCOPE,
    status: 'text',
    created_at: 'timestamptz',
    total: 'numeric',
    tax_amount: 'numeric',
    discount: 'numeric',
    delivery_fee: 'numeric',
    delivery_fee_mode: 'text',
    payment_type: 'text',
    payment_channel: 'text',
  },
  sale_items: {
    tenant_id: 'text',
    sale_id: 'bigint',
    product_id: 'bigint',
    product_name: 'text',
    qty: 'numeric',
    cost_price: 'numeric',
    unit_multiplier: 'numeric',
    line_total: 'numeric',
  },
  products: { tenant_id: 'text', cost_price: 'numeric' },
  purchases: { ...SCOPE, status: 'text', created_at: 'timestamptz', total: 'numeric' },
  services: { ...SCOPE, is_active: 'boolean', service_date: 'timestamptz', amount: 'numeric' },
  expenses: { ...SCOPE, amount: 'numeric', expense_date: 'timestamptz' },
  import_shipments: {
    tenant_id: 'text',
    shipping_expense_id: 'bigint',
    customs_expense_id: 'bigint',
    transport_expense_id: 'bigint',
  },
  stock_movements: {
    ...SCOPE,
    movement_type: 'text',
    reason: 'text',
    total_cost: 'numeric',
    created_at: 'timestamptz',
  },
  return_documents: {
    ...SCOPE,
    return_type: 'text',
    invoice_id: 'bigint',
    total: 'numeric',
    created_at: 'timestamptz',
  },
  return_items: {
    tenant_id: 'text',
    return_document_id: 'bigint',
    sale_item_id: 'bigint',
    product_id: 'bigint',
    qty: 'numeric',
    cost_price: 'numeric',
    allocated_tax: 'numeric',
  },
  treasury_transactions: { ...SCOPE, amount: 'numeric', created_at: 'timestamptz' },
  journal_entries: { ...SCOPE, status: 'text', source_type: 'text', entry_date: 'timestamptz' },
  journal_entry_lines: {
    tenant_id: 'text',
    journal_entry_id: 'bigint',
    account_id: 'bigint',
    debit: 'numeric',
    credit: 'numeric',
  },
  accounting_accounts: { tenant_id: 'text', code: 'text', account_type: 'text', account_group: 'text' },
};

export async function ensureReportSummaryTables(pg: { exec: (sql: string) => Promise<unknown> }): Promise<void> {
  for (const [table, columns] of Object.entries(TABLES)) {
    await pg.exec(`CREATE TABLE IF NOT EXISTS ${table} (id bigserial PRIMARY KEY)`);
    for (const [column, type] of Object.entries(columns)) {
      await pg.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
    }
  }
}
