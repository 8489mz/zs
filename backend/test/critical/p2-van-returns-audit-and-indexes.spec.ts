import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AUDIT_EVENT_CODES, AuditService } from '../../src/core/audit/audit.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { VanReturnsService } from '../../src/modules/delivery-reps/services/van-returns.service';
import {
  HOT_COMPOSITE_INDEXES,
  migration as hotIndexesMigration,
} from '../../src/database/migrations/2040000000356_hot_composite_indexes';

/*
 * Priority 2 regression spec:
 * 1. VanReturnsService.approveFieldReturn writes VAN_FIELD_RETURN_APPROVED into
 *    audit_logs inside the same DB transaction.
 * 2. VanReturnsService.rejectFieldReturn runs inside a transaction with FOR UPDATE,
 *    writes VAN_FIELD_RETURN_REJECTED into audit_logs inside that transaction,
 *    leaves no audit row on duplicate rejection, and rolls back status changes if
 *    audit logging fails.
 * 3. Migration 2040000000356_hot_composite_indexes is idempotent (up -> up ->
 *    down -> up) and does not duplicate idx_treasury_tenant_created from 0136.
 */

async function makeVanReturnsDb(): Promise<{ pg: InstanceType<typeof PGlite>; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, allow_manual_entries boolean, is_control_account boolean, is_receivable boolean, is_payable boolean, is_inventory boolean);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, cogs_account_id bigint, updated_at timestamptz);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint, subtotal numeric, discount numeric, tax_amount numeric, total numeric, paid_amount numeric, store_credit_used numeric, exchange_return_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, delivery_fee numeric, delivery_fee_mode text, service_charge numeric, tip_amount numeric, prices_include_tax boolean, sale_origin text, payment_type text, collection_status text, status text, delivery_rep_id bigint, van_trip_id bigint);
    CREATE TABLE sale_items (id bigint PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, product_name text, qty numeric, line_total numeric, cost_price numeric, unit_multiplier numeric, unit_name text, modifiers jsonb);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, payment_channel text, amount numeric);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric, reserved_qty numeric, cost_price numeric, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric, reserved_qty numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric, updated_at timestamptz DEFAULT NOW(), credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, branch_id bigint, location_type text, is_active boolean);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, status text, van_location_id bigint, source_warehouse_id bigint, rep_id bigint, cash_collected numeric, cash_refunds numeric, returns_amount numeric, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, full_name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());

    INSERT INTO settings (tenant_id, key, value) VALUES ('t1', 'currency', '"EGP"');
    INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('t1', 'EGP', 1, true);
    INSERT INTO accounting_settings (id, tenant_id, cash_account_id, bank_account_id, customer_receivable_account_id, inventory_account_id, sales_revenue_account_id, sales_tax_account_id, cogs_account_id, updated_at) VALUES (1, 't1', 10, 20, 30, 40, 60, 50, 80, NOW());
    INSERT INTO accounting_accounts VALUES
      (10, 't1', '1110', 'نقد', 'Cash', 'asset', true, false, NULL, true, false, false, false, false),
      (20, 't1', '1120', 'بنك', 'Bank', 'asset', true, false, NULL, true, false, false, false, false),
      (30, 't1', '1130', 'عملاء', 'Receivables', 'asset', true, false, NULL, true, false, true, false, false),
      (40, 't1', '1140', 'مخزون', 'Inventory', 'asset', true, false, NULL, true, false, false, false, true),
      (45, 't1', '4400', 'مردودات', 'Sales returns', 'revenue', true, false, NULL, true, false, false, false, false),
      (50, 't1', '2120', 'ضريبة', 'Tax', 'liability', true, false, NULL, true, false, false, true, false),
      (60, 't1', '4100', 'إيراد', 'Revenue', 'revenue', true, false, NULL, true, false, false, false, false),
      (70, 't1', '4300', 'خصم', 'Discount', 'revenue', true, false, NULL, true, false, false, false, false),
      (80, 't1', '5100', 'تكلفة', 'COGS', 'expense', true, false, NULL, true, false, false, false, false),
      (90, 't1', '7290', 'فروق تقريب', 'Rounding', 'expense', true, false, NULL, true, false, false, false, false);

    INSERT INTO stock_locations (id, tenant_id, account_id, name, branch_id, location_type, is_active) VALUES
      (900, 't1', 'a1', 'Van', NULL, 'van_stock', true),
      (901, 't1', 'a1', 'Damaged', NULL, 'damaged', true);
    INSERT INTO products (id, tenant_id, account_id, name, stock_qty, reserved_qty, cost_price) VALUES
      (100, 't1', 'a1', 'Widget', 46, 0, 8);
    INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES
      ('t1', 'a1', 100, NULL, 900, 46, 0);
    INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES
      (5, 't1', 'a1', 'Shop', 720);
    INSERT INTO van_sales_trips (id, tenant_id, account_id, status, van_location_id, source_warehouse_id, rep_id, cash_collected, cash_refunds, returns_amount) VALUES
      (1, 't1', 'a1', 'open', 900, NULL, 7, 1000, 0, 0);
    INSERT INTO delivery_representatives (id, tenant_id, name, full_name) VALUES
      (7, 't1', 'Rep 7', 'Rep 7');
    INSERT INTO sales (id, tenant_id, doc_no, customer_id, subtotal, discount, tax_amount, total, paid_amount, store_credit_used, exchange_return_id, branch_id, location_id, created_by, created_at, delivery_fee, delivery_fee_mode, service_charge, tip_amount, prices_include_tax, sale_origin, payment_type, collection_status, status, delivery_rep_id, van_trip_id) VALUES
      (1, 't1', 'S-1', 5, 720, 0, 0, 720, 0, 0, NULL, NULL, NULL, 1, NOW(), 0, NULL, 0, 0, false, 'van', 'credit', 'paid', 'posted', NULL, 1);
    INSERT INTO sale_items (id, sale_id, tenant_id, product_id, product_name, qty, line_total, cost_price, unit_multiplier, unit_name, modifiers) VALUES
      (10, 1, 't1', 100, 'Widget', 5, 720, 96, 12, 'Carton', '[]'::jsonb);
  `);
  return { pg, db };
}

async function testVanReturnsApproveAndRejectAudit(): Promise<void> {
  const { db } = await makeVanReturnsDb();
  try {
    const fakeFoundation = {
      ensureForAuth: async () => undefined,
      ensureForScope: async () => undefined,
    } as unknown as ConstructorParameters<typeof AccountingPostingService>[0];
    const posting = new AccountingPostingService(fakeFoundation);
    const audit = new AuditService(db);
    const returns = new VanReturnsService(db, posting, undefined, audit);

    const itemsJson = JSON.stringify([
      { productId: 100, saleItemId: 10, qty: 1, unitPrice: 144, unitMultiplier: 12, unitName: 'Carton' },
    ]);
    await sql`
      INSERT INTO van_field_returns (id, tenant_id, account_id, doc_no, trip_id, rep_id, customer_id, sale_id, status, return_reason, refund_method, total_amount, items_json)
      VALUES
        (501, 't1', 'a1', 'VRET-261209-0001', 1, 7, 5, 1, 'pending_approval', 'customer_request', 'credit', 144, ${itemsJson}),
        (502, 't1', 'a1', 'VRET-261209-0002', 1, 7, 5, 1, 'pending_approval', 'customer_request', 'credit', 90, ${itemsJson}),
        (503, 't1', 'a1', 'VRET-261209-0003', 1, 7, 5, 1, 'pending_approval', 'customer_request', 'credit', 50, ${itemsJson})
    `.execute(db);

    // 1. Approve writes VAN_FIELD_RETURN_APPROVED in the same transaction.
    const approveRes = await returns.approveFieldReturn('t1', 'a1', 501, 42);
    assert.equal(approveRes.status, 'approved');

    const approveLogs = await sql<{
      event_code: string;
      created_by: string | number;
      tenant_id: string;
      account_id: string;
      details: string;
    }>`
      SELECT event_code, created_by, tenant_id, account_id, details
      FROM audit_logs
      WHERE event_code = ${AUDIT_EVENT_CODES.VAN_FIELD_RETURN_APPROVED}
    `.execute(db);
    assert.equal(approveLogs.rows.length, 1, 'approveFieldReturn must write exactly one audit_logs row');
    assert.equal(Number(approveLogs.rows[0].created_by), 42);
    assert.equal(approveLogs.rows[0].tenant_id, 't1');
    assert.equal(approveLogs.rows[0].account_id, 'a1');
    assert.ok(approveLogs.rows[0].details.includes('VRET-261209-0001'));

    // 2. Reject writes VAN_FIELD_RETURN_REJECTED in the same transaction.
    const rejectRes = await returns.rejectFieldReturn('t1', 502, 'الكمية غير مطابقة للفحص', 77);
    assert.equal(rejectRes.status, 'rejected');

    const rejectLogs = await sql<{
      event_code: string;
      created_by: string | number;
      tenant_id: string;
      account_id: string;
      details: string;
    }>`
      SELECT event_code, created_by, tenant_id, account_id, details
      FROM audit_logs
      WHERE event_code = ${AUDIT_EVENT_CODES.VAN_FIELD_RETURN_REJECTED}
    `.execute(db);
    assert.equal(rejectLogs.rows.length, 1, 'rejectFieldReturn must write exactly one audit_logs row');
    assert.equal(Number(rejectLogs.rows[0].created_by), 77);
    assert.equal(rejectLogs.rows[0].tenant_id, 't1');
    assert.equal(rejectLogs.rows[0].account_id, 'a1');
    assert.ok(rejectLogs.rows[0].details.includes('VRET-261209-0002'));
    assert.ok(rejectLogs.rows[0].details.includes('الكمية غير مطابقة للفحص'));

    // Duplicate reject fails closed and adds no second audit row.
    await assert.rejects(
      () => returns.rejectFieldReturn('t1', 502, 'تكرار', 77),
      /RETURN_ALREADY_PROCESSED|تمت معالجته/,
    );
    const afterDup = await sql<{ cnt: string }>`
      SELECT COUNT(*)::text AS cnt FROM audit_logs WHERE event_code = ${AUDIT_EVENT_CODES.VAN_FIELD_RETURN_REJECTED}
    `.execute(db);
    assert.equal(Number(afterDup.rows[0].cnt), 1, 'duplicate rejection must not append a second audit row');

    // 3. Transaction rollback atomicity: if audit write throws, status stays pending_approval.
    const failingAudit = {
      logWithExecutor: async () => {
        throw new Error('simulated audit write failure');
      },
    } as unknown as AuditService;
    const returnsWithFailingAudit = new VanReturnsService(db, posting, undefined, failingAudit);
    await assert.rejects(
      () => returnsWithFailingAudit.rejectFieldReturn('t1', 503, 'تراجع معاملاتي', 88),
      /simulated audit write failure/,
    );
    const row503 = await sql<{ status: string }>`
      SELECT status FROM van_field_returns WHERE id = 503
    `.execute(db);
    assert.equal(
      row503.rows[0].status,
      'pending_approval',
      'rejectFieldReturn must roll back the status update when audit logging fails inside the transaction',
    );
  } finally {
    await db.destroy();
  }
}

async function listPresentHotIndexes(db: Kysely<unknown>): Promise<string[]> {
  const names = HOT_COMPOSITE_INDEXES.map((idx) => idx.name);
  const res = await sql<{ indexname: string }>`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname IN (${sql.join(names.map((n) => sql`${n}`))})
    ORDER BY indexname
  `.execute(db);
  return res.rows.map((r) => r.indexname);
}

async function testHotCompositeIndexesMigration(): Promise<void> {
  // PERF-3: idx_treasury_tenant_created already lives in 0136 and must not be duplicated.
  assert.ok(
    !HOT_COMPOSITE_INDEXES.some((idx) => idx.name === 'idx_treasury_tenant_created'),
    'migration 0356 must not duplicate idx_treasury_tenant_created from migration 0136',
  );
  assert.equal(HOT_COMPOSITE_INDEXES.length, 9);

  const pg = await freshPGlite();
  const db = new Kysely<unknown>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, reference_type text, reference_id bigint, created_at timestamptz);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, van_trip_id bigint);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, partner_type text, partner_id bigint);
      CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, status text, created_at timestamptz);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, reference_type text, reference_id bigint, created_at timestamptz);
      CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, reference_type text, reference_id bigint, created_at timestamptz);
    `);

    const expected = HOT_COMPOSITE_INDEXES.map((idx) => idx.name).sort();

    // up -> up (idempotent) -> down -> up
    await hotIndexesMigration.up(db);
    assert.deepEqual(await listPresentHotIndexes(db), expected, 'first up() must create all 9 hot composite indexes');

    await hotIndexesMigration.up(db);
    assert.deepEqual(await listPresentHotIndexes(db), expected, 'second up() must be idempotent');

    await hotIndexesMigration.down(db);
    assert.deepEqual(await listPresentHotIndexes(db), [], 'down() must drop all 9 indexes cleanly');

    await hotIndexesMigration.up(db);
    assert.deepEqual(await listPresentHotIndexes(db), expected, 'up() after down() must recreate all 9 indexes');
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await testVanReturnsApproveAndRejectAudit();
  await testHotCompositeIndexesMigration();
  console.log('p2-van-returns-audit-and-indexes.spec: all checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
