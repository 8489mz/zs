/* D-SF-01 (BLOCKER) — single-order courier settle assumes full handover.
 *
 * A courier who returns less cash than the book amount used to be booked
 * as if he had handed over the full amount: settleOrder posted Dr 1110 +
 * treasury cash_in for the full computed cash due and cleared the full
 * receivable via postDeliveryRepSettlement, with no shortage leg anywhere.
 * Confirmed live on Z-261110-16376 (131.60): drawer expected cash rose by
 * the full 131.60 and JE-00015088 was Dr 1110 / Cr 1130 only.
 *
 * After the fix settleOrder takes a counted-cash amount (UI + API +
 * service). The counted cash is what enters the drawer and the Dr 1110
 * leg; the difference against the book cash due is a shortage (Dr 7200)
 * or an overage (Cr 7100), mirroring postVanTripSettlement; the
 * receivable is cleared by cash received + variance, never by unreceived
 * cash. When the counted amount equals the book cash due the legs are
 * byte-identical to the old posting. When no counted amount is supplied
 * (older clients, the driver mobile page) the book cash due is settled,
 * as before.
 *
 * Base-red: at base settleOrder takes no amount, so the shortage case
 * books the full 131.60 to the drawer with no 7200 leg and the overage
 * case books the full book amount with no 7100 leg.
 *
 * Run: npx ts-node test/critical/delivery-rep-single-settle-counted-cash.spec.ts
 * (from backend/). Same PGlite script harness as
 * rest-cod-collection-truth.spec.ts: one fresh in-memory database per
 * case, db.destroy() teardown only.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { DeliveryRepsService } from '../../src/modules/delivery-reps/delivery-reps.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';
const SHIFT_OPENED_AT = '2026-01-01T00:00:00.000Z';

const cashierAuth: AuthContext = {
  userId: 2,
  sessionId: 'spec-sf1-p1',
  username: 'cashier-a',
  role: 'cashier',
  permissions: ['sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  SalesWriteService.invalidateSettingsCache(TENANT);
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW(), import_receipt_id bigint);
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id integer, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text DEFAULT 'EGP', type text DEFAULT 'percentage', default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric DEFAULT 0, location_id integer, supplier_name text, status text DEFAULT 'active', notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigint PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code varchar(32), settled_at timestamptz, settled_by bigint, delivery_signature text, delivery_photo_url text, delivery_notes text);
    CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, status text, updated_at timestamptz);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, line_discount numeric DEFAULT 0, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, rep_type text, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW(), branch_id bigint, phone text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz, terminal_code varchar(32), updated_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, exchange_tip_relief numeric(15, 3), exchange_courier_relief numeric(15, 3), branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
    CREATE TABLE held_sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, table_number text, order_type text, price_type text, branch_id bigint, location_id bigint, delivery_rep_id bigint, collection_status text, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), tip_amount numeric(15, 3) DEFAULT 0, loyalty_points_redeemed integer DEFAULT 0, pager_number text, delivery_fee_mode text, online_order_id bigint, dining_course text, guest_count integer, guest_check_printed_at timestamptz);
    CREATE TABLE held_sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, held_sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, unit_name text, unit_multiplier numeric, price_type text, notes text, modifiers jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT true, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'managerPin', value: '"1234"' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 2, tenant_id: TENANT, username: 'cashier-a', role: 'cashier', is_active: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 3, tenant_id: TENANT, username: 'cashier-b', role: 'cashier', is_active: true })
    .execute();
  const accounts: Array<[number, string]> = [
    [1110, '1110'],
    [1120, '1120'],
    [1130, '1130'],
    [1140, '1140'],
    [2120, '2120'],
    [4100, '4100'],
    [4300, '4300'],
    [5100, '5100'],
  ];
  for (const [id, code] of accounts) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, is_active: true, is_tax: false })
      .execute();
  }
  await anyDb
    .insertInto('accounting_accounts')
    .values({
      id: 2115,
      tenant_id: TENANT,
      code: '2115',
      name_ar: '2115',
      is_active: true,
      is_tax: false,
      account_type: 'liability',
      account_group: 'payable',
    })
    .execute();
  // The variance accounts are seeded explicitly (like 2115) so the
  // resolver finds them: the auto-create path needs columns this
  // harness DDL does not carry.
  await anyDb
    .insertInto('accounting_accounts')
    .values({
      id: 7100,
      tenant_id: TENANT,
      code: '7100',
      name_ar: '7100',
      is_active: true,
      is_tax: false,
      account_type: 'revenue',
      account_group: 'income',
    })
    .execute();
  await anyDb
    .insertInto('accounting_accounts')
    .values({
      id: 7200,
      tenant_id: TENANT,
      code: '7200',
      name_ar: '7200',
      is_active: true,
      is_tax: false,
      account_type: 'expense',
      account_group: 'operating_expenses',
    })
    .execute();
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      cash_account_id: 1110,
      bank_account_id: 1120,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      sales_discount_account_id: 4300,
      cogs_account_id: 5100,
      sales_tax_account_id: 2120,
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
  await anyDb
    .insertInto('products')
    .values({
      id: 101,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Widget 101',
      stock_qty: 100,
      cost_price: 10,
      retail_price: 100,
      wholesale_price: 100,
      min_selling_price: 1,
      is_active: true,
      item_type: 'product',
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: 101,
      branch_id: 1,
      location_id: 10,
      qty: 100,
    })
    .execute();
  // The live reproduction total: one item at 131.60.
  await anyDb
    .insertInto('products')
    .values({
      id: 102,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Widget 102',
      stock_qty: 100,
      cost_price: 10,
      retail_price: 131.6,
      wholesale_price: 131.6,
      min_selling_price: 1,
      is_active: true,
      item_type: 'product',
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: 102,
      branch_id: 1,
      location_id: 10,
      qty: 100,
    })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({
      id: 7,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Customer Seven',
      balance: 0,
      credit_limit: 0,
      is_credit_blocked: false,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep One',
      is_active: true,
    })
    .execute();
}

async function seedShift(db: Kysely<Database>, id: number, openedBy: number): Promise<void> {
  await (db as any)
    .insertInto('cashier_shifts')
    .values({
      id,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: `SHIFT-${id}`,
      opened_by: openedBy,
      status: 'open',
      branch_id: 1,
      location_id: 10,
      opening_cash: 0,
      expected_cash: 0,
      created_at: SHIFT_OPENED_AT,
    })
    .execute();
}

function buildServices(db: Kysely<Database>): {
  sales: SalesWriteService;
  drawer: CashDrawerService;
  posting: AccountingPostingService;
  reps: DeliveryRepsService;
} {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const authz = new SalesAuthorizationService(db);
  const finance = new SalesFinanceService(db);
  const query = new SalesQueryService(db, authz);
  const idempotency = new IdempotencyService(db);
  const tx = new TransactionHelper();
  const audit = new AuditService(db);
  const planFeatures = {
    hasFeature: (_planId: any, _extra: any, feature: string) => feature === 'pos',
    hasFeatureForAuth: (_auth: any, feature: string) => feature === 'pos',
  };
  const returnsStub = {};
  const sales = new SalesWriteService(
    db,
    tx,
    audit,
    authz,
    finance,
    query,
    posting,
    idempotency,
    planFeatures as never,
    returnsStub as never,
  );
  const drawer = new CashDrawerService(db, new TransactionHelper(), posting);
  const reps = new DeliveryRepsService(db, audit, posting, finance);
  return { sales, drawer, posting, reps };
}

async function createAndGetId(service: SalesWriteService, payload: any, auth: AuthContext): Promise<number> {
  const created: any = await service.createSale(payload, auth);
  const id = Number(created?.sale?.id ?? created?.saleId ?? created?.id);
  assert.ok(
    Number.isInteger(id) && id > 0,
    `createSale must return a sale id, got ${JSON.stringify(created)?.slice(0, 120)}`,
  );
  return id;
}

async function saleFullRow(db: Kysely<Database>, id: number): Promise<any> {
  return (db as any)
    .selectFrom('sales')
    .select([
      'payment_type',
      'payment_channel',
      'collection_status',
      'paid_amount',
      'total',
      'delivery_rep_id',
      'delivery_status',
      'delivery_fee',
      'delivery_fee_mode',
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

async function treasuryRows(db: Kysely<Database>): Promise<any[]> {
  return (db as any).selectFrom('treasury_transactions').select(['txn_type', 'amount']).execute();
}

async function ledgerRows(db: Kysely<Database>, customerId: number): Promise<any[]> {
  return (db as any)
    .selectFrom('customer_ledger')
    .select(['amount', 'reference_id'])
    .where('customer_id', '=', customerId)
    .execute();
}

async function journalByCode(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Map<string, { debit: number; credit: number }>> {
  const entries = await (db as any)
    .selectFrom('journal_entries')
    .select('id')
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .execute();
  assert.equal(entries.length, 1, `expected exactly one ${sourceType} journal for ${sourceId}`);
  const rows = await (db as any)
    .selectFrom('journal_entry_lines as l')
    .innerJoin('accounting_accounts as a', 'a.id', 'l.account_id')
    .select(['a.code as code', 'l.debit as debit', 'l.credit as credit'])
    .where('l.journal_entry_id', '=', Number(entries[0].id))
    .execute();
  const byCode = new Map<string, { debit: number; credit: number }>();
  for (const row of rows) {
    const code = String((row as any).code);
    const prev = byCode.get(code) || { debit: 0, credit: 0 };
    byCode.set(code, {
      debit: prev.debit + Number((row as any).debit || 0),
      credit: prev.credit + Number((row as any).credit || 0),
    });
  }
  return byCode;
}

/** Store-fleet COD order for the live total 131.60: one Widget 102, no fee, unstated status + courier + full cash tender posts COD, paid 0. */
function storeFleetPayload(overrides: Record<string, unknown> = {}): any {
  return {
    items: [{ productId: 102, qty: 1, price: 131.6, priceType: 'retail', unitMultiplier: 1 }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    payments: [{ paymentChannel: 'cash', amount: 131.6 }],
    tenderedAmount: 131.6,
    branchId: 1,
    locationId: 10,
    source: 'pos',
    customerId: 7,
    orderType: 'delivery',
    deliveryRepId: 1,
    deliveryFee: 0,
    deliveryFeeMode: 'store_fleet',
    ...overrides,
  };
}

/** Freelance COD order: five Widget 101 at 100 (= 500 goods) + a 30 courier fee = 530 total, unstated status + courier + full cash tender posts COD, paid 0. */
function freelancePayload(overrides: Record<string, unknown> = {}): any {
  return {
    items: [{ productId: 101, qty: 5, price: 100, priceType: 'retail', unitMultiplier: 1 }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    payments: [{ paymentChannel: 'cash', amount: 530 }],
    tenderedAmount: 530,
    branchId: 1,
    locationId: 10,
    source: 'pos',
    customerId: 7,
    orderType: 'delivery',
    deliveryRepId: 1,
    deliveryFee: 30,
    ...overrides,
  };
}

async function main(): Promise<void> {
  const failures: string[] = [];
  async function check(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      console.log(`  PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.log(`  FAIL ${name}: ${String((error as Error)?.message || error).split('\n')[0]}`);
    }
  }

  // 1. THE LIVE REPRODUCTION (base-red): store-fleet COD order of
  // 131.60, the rep hands over 100.00. The drawer must rise by
  // exactly 100.00, the settlement journal must be Dr 1110 100 +
  // Dr 7200 31.60 / Cr 1130 131.60, the receivable must clear in
  // full (cash + variance), and the customer ledger must net to
  // zero. At base the drawer rose by the full 131.60 with no 7200
  // leg at all.
  await check('D-SF-01 shortage: book 131.60, counted 100.00 books Dr 7200 31.60 and drawer +100.00 only', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, storeFleetPayload(), cashierAuth);
      const before = await saleFullRow(db, saleId);
      assert.equal(Number(before.total), 131.6, 'one Widget 102 at 131.60');
      assert.equal(Number(before.paid_amount), 0, 'nothing has been paid yet');
      assert.equal(before.collection_status, 'cod', 'the unstated status defaults to COD when a courier is assigned');
      const saleJournal = await journalByCode(db, 'sale', saleId);
      assert.equal(saleJournal.get('1130')?.debit, 131.6, 'the sale posts the full total as a customer receivable');
      assert.equal(saleJournal.get('1110'), undefined, 'no cash-in-till leg exists for money with the courier');
      const settled: any = await reps.settleOrder(saleId, cashierAuth, { countedCashAmount: 100 });
      assert.equal(settled?.ok, true, 'settleOrder succeeds with a counted amount');
      assert.equal(Number(settled?.countedCash), 100, 'the return reports the counted cash');
      assert.equal(Number(settled?.expectedCash), 131.6, 'the return reports the book cash due');
      assert.equal(Number(settled?.variance), -31.6, 'the return reports the shortage');
      const row = await saleFullRow(db, saleId);
      assert.equal(row.delivery_status, 'settled', 'the order is marked settled');
      const treasury = await treasuryRows(db);
      assert.equal(treasury.length, 1, 'exactly one treasury row exists');
      assert.equal(treasury[0].txn_type, 'cash_in', 'settlement brings cash in');
      assert.equal(Number(treasury[0].amount), 100, 'the drawer rises by the counted 100.00, never the book 131.60');
      const settlement = await journalByCode(db, 'delivery_rep_settlement', saleId);
      assert.equal(settlement.get('1110')?.debit, 100, 'the cash leg is the counted cash');
      assert.equal(settlement.get('7200')?.debit, 31.6, 'the shortage is booked to 7200');
      assert.equal(settlement.get('1130')?.credit, 131.6, 'the receivable is cleared in full by cash + variance');
      assert.equal(settlement.get('7100'), undefined, 'no overage leg exists');
      const legs = await ledgerRows(db, 7);
      const net = legs
        .filter((leg) => Number(leg.reference_id) === saleId)
        .reduce((sum, leg) => sum + Number(leg.amount || 0), 0);
      assert.equal(net, 0, 'the customer ledger nets to zero after settlement');
    } finally {
      await db.destroy();
    }
  });

  // 2. Overage: counted 150.00 against a 131.60 book amount books
  // Dr 1110 150 / Cr 1130 131.60 + Cr 7100 18.40, and no 7200 leg.
  await check('D-SF-01 overage: book 131.60, counted 150.00 books Cr 7100 18.40', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, storeFleetPayload(), cashierAuth);
      const settled: any = await reps.settleOrder(saleId, cashierAuth, { countedCashAmount: 150 });
      assert.equal(settled?.ok, true, 'settleOrder succeeds with an overage');
      assert.equal(Number(settled?.variance), 18.4, 'the return reports the overage');
      const treasury = await treasuryRows(db);
      assert.equal(treasury.length, 1, 'exactly one treasury row exists');
      assert.equal(Number(treasury[0].amount), 150, 'the drawer rises by the counted 150.00');
      const settlement = await journalByCode(db, 'delivery_rep_settlement', saleId);
      assert.equal(settlement.get('1110')?.debit, 150, 'the cash leg is the counted cash');
      assert.equal(settlement.get('7100')?.credit, 18.4, 'the overage is booked to 7100');
      assert.equal(settlement.get('1130')?.credit, 131.6, 'the receivable is cleared exactly once');
      assert.equal(settlement.get('7200'), undefined, 'no shortage leg exists');
    } finally {
      await db.destroy();
    }
  });

  // 3. Exact amount: counted == book cash due posts the old legs
  // exactly (Dr 1110 131.60 / Cr 1130 131.60) with no variance leg.
  await check('D-SF-01 exact: counted == book amount posts no variance leg', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, storeFleetPayload(), cashierAuth);
      const settled: any = await reps.settleOrder(saleId, cashierAuth, { countedCashAmount: 131.6 });
      assert.equal(Number(settled?.variance), 0, 'the return reports no variance');
      const settlement = await journalByCode(db, 'delivery_rep_settlement', saleId);
      assert.equal(settlement.get('1110')?.debit, 131.6, 'the cash leg is the full book amount');
      assert.equal(settlement.get('1130')?.credit, 131.6, 'the receivable is cleared in full');
      assert.equal(settlement.get('7200'), undefined, 'no shortage leg exists');
      assert.equal(settlement.get('7100'), undefined, 'no overage leg exists');
    } finally {
      await db.destroy();
    }
  });

  // 4. Freelance shortage: goods 500 + fee 30 = 530 total, cash due
  // 500, counted 450. The fee is still relieved in full (Dr 2115
  // 30), the drawer rises by 450, and the 50 shortage goes to
  // 7200 — the fee is never eaten by the shortage.
  await check('D-SF-01 freelance shortage: counted 450 of 500 cash due books Dr 2115 30 + Dr 7200 50', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, freelancePayload(), cashierAuth);
      const settled: any = await reps.settleOrder(saleId, cashierAuth, { countedCashAmount: 450 });
      assert.equal(Number(settled?.countedCash), 450, 'the return reports the counted cash');
      assert.equal(Number(settled?.expectedCash), 500, 'the book cash due is total minus the courier fee');
      assert.equal(Number(settled?.variance), -50, 'the return reports the shortage');
      const treasury = await treasuryRows(db);
      assert.equal(Number(treasury[0].amount), 450, 'the drawer rises by the counted 450, never the book 500');
      const settlement = await journalByCode(db, 'delivery_rep_settlement', saleId);
      assert.equal(settlement.get('2115')?.debit, 30, 'the courier fee payable is relieved in full');
      assert.equal(settlement.get('1110')?.debit, 450, 'the cash leg is the counted cash');
      assert.equal(settlement.get('7200')?.debit, 50, 'the shortage is booked to 7200');
      assert.equal(settlement.get('1130')?.credit, 530, 'the receivable is cleared in full');
      assert.equal(settlement.get('7100'), undefined, 'no overage leg exists');
    } finally {
      await db.destroy();
    }
  });

  // 5. Back-compat: no counted amount supplied (older clients, the
  // driver mobile page) settles the book cash due exactly as
  // before, with no variance leg.
  await check('D-SF-01 omitted amount settles the book cash due with no variance leg', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, freelancePayload(), cashierAuth);
      const settled: any = await reps.settleOrder(saleId, cashierAuth);
      assert.equal(Number(settled?.countedCash), 500, 'the return reports the book cash due as counted');
      assert.equal(Number(settled?.variance), 0, 'the return reports no variance');
      const treasury = await treasuryRows(db);
      assert.equal(Number(treasury[0].amount), 500, 'the drawer rises by total minus the courier fee');
      const settlement = await journalByCode(db, 'delivery_rep_settlement', saleId);
      assert.equal(settlement.get('1110')?.debit, 500, 'the cash is counted once, at settlement');
      assert.equal(settlement.get('2115')?.debit, 30, 'the courier fee payable is relieved');
      assert.equal(settlement.get('1130')?.credit, 530, 'the receivable is cleared in full');
      assert.equal(settlement.get('7200'), undefined, 'no shortage leg exists');
      assert.equal(settlement.get('7100'), undefined, 'no overage leg exists');
    } finally {
      await db.destroy();
    }
  });

  // 6. Zero counted: the rep hands over nothing. No treasury row
  // at all, and the whole receivable is a shortage (Dr 7200
  // 131.60 / Cr 1130 131.60) with no cash leg.
  await check('D-SF-01 zero counted books the whole receivable as a 7200 shortage, no treasury row', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, storeFleetPayload(), cashierAuth);
      const settled: any = await reps.settleOrder(saleId, cashierAuth, { countedCashAmount: 0 });
      assert.equal(Number(settled?.variance), -131.6, 'the return reports the full shortage');
      assert.deepEqual(await treasuryRows(db), [], 'no treasury row exists: no cash changed hands');
      const settlement = await journalByCode(db, 'delivery_rep_settlement', saleId);
      assert.equal(settlement.get('7200')?.debit, 131.6, 'the whole receivable is a shortage');
      assert.equal(settlement.get('1130')?.credit, 131.6, 'the receivable is cleared in full');
      assert.equal(settlement.get('1110'), undefined, 'no cash leg exists');
    } finally {
      await db.destroy();
    }
  });

  // 7. Validation: a negative counted amount fails closed with the
  // specific code, and the order stays unsettled.
  await check('D-SF-01 negative counted cash fails closed with SETTLEMENT_AMOUNT_INVALID', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedShift(db, 1, 2);
      const { sales, reps } = buildServices(db);
      const saleId = await createAndGetId(sales, storeFleetPayload(), cashierAuth);
      await assert.rejects(
        reps.settleOrder(saleId, cashierAuth, { countedCashAmount: -5 }),
        (err: any) => err && err.code === 'SETTLEMENT_AMOUNT_INVALID',
      );
      const row = await saleFullRow(db, saleId);
      assert.notEqual(row.delivery_status, 'settled', 'the failed settle leaves the order unsettled');
    } finally {
      await db.destroy();
    }
  });

  // 8. A counted amount on a prepaid (non-COD) delivery has no
  // cash to settle and fails closed with the specific code; the
  // order stays unsettled.
  await check(
    'D-SF-01 counted cash on a prepaid delivery fails closed with DELIVERY_SETTLEMENT_COUNTED_CASH_NOT_APPLICABLE',
    async () => {
      const { pg, db } = await makeDb();
      try {
        await seedFoundation(db);
        await seedShift(db, 1, 2);
        const { sales, reps } = buildServices(db);
        const saleId = await createAndGetId(
          sales,
          freelancePayload({ collectionStatus: 'prepaid_online' }),
          cashierAuth,
        );
        const before = await saleFullRow(db, saleId);
        assert.equal(before.collection_status, 'prepaid_online', 'the explicit prepaid status is kept');
        await assert.rejects(
          reps.settleOrder(saleId, cashierAuth, { countedCashAmount: 100 }),
          (err: any) => err && err.code === 'DELIVERY_SETTLEMENT_COUNTED_CASH_NOT_APPLICABLE',
        );
        const row = await saleFullRow(db, saleId);
        assert.notEqual(row.delivery_status, 'settled', 'the failed settle leaves the order unsettled');
      } finally {
        await db.destroy();
      }
    },
  );

  if (failures.length) throw new Error(`${failures.length} D-SF-01 case(s) failed: ${failures.join(', ')}`);
  console.log('D-SF-01 single-settle counted-cash tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
