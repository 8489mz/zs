/*
 * F7 — POS-to-trip attribution (trial problems 8 and 9, 2026-11-21,
 * test10k): POS sales were NOT linked to the van trip or the van
 * warehouse. Trip #7 showed field sales 0.00 / collected 0.00
 * despite 931.00 of rep sales that day, and van-warehouse-filtered
 * reports showed 0.00.
 *
 * THE GAP: the portal field-sale path inserts sales with
 * van_trip_id + delivery_rep_id (+ sale_origin 'van_sale'), but the
 * generic createSale path stamped only delivery_rep_id — and only
 * from an explicit payload.deliveryRepId (delivery/courier sales).
 * An ordinary POS counter sale by a rep therefore posted with both
 * columns NULL, and the trip's stored counters (sales_amount /
 * cash_collected / credit_sales / total_instapay_sales) were never
 * moved by a generic sale, so the trip still read 0.00.
 *
 * THE RULE (F7):
 * - createSale resolves, BEFORE the transaction opens, the acting
 *   user's linked delivery-representatives row (the same
 *   phone/username link the F1a rep-discount cap uses) and that
 *   rep's ACTIVE trip (van_sales_trips status 'open', latest id),
 *   or — for a delivery — the explicit payload.deliveryRepId's
 *   active trip. The resolution is best-effort: any failure leaves
 *   the sale unattributed instead of failing it.
 * - At insert time the trip row is locked and re-checked: only a
 *   still-OPEN trip accepts the stamp (a trip settled between
 *   resolution and insert receives neither the sale nor its
 *   counters). The sale then stores van_trip_id + delivery_rep_id,
 *   and the trip counters move by the same tripSaleContribution
 *   the field flow uses at creation — so the edit/cancel paths,
 *   which already reverse a sale's contribution from its stored
 *   van_trip_id, stay exactly balanced.
 * - Ordinary retail counter sales (no rep link, or no active trip)
 *   store NULL for both columns — a trip is never fabricated.
 *
 * WHAT THIS PINS, driving the REAL SalesWriteService.createSale
 * on PGlite (fresh database per case):
 * - (a) a POS counter sale by a rep with an active trip stores
 *   that trip's van_trip_id and the rep's delivery_rep_id, and
 *   the trip counters move (sales_amount + cash_collected +=
 *   total for a cash sale);
 * - (b) a POS counter sale by an ordinary cashier (no rep link)
 *   stores NULL for both, and the trip counters do not move;
 * - (c) a POS delivery sale with an explicit payload.deliveryRepId
 *   keeps its existing delivery_rep_id AND gains the rep's active
 *   trip's van_trip_id, with the counters moved;
 * - (d) a POS counter sale by a rep whose trip is already settled
 *   stores NULL for both — no attribution to a closed trip — and
 *   the sale still posts.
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
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';
const MANAGER_PIN = '1234';
const SHIFT_OPENED_AT = '2026-01-01T00:00:00.000Z';
const REP_PHONE = '01000000001';
const REP_ID = 7;
const TRIP_ID = 70;

const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['sales', 'canEditPrice'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const cashierAuth: AuthContext = {
  userId: 2,
  sessionId: 'spec-a',
  username: 'cashier-a',
  role: 'cashier',
  permissions: ['sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const repAuth: AuthContext = {
  userId: 4,
  sessionId: 'spec-rep',
  username: 'rep-user',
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
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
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
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT false, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW(), import_receipt_id bigint);
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text DEFAULT 'EGP', type text DEFAULT 'percentage', default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric DEFAULT 0, location_id integer, supplier_name text, status text DEFAULT 'active', notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigint PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, received_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, rep_type text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW(), branch_id bigint, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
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
    .values({ id: 4, tenant_id: TENANT, username: 'rep-user', phone: REP_PHONE, role: 'cashier', is_active: true })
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
}

async function seedRepAndTrip(db: Kysely<Database>, tripStatus: string): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: REP_ID,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep Seven',
      phone: REP_PHONE,
      rep_type: 'van',
      is_van_rep: true,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: TRIP_ID,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: REP_ID,
      status: tripStatus,
      settlement_status: tripStatus === 'open' ? 'open' : 'settled',
      loaded_amount: 0,
      sales_amount: 0,
      cash_collected: 0,
      credit_sales: 0,
      total_instapay_sales: 0,
      returns_amount: 0,
      variance: 0,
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
  return { sales, drawer, posting };
}

function posPayload(total: number): any {
  return {
    items: [{ productId: 101, qty: 1, price: total, priceType: 'retail', unitMultiplier: 1 }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    payments: [{ paymentChannel: 'cash', amount: total }],
    tenderedAmount: total,
    branchId: 1,
    locationId: 10,
    source: 'pos',
  };
}

function deliveryPayload(total: number): any {
  return {
    items: [{ productId: 101, qty: 1, price: total, priceType: 'retail', unitMultiplier: 1 }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'cash',
    payments: [{ paymentChannel: 'cash', amount: total }],
    tenderedAmount: total,
    branchId: 1,
    locationId: 10,
    source: 'pos',
    orderType: 'delivery',
    deliveryRepId: REP_ID,
    collectionStatus: 'prepaid_by_rep',
  };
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

async function readSale(db: Kysely<Database>, saleId: number): Promise<any> {
  return (db as any)
    .selectFrom('sales')
    .select(['van_trip_id', 'delivery_rep_id', 'total', 'paid_amount', 'collection_status'])
    .where('id', '=', saleId)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow();
}

async function journalDebitForAccount(db: Kysely<Database>, accountId: number): Promise<number> {
  const rows = await (db as any)
    .selectFrom('journal_entry_lines')
    .select(['debit'])
    .where('tenant_id', '=', TENANT)
    .where('account_id', '=', accountId)
    .execute();
  return rows.reduce((sum: number, r: any) => sum + Number(r.debit || 0), 0);
}

async function treasuryCount(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any)
    .selectFrom('treasury_transactions')
    .select(['id'])
    .where('tenant_id', '=', TENANT)
    .execute();
  return rows.length;
}

async function readTrip(db: Kysely<Database>): Promise<any> {
  return (db as any)
    .selectFrom('van_sales_trips')
    .select(['sales_amount', 'cash_collected', 'credit_sales', 'total_instapay_sales'])
    .where('id', '=', TRIP_ID)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow();
}

async function main(): Promise<void> {
  // (a) POS counter sale by a rep with an active trip: the sale
  // stores the trip + the rep, and the trip counters move.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRepAndTrip(db, 'open');
      await seedShift(db, 1, 4);
      const { sales, drawer } = buildServices(db);
      const saleId = await createAndGetId(sales, posPayload(100), repAuth);
      const sale = await readSale(db, saleId);
      assert.equal(Number(sale.van_trip_id), TRIP_ID, 'the rep counter sale stores the active trip id');
      assert.equal(Number(sale.delivery_rep_id), REP_ID, 'the rep counter sale stores the rep id');
      assert.equal(
        sale.collection_status,
        'prepaid_by_rep',
        'van-trip POS cash sale stays in rep custody until settlement',
      );
      assert.equal(await treasuryCount(db), 0, 'van-trip POS cash sale must not write immediate drawer treasury row');
      assert.equal(
        await journalDebitForAccount(db, 1110),
        0,
        'van-trip POS cash sale must not debit 1110 before settlement',
      );
      assert.equal(
        await journalDebitForAccount(db, 1130),
        100,
        'van-trip POS cash sale debits 1130 rep custody until settlement',
      );
      assert.equal(
        await drawer.computeShiftExpectedCash(1, repAuth),
        0,
        'shift expected cash excludes unsettled van-trip POS cash sale to prevent double-counting at trip settlement',
      );
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 100, 'the trip sales_amount moves by the sale total');
      assert.equal(Number(trip.cash_collected), 100, 'the trip cash_collected moves by the cash total');
      assert.equal(Number(trip.credit_sales), 0, 'no credit leg on a cash sale');
    } finally {
      await db.destroy();
    }
    console.log('  (a) rep POS counter sale attributes trip + rep and moves counters passed');
  }

  // (b) POS counter sale by an ordinary cashier: NULL for both,
  // and the trip counters do not move even though an open trip
  // exists for another rep.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRepAndTrip(db, 'open');
      await seedShift(db, 1, 2);
      const { sales, drawer } = buildServices(db);
      const saleId = await createAndGetId(sales, posPayload(100), cashierAuth);
      const sale = await readSale(db, saleId);
      assert.equal(sale.van_trip_id, null, 'an ordinary cashier sale stores no trip');
      assert.equal(sale.delivery_rep_id, null, 'an ordinary cashier sale stores no rep');
      assert.equal(await treasuryCount(db), 1, 'ordinary cashier POS cash sale writes 1 treasury row');
      assert.equal(await journalDebitForAccount(db, 1110), 100, 'ordinary cashier POS cash sale debits 1110 directly');
      assert.equal(await drawer.computeShiftExpectedCash(1, cashierAuth), 100, 'ordinary cashier shift expects 100');
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 0, 'the trip sales_amount stays 0');
      assert.equal(Number(trip.cash_collected), 0, 'the trip cash_collected stays 0');
    } finally {
      await db.destroy();
    }
    console.log('  (b) ordinary cashier POS counter sale stores NULLs passed');
  }

  // (c) POS delivery sale with an explicit payload.deliveryRepId:
  // the existing delivery_rep_id is kept, and the rep's active
  // trip is stamped too, with the counters moved.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRepAndTrip(db, 'open');
      await seedShift(db, 1, 1);
      const { sales } = buildServices(db);
      const saleId = await createAndGetId(sales, deliveryPayload(100), adminAuth);
      const sale = await readSale(db, saleId);
      assert.equal(Number(sale.delivery_rep_id), REP_ID, 'the delivery sale keeps its explicit rep');
      assert.equal(Number(sale.van_trip_id), TRIP_ID, 'the delivery sale gains the rep active trip');
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 100, 'the trip sales_amount moves by the delivery total');
      assert.equal(Number(trip.cash_collected), 100, 'the trip cash_collected moves by the delivery cash');
    } finally {
      await db.destroy();
    }
    console.log('  (c) delivery sale keeps its rep and gains the trip passed');
  }

  // (d) POS counter sale by a rep whose trip is already settled:
  // NULL for both — no attribution to a closed trip — and the
  // sale still posts.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRepAndTrip(db, 'settled');
      await seedShift(db, 1, 4);
      const { sales } = buildServices(db);
      const saleId = await createAndGetId(sales, posPayload(100), repAuth);
      const sale = await readSale(db, saleId);
      assert.equal(sale.van_trip_id, null, 'a settled trip receives no new sale');
      assert.equal(sale.delivery_rep_id, null, 'a settled trip receives no rep stamp');
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 0, 'the settled trip counters do not move');
      assert.equal(Number(trip.cash_collected), 0, 'the settled trip cash does not move');
    } finally {
      await db.destroy();
    }
    console.log('  (d) rep sale on a settled trip stores NULLs passed');
  }

  // (e) Wave 1 Fix #1: cancelling an unsettled open-trip rep POS cash sale
  // writes 0 drawer cash-out rows and leaves shift expected cash at 0.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedRepAndTrip(db, 'open');
      await seedShift(db, 1, 4);
      const { sales, drawer } = buildServices(db);
      const saleId = await createAndGetId(sales, posPayload(100), repAuth);
      await sales.cancelSale(saleId, 'cancelled before trip settle', MANAGER_PIN, adminAuth);
      assert.equal(
        await treasuryCount(db),
        0,
        'cancelling unsettled open-trip rep cash sale writes no drawer cash-out',
      );
      assert.equal(await drawer.computeShiftExpectedCash(1, repAuth), 0, 'shift expected cash stays 0 after cancel');
      const trip = await readTrip(db);
      assert.equal(Number(trip.sales_amount), 0, 'trip sales_amount reversed to 0');
      assert.equal(Number(trip.cash_collected), 0, 'trip cash_collected reversed to 0');
    } finally {
      await db.destroy();
    }
    console.log('  (e) cancel unsettled open-trip rep POS cash sale writes 0 drawer cash-out passed');
  }

  console.log('POS sale trip attribution tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
