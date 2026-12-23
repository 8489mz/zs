/*
 * F5 — Shift-close integrity (trial problems 5 and 6, 2026-11-21, test10k):
 * (a) shift close with the ADMIN's password while signed in as a
 * cashier/rep is REFUSED — the close dialog asks for the CURRENT user's
 * password, and the old manager-PIN fallback inside
 * assertCurrentUserPassword accepted any active admin login password,
 * so the trial's admin password closed a cashier's shift. Only the
 * signed-in user's own password verifies at shift open/close now.
 * (b) open + close + review write audit-log rows (CASHIER_SHIFT_OPENED /
 * CASHIER_SHIFT_CLOSED / CASHIER_SHIFT_REVIEWED) — the trial's audit log
 * contained ZERO shift records.
 * (c) a short-count close (counted 70.00 against a blind total of
 * 170.00) stores variance -100.00 for the MANAGER's report. Mahmoud's
 * correction (2026-12-23) supersedes the earlier flag design: the
 * cashier sees no variance amount, no hasVariance flag, no differing
 * count and no differences filter result — any of those tips him off.
 * The admin reviewer still finds it through the differences filter
 * with the real figures.
 *
 * HOW THIS IS DRIVEN: the real CashDrawerService open/close/review on
 * PGlite, with bcrypt password records for a cashier and an admin. The
 * schema is the minimal table set the shift paths and their listing
 * hydration touch, copied from the shift-open-password-verification
 * harness, plus the accounting accounts the review-approve variance
 * posting resolves (1110/1135/7110/7210, as in
 * cash-drawer-shift-close-control).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AuditService } from '../../src/core/audit/audit.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

const TENANT = 't1';
const ACCOUNT = 'a1';
const CASHIER_PASSWORD = 'cashier-secret-1';
const ADMIN_PASSWORD = 'admin-secret-1';

const cashierAuth: AuthContext = {
  userId: 2,
  sessionId: 'spec',
  username: 'cashier-a',
  role: 'cashier',
  permissions: ['sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const adminAuth: AuthContext = {
  userId: 3,
  sessionId: 'spec',
  username: 'admin-a',
  role: 'admin',
  permissions: ['sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`

    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, line_discount numeric DEFAULT 0, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigint PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz, updated_at timestamptz, terminal_code varchar(32));
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, idempotency_key text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE held_sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, price_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, collection_status text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text);
    `);
  return { pg, db };
}

async function seed(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  const cashierRecord = await createPasswordRecord(CASHIER_PASSWORD);
  const adminRecord = await createPasswordRecord(ADMIN_PASSWORD);
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('users')
    .values({
      id: 2,
      tenant_id: TENANT,
      username: 'cashier-a',
      role: 'cashier',
      is_active: true,
      password_hash: cashierRecord.hash,
      password_salt: cashierRecord.salt,
    })
    .execute();
  await anyDb
    .insertInto('users')
    .values({
      id: 3,
      tenant_id: TENANT,
      username: 'admin-a',
      role: 'admin',
      is_active: true,
      password_hash: adminRecord.hash,
      password_salt: adminRecord.salt,
    })
    .execute();
  await anyDb
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main', default_stock_location_id: 10 })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 10,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Main warehouse',
      location_type: 'internal_warehouse',
      is_active: true,
    })
    .execute();
  await anyDb.insertInto('user_branches').values({ tenant_id: TENANT, user_id: 2, branch_id: 1 }).execute();
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      cash_account_id: 1110,
      bank_account_id: 1120,
      customer_receivable_account_id: 1130,
      supplier_payable_account_id: 2110,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      sales_discount_account_id: 4300,
      cogs_account_id: 5100,
      sales_tax_account_id: 2120,
      purchase_tax_account_id: 1150,
    })
    .execute();
  for (const [code, type] of [
    [1110, 'asset'],
    [7110, 'revenue'],
    [7210, 'expense'],
    [1135, 'asset'],
  ] as const) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({
        id: code,
        tenant_id: TENANT,
        code: String(code),
        account_type: type,
        is_active: true,
      })
      .execute();
  }
}

function buildDrawer(db: Kysely<Database>): CashDrawerService {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const audit = new AuditService(db as unknown as never);
  return new CashDrawerService(db, new TransactionHelper(), posting, undefined, audit);
}

async function expectReject(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function auditCount(db: Kysely<Database>, eventCode: string): Promise<number> {
  const rows = await (db as any)
    .selectFrom('audit_logs')
    .select('id')
    .where('tenant_id', '=', TENANT)
    .where('event_code', '=', eventCode)
    .execute();
  return rows.length;
}

async function shiftRow(db: Kysely<Database>, shiftId: number): Promise<Record<string, unknown>> {
  const row = await (db as any).selectFrom('cashier_shifts').selectAll().where('id', '=', shiftId).executeTakeFirst();
  assert.ok(row, `shift ${shiftId} must exist`);
  return row as Record<string, unknown>;
}

async function openShift(drawer: CashDrawerService, openingCash: number): Promise<number> {
  const opened = await drawer.openCashierShift(
    { openingCash, branchId: 1, locationId: 10, password: CASHIER_PASSWORD },
    cashierAuth,
  );
  assert.equal(opened.ok, true, 'cashier open with own password must succeed');
  const rows = opened.cashierShifts as Array<Record<string, unknown>>;
  assert.ok(rows.length >= 1, 'opened shift must be listed');
  return Number(rows[0]?.id || 0);
}

async function runAdminPasswordRefusedCase(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await seed(db);
    const drawer = buildDrawer(db);
    const shiftId = await openShift(drawer, 170);
    // The trial's exact failure: the ADMIN's password closed the
    // cashier's shift. It must now be refused as the wrong password
    // for the signed-in user — never fall back to a manager secret.
    await expectReject(
      drawer.closeCashierShift(shiftId, { countedCash: 70, managerPin: ADMIN_PASSWORD }, cashierAuth),
      'CURRENT_USER_PASSWORD_INVALID',
    );
    const row = await shiftRow(db, shiftId);
    assert.equal(String(row.status || ''), 'open', 'refused close must leave the shift open');
    console.log('1. admin password at cashier close refused, shift still open: passed');
  } finally {
    await db.destroy();
  }
}

async function runOwnPasswordCloseCase(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await seed(db);
    const drawer = buildDrawer(db);
    const shiftId = await openShift(drawer, 170);
    // Trial figures: blind total 170.00, counted 70.00, 100.00 short.
    const closed = await drawer.closeCashierShift(
      shiftId,
      { countedCash: 70, managerPin: CASHIER_PASSWORD },
      cashierAuth,
    );
    assert.equal(closed.ok, true, 'own-password close must succeed');
    const closedShift = closed.closedShift as Record<string, unknown>;
    assert.ok(closedShift, 'close must return the closed-shift result');
    assert.equal(String(closedShift.status || ''), 'pending_review', 'blind cashier close goes to pending_review');
    assert.equal('hasVariance' in closedShift, false, 'cashier close response must not flag the short count');
    assert.equal('variance' in closedShift, false, 'cashier close response must not carry variance');
    assert.equal('expectedCash' in closedShift, false, 'cashier close response must not carry expected cash');
    const row = await shiftRow(db, shiftId);
    assert.equal(String(row.status || ''), 'pending_review');
    assert.equal(Number(row.expected_cash || 0), 170, 'expected cash is the blind total 170');
    assert.equal(Number(row.counted_cash || 0), 70);
    assert.equal(Number(row.variance || 0), -100, 'short count stores variance -100');
    console.log('2. own-password close succeeds, variance -100 stored, cashier response blind: passed');
  } finally {
    await db.destroy();
  }
}

async function runAuditCase(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await seed(db);
    const drawer = buildDrawer(db);
    assert.equal(await auditCount(db, 'CASHIER_SHIFT_OPENED'), 0);
    const shiftId = await openShift(drawer, 170);
    assert.equal(await auditCount(db, 'CASHIER_SHIFT_OPENED'), 1, 'open must write one audit row');
    await drawer.closeCashierShift(shiftId, { countedCash: 70, managerPin: CASHIER_PASSWORD }, cashierAuth);
    assert.equal(await auditCount(db, 'CASHIER_SHIFT_CLOSED'), 1, 'close must write one audit row');
    const closeRows = await (db as any)
      .selectFrom('audit_logs')
      .select(['details', 'created_by'])
      .where('tenant_id', '=', TENANT)
      .where('event_code', '=', 'CASHIER_SHIFT_CLOSED')
      .execute();
    assert.equal(Number(closeRows[0]?.created_by || 0), 2, 'close audit names the cashier actor');
    assert.ok(String(closeRows[0]?.details || '').includes('-100'), 'close audit carries the variance figure');
    await drawer.reviewCashierShiftClose(shiftId, { decision: 'approve', note: 'مطابق' }, adminAuth);
    assert.equal(await auditCount(db, 'CASHIER_SHIFT_REVIEWED'), 1, 'review must write one audit row');
    const row = await shiftRow(db, shiftId);
    assert.equal(String(row.status || ''), 'closed', 'approved review closes the shift');
    console.log('3. open + close + review write audit rows: passed');
  } finally {
    await db.destroy();
  }
}

async function runShortCountFindableCase(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await seed(db);
    const drawer = buildDrawer(db);
    const shiftId = await openShift(drawer, 170);
    await drawer.closeCashierShift(shiftId, { countedCash: 70, managerPin: CASHIER_PASSWORD }, cashierAuth);
    // As the cashier closer: NO variance signal at all (Mahmoud
    // 2026-12-23). The differences filter finds nothing for him,
    // his row carries no variance/expected/hasVariance values, and
    // his summary carries no variance totals.
    const cashierFiltered = await drawer.listCashierShifts({ filter: 'variance' }, cashierAuth);
    assert.equal(
      (cashierFiltered.cashierShifts as Array<Record<string, unknown>>).length,
      0,
      'cashier differences filter must not probe variance',
    );
    const cashierList = await drawer.listCashierShifts({}, cashierAuth);
    const cashierRows = cashierList.cashierShifts as Array<Record<string, unknown>>;
    assert.equal(cashierRows.length, 1, 'cashier still sees his own shift row');
    assert.equal(Number(cashierRows[0]?.id || 0), shiftId);
    assert.equal(cashierRows[0]?.hasVariance, undefined, 'no difference flag for the cashier');
    assert.equal(cashierRows[0]?.variance, undefined, 'variance amount blind to the cashier');
    assert.equal(cashierRows[0]?.expectedCash, undefined, 'expected cash blind to the cashier');
    const cashierSummary = cashierList.summary as Record<string, unknown>;
    assert.equal('totalVariance' in cashierSummary, false, 'cashier summary has no variance total');
    assert.equal('differingShiftCount' in cashierSummary, false, 'cashier summary has no differing count');
    // As the admin reviewer: same filter, with the real figures.
    const adminList = await drawer.listCashierShifts({ filter: 'variance' }, adminAuth);
    const adminRows = adminList.cashierShifts as Array<Record<string, unknown>>;
    assert.equal(adminRows.length, 1, 'admin differences filter must find the short-count shift');
    assert.equal(Number(adminRows[0]?.variance || 0), -100, 'admin sees the -100 variance');
    assert.equal(Number(adminRows[0]?.expectedCash || 0), 170);
    const adminSummary = adminList.summary as Record<string, unknown>;
    assert.equal(Number(adminSummary.totalVariance || 0), -100);
    assert.equal(Number(adminSummary.differingShiftCount || 0), 1);
    console.log('4. short-count shift blind to cashier, admin figures via differences filter: passed');
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await runAdminPasswordRefusedCase();
  await runOwnPasswordCloseCase();
  await runAuditCase();
  await runShortCountFindableCase();
  console.log('shift-close-password-identity: OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
