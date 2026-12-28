/*
 * INV-VAN-BOGO-ENTITLEMENT-SETTLED-LOCK
 * Package 2 slice B: BOGO bonus entitlement (P0-08), settled-trip
 * invoice lock (P0-09/P1-12), atomic trip expenses (P1-36).
 *
 * P0-08: the van bonus gate used to check only that SOME active BOGO
 * existed (or a supervisor PIN), never the entitled quantity, and
 * the FMCG engine trusted the client isBonus flag, so an unflagged
 * zero-price line counted as paid qty. Now: entitlement per product
 * is max over active 100%-discount BOGO offers of
 * floor(truePaidQty / buyQty) * getQty minus free units already
 * granted inside an averaged paid line (truePaidQty excludes those
 * inside units too); bonus beyond entitlement refuses 403
 * BONUS_EXCEEDS_BOGO_ENTITLEMENT unless a supervisor PIN approved
 * it; no active BOGO keeps BONUS_REQUIRES_BOGO_PROMOTION. A
 * zero-price FMCG cart line is bonus, flag or not.
 *
 * P0-09/P1-12: edit / cancel / payment-adjustment of a sale whose
 * van trip is settled refuse 409 VAN_TRIP_SETTLED_INVOICE_LOCKED on
 * the locked trip row, regardless of the prospective
 * delivery_status='settled' stamp (historical settled sales are
 * unstamped — the seeded shape here). Open-trip cancel still works
 * and reverses the trip counters.
 *
 * P1-36: recordTripExpense locks the trip row FOR UPDATE inside a
 * transaction and re-checks status='open' before inserting, so an
 * expense cannot land on a just-settled trip; governance caps and
 * the suspicion event on rejection are unchanged.
 *
 * HARNESS: real VanSalesService + real SalesWriteService + real
 * AccountingPostingService on PGlite (merged van-cash-paid-amount /
 * sale-edit-van-trip-open foundations; resolveSystemAuthContext
 * shadowed and the fraud radar stubbed, verifySupervisorPin stubbed
 * approved — the users DDL has no PIN columns for the real one).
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
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { evaluateFmcgCartPromotions, type FmcgPromotion } from '../../src/modules/delivery-reps/fmcg-promotions.engine';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';
const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['sales', 'canEditPrice'],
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
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric(14, 3), credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, bonus_enabled boolean NOT NULL DEFAULT false, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE inventory_batches (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT now());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz, sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text, pager_number text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code text, client_tx_id text, gps_missing_reason text, received_at timestamptz);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, terminal_code text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), closed_at timestamptz);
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
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), cancelled_at timestamptz, branch_id bigint, location_id bigint, amount numeric, title text, note text);
    CREATE TABLE held_sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, price_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, collection_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT false, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, expense_type text, amount numeric, notes text, receipt_photo_url text, created_by_user_id bigint, created_at timestamptz DEFAULT NOW());
`);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  // Week-1 feature lock defaults off; this spec drives the gated path, so enable explicitly.
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'vanPreSalesEnabled', value: 'true' }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'vanBogoEnabled', value: 'true' }).execute();
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'vanAutoCommissionEnabled', value: 'true' })
    .execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'managerPin', value: '"1234"' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  for (const [id, code] of [
    [1110, '1110'],
    [1120, '1120'],
    [1130, '1130'],
    [1140, '1140'],
    [2120, '2120'],
    [4100, '4100'],
    [4300, '4300'],
    [5100, '5100'],
  ] as Array<[number, string]>) {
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
    .insertInto('stock_locations')
    .values({
      id: 20,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Van',
      location_type: 'van',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep 1', van_location_id: 20, is_van_rep: true })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: 1,
      van_location_id: 20,
      status: 'open',
      settlement_status: 'open',
      loaded_amount: 0,
      sales_amount: 0,
      cash_collected: 0,
      credit_sales: 0,
      total_instapay_sales: 0,
      returns_amount: 0,
      variance: 0,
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
      bonus_enabled: true,
      item_type: 'product',
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 101, branch_id: 1, location_id: 10, qty: 100 })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 101, branch_id: 1, location_id: 20, qty: 100 })
    .execute();
}

async function seedBogo(db: Kysely<Database>, discountPercent = 100): Promise<void> {
  await (db as any)
    .insertInto('product_offers')
    .values({
      product_id: 101,
      offer_type: 'bogo',
      value: discountPercent,
      min_qty: 1,
      bogo_buy_qty: 2,
      bogo_get_qty: 1,
      bogo_discount_percent: discountPercent,
      tenant_id: TENANT,
      is_active: true,
    })
    .execute();
}

const suspicionEvents: any[] = [];

function buildVanService(db: Kysely<Database>): VanSalesService {
  const posting = new AccountingPostingService({
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as never);
  const fraudStub = {
    recordSuspicionEvent: async (params: any) => {
      suspicionEvents.push(params);
    },
    getSummary: async () => ({}),
    getEvents: async () => [],
  };
  const service = new VanSalesService(
    db,
    {} as never,
    {} as never,
    posting as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fraudStub as never,
  );
  (service as any).resolveSystemAuthContext = async () => ({
    userId: 1,
    sessionId: 'spec',
    username: 'spec',
    role: 'admin',
    permissions: ['accounting'],
    tenantId: TENANT,
    accountId: ACCOUNT,
  });
  (service as any).verifySupervisorPin = async () => ({
    approved: true,
    supervisorId: 2,
    supervisorName: 'Supervisor',
  });
  return service;
}

function buildSalesService(db: Kysely<Database>): SalesWriteService {
  const posting = new AccountingPostingService({
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as never);
  const authz = new SalesAuthorizationService(db);
  const finance = new SalesFinanceService(db);
  const query = new SalesQueryService(db, authz);
  const planFeatures = {
    hasFeature: (_p: unknown, _e: unknown, feature: string) => feature === 'pos',
    hasFeatureForAuth: (_auth: any, feature: string) => feature === 'pos',
  };
  const drawer = new CashDrawerService(db, new TransactionHelper(), posting);
  return new SalesWriteService(
    db,
    new TransactionHelper(),
    new AuditService(db),
    authz,
    finance,
    query,
    posting,
    new IdempotencyService(db),
    planFeatures as never,
    {} as never,
    undefined,
    undefined,
    drawer,
  );
}

async function expectCode(promise: Promise<unknown>, code: string, status: number): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    assert.equal(err?.statusCode, status, `expected HTTP ${status}, got ${err?.statusCode}`);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function countRows(db: Kysely<Database>, table: string): Promise<number> {
  const row: any = await (db as any)
    .selectFrom(table)
    .select(sql`count(*)`.as('c'))
    .executeTakeFirst();
  return Number(row?.c || 0);
}

async function vanStockQty(db: Kysely<Database>): Promise<number> {
  const row: any = await (db as any)
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('product_id', '=', 101)
    .where('location_id', '=', 20)
    .executeTakeFirst();
  return Number(row?.qty || 0);
}

async function readTrip(db: Kysely<Database>): Promise<any> {
  return (db as any).selectFrom('van_sales_trips').selectAll().where('id', '=', 1).executeTakeFirst();
}

function fieldSale(
  service: VanSalesService,
  items: any[],
  paidAmount: number,
  extra: Record<string, unknown> = {},
): Promise<any> {
  return service.executeFieldSale(1, TENANT, ACCOUNT, {
    tripId: 1,
    paymentMethod: 'cash',
    paidAmount,
    items,
    ...extra,
  } as never);
}

async function main(): Promise<void> {
  // 1. P0-08 within entitlement: buy-2-get-1, paid 2 at full price
  // (below the 3-cycle, so no averaged discount) + bonus 1 posts.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db);
      const service = buildVanService(db);
      const res = await fieldSale(
        service,
        [
          { productId: 101, qty: 2 },
          { productId: 101, qty: 1, isBonus: true },
        ],
        200,
      );
      assert.equal(res.total, 200, 'paid 2 x 100 + bonus 1 x 0');
      const items: any[] = await (db as any)
        .selectFrom('sale_items')
        .selectAll()
        .where('sale_id', '=', res.saleId)
        .execute();
      assert.equal(items.length, 2, 'paid line + bonus line');
      const bonus = items.find((i: any) => i.is_bonus);
      assert.ok(bonus, 'bonus line must be stored as bonus');
      assert.equal(Number(bonus.qty), 1);
      assert.equal(Number(bonus.unit_price), 0);
      assert.equal(await vanStockQty(db), 97, 'van stock deducts paid + bonus units');
    } finally {
      await db.destroy();
    }
    console.log('  P0-08 bonus within entitlement posts passed');
  }

  // 1b. Per-item bonus permission: the same entitled bonus refuses
  // when the admin dashboard toggle is off for the item — the flag
  // is permission, the BOGO entitlement alone never posts a bonus.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db);
      await (db as any).updateTable('products').set({ bonus_enabled: false }).where('id', '=', 101).execute();
      const service = buildVanService(db);
      await expectCode(
        fieldSale(
          service,
          [
            { productId: 101, qty: 2 },
            { productId: 101, qty: 1, isBonus: true },
          ],
          200,
        ),
        'BONUS_NOT_ENABLED_FOR_ITEM',
        403,
      );
      assert.equal(await countRows(db, 'sales'), 0, 'disabled-item bonus must write no sale');
      assert.equal(await vanStockQty(db), 100, 'disabled-item bonus must not deduct van stock');
    } finally {
      await db.destroy();
    }
    console.log('  bonus on non-enabled item refused passed');
  }

  // 2. P0-08 beyond entitlement: paid 2 + bonus 2 refuses, nothing
  // written, van stock untouched (transaction rolled back).
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db);
      const service = buildVanService(db);
      await expectCode(
        fieldSale(
          service,
          [
            { productId: 101, qty: 2 },
            { productId: 101, qty: 2, isBonus: true },
          ],
          200,
        ),
        'BONUS_EXCEEDS_BOGO_ENTITLEMENT',
        403,
      );
      assert.equal(await countRows(db, 'sales'), 0, 'refused bonus must write no sale');
      assert.equal(await vanStockQty(db), 100, 'refused bonus must not deduct van stock');
    } finally {
      await db.destroy();
    }
    console.log('  P0-08 bonus beyond entitlement refused passed');
  }

  // 3. P0-08 no paid qty: bonus-only under an active BOGO refuses
  // (entitlement 0); bonus with no BOGO at all keeps the old code.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db);
      const service = buildVanService(db);
      await expectCode(
        fieldSale(service, [{ productId: 101, qty: 1, isBonus: true }], 0),
        'BONUS_EXCEEDS_BOGO_ENTITLEMENT',
        403,
      );
      assert.equal(await countRows(db, 'sales'), 0);
    } finally {
      await db.destroy();
    }
    const second = await makeDb();
    try {
      await seedFoundation(second.db);
      const service = buildVanService(second.db);
      await expectCode(
        fieldSale(service, [{ productId: 101, qty: 1, isBonus: true }], 0),
        'BONUS_REQUIRES_BOGO_PROMOTION',
        403,
      );
      assert.equal(await countRows(second.db, 'sales'), 0);
    } finally {
      await second.db.destroy();
    }
    console.log('  P0-08 bonus with no paid qty refused passed');
  }

  // 4. P0-08 double-dip: paid 3 is BOGO-averaged (1 free inside,
  // priced 200/3), so a separate bonus line refuses.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db);
      const service = buildVanService(db);
      await expectCode(
        fieldSale(
          service,
          [
            { productId: 101, qty: 3 },
            { productId: 101, qty: 1, isBonus: true },
          ],
          200,
        ),
        'BONUS_EXCEEDS_BOGO_ENTITLEMENT',
        403,
      );
      assert.equal(await countRows(db, 'sales'), 0);
      assert.equal(await vanStockQty(db), 100);
    } finally {
      await db.destroy();
    }
    console.log('  P0-08 averaged paid line + bonus double-dip refused passed');
  }

  // 5. P0-08 averaged with remaining entitlement: paid 8 (2 free
  // inside, true paid 6, entitlement 3) + bonus 1 posts at 600
  // (9 units, 6 paid — the cycle formula's own result).
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db);
      const service = buildVanService(db);
      const res = await fieldSale(
        service,
        [
          { productId: 101, qty: 8 },
          { productId: 101, qty: 1, isBonus: true },
        ],
        600,
      );
      assert.equal(res.total, 600, 'paid 8 averaged to 75 + bonus 1 x 0');
      assert.equal(await vanStockQty(db), 91, 'van stock deducts 8 + 1 units');
    } finally {
      await db.destroy();
    }
    console.log('  P0-08 averaged paid line + remaining-entitlement bonus posts passed');
  }

  // 6. P0-08 partial-discount BOGO never entitles a fully-free
  // bonus line; supervisor PIN still bypasses the gate entirely.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      await seedBogo(db, 50);
      const service = buildVanService(db);
      await expectCode(
        fieldSale(
          service,
          [
            { productId: 101, qty: 2 },
            { productId: 101, qty: 1, isBonus: true },
          ],
          200,
        ),
        'BONUS_EXCEEDS_BOGO_ENTITLEMENT',
        403,
      );
      assert.equal(await countRows(db, 'sales'), 0);
    } finally {
      await db.destroy();
    }
    const second = await makeDb();
    try {
      await seedFoundation(second.db);
      await seedBogo(second.db);
      const service = buildVanService(second.db);
      await expectCode(
        fieldSale(
          service,
          [
            { productId: 101, qty: 2 },
            { productId: 101, qty: 5, isBonus: true },
          ],
          200,
          { supervisorOverridePin: '9999' },
        ),
        'BONUS_EXCEEDS_BOGO_ENTITLEMENT',
        403,
      );
      assert.equal(await countRows(second.db, 'sales'), 0, 'a PIN never overrides the BOGO entitlement');
    } finally {
      await second.db.destroy();
    }
    console.log('  P0-08 partial BOGO refused, PIN does not bypass passed');
  }

  // 7. P0-08 FMCG engine: an unflagged zero-price line is bonus,
  // never paid qty (no bonus on bonus), while real paid qty still
  // earns the reward exactly once.
  {
    const promos: FmcgPromotion[] = [
      {
        id: 1,
        name: 'Buy 2 get 1 free',
        code: 'B2G1',
        promoType: 'mix_and_match',
        applyType: 'free_bonus',
        buyConditions: [{ productId: 10, minQty: 2 }],
        reward: { bonusProductId: 30, bonusQty: 1 },
        isActive: true,
        maxApplicationsPerOrder: 5,
      },
    ];
    const unflaggedZeroOnly = evaluateFmcgCartPromotions({
      cartItems: [{ productId: 10, qty: 2, unitPrice: 0 }],
      activePromotions: promos,
    });
    assert.equal(unflaggedZeroOnly.appliedPromotions.length, 0, 'zero-price line alone earns nothing');
    assert.equal(unflaggedZeroOnly.bonusItemsToAdd.length, 0);
    const paidPlusZero = evaluateFmcgCartPromotions({
      cartItems: [
        { productId: 10, qty: 2, unitPrice: 100 },
        { productId: 10, qty: 2, unitPrice: 0 },
      ],
      activePromotions: promos,
    });
    assert.equal(paidPlusZero.appliedPromotions.length, 1, 'paid 2 earns the reward');
    assert.equal(paidPlusZero.appliedPromotions[0].applicationsCount, 1, 'zero-price qty must not double applications');
    assert.equal(paidPlusZero.bonusItemsToAdd[0].qty, 1);
    console.log('  P0-08 FMCG zero-price line not counted as paid passed');
  }

  // 8. P0-09/P1-12: a real field sale whose trip is then settled
  // (sale itself unstamped: delivery_status stays null, the
  // historical shape) refuses edit, cancel and payment-adjustment
  // with 409 and mutates nothing.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const van = buildVanService(db);
      const res = await fieldSale(van, [{ productId: 101, qty: 2 }], 200);
      const saleId = Number(res.saleId);
      const saleBefore: any = await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', saleId)
        .executeTakeFirst();
      assert.equal(saleBefore.delivery_status ?? null, null, 'field sale carries no settled stamp');
      await (db as any)
        .updateTable('van_sales_trips')
        .set({ status: 'settled', settlement_status: 'settled' })
        .where('id', '=', 1)
        .execute();
      const tripBefore = await readTrip(db);
      const sales = buildSalesService(db);
      await expectCode(
        sales.updateSale(
          saleId,
          {
            paymentType: 'cash',
            paymentChannel: 'cash',
            discount: 0,
            note: '',
            editReason: 'تصحيح',
            managerPin: '1234',
            storeCreditUsed: 0,
            taxRate: 0,
            pricesIncludeTax: false,
            branchId: 1,
            locationId: 10,
            items: [{ productId: 101, qty: 3, unitName: 'قطعة', unitMultiplier: 1, price: 100, priceType: 'retail' }],
          } as never,
          adminAuth,
        ),
        'VAN_TRIP_SETTLED_INVOICE_LOCKED',
        409,
      );
      await expectCode(sales.cancelSale(saleId, 'إلغاء', '1234', adminAuth), 'VAN_TRIP_SETTLED_INVOICE_LOCKED', 409);
      await expectCode(
        sales.adjustSalePayments(
          saleId,
          {
            payments: [{ paymentChannel: 'cash', amount: 200 }],
            reason: 'تصحيح دفعات',
            managerPin: '1234',
          } as never,
          adminAuth,
        ),
        'VAN_TRIP_SETTLED_INVOICE_LOCKED',
        409,
      );
      const saleAfter: any = await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', saleId)
        .executeTakeFirst();
      assert.equal(saleAfter.status, 'posted', 'settled-trip sale stays posted');
      assert.equal(Number(saleAfter.total), 200, 'settled-trip sale total unchanged');
      const tripAfter = await readTrip(db);
      assert.equal(Number(tripAfter.sales_amount), Number(tripBefore.sales_amount), 'trip counters unchanged');
      assert.equal(Number(tripAfter.cash_collected), Number(tripBefore.cash_collected), 'trip cash counter unchanged');
    } finally {
      await db.destroy();
    }
    console.log('  P0-09 settled-trip edit/cancel/payment-adjust refused (unstamped) passed');
  }

  // 9. P0-09 regression: cancelling a field sale on an OPEN trip
  // still works and reverses the trip counters to zero.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const van = buildVanService(db);
      const res = await fieldSale(van, [{ productId: 101, qty: 2 }], 200);
      const saleId = Number(res.saleId);
      const tripBefore = await readTrip(db);
      assert.equal(Number(tripBefore.sales_amount), 200, 'field sale raised sales_amount');
      assert.equal(Number(tripBefore.cash_collected), 200, 'field sale raised cash_collected');
      const sales = buildSalesService(db);
      const cancelled: any = await sales.cancelSale(saleId, 'إلغاء', '1234', adminAuth);
      assert.equal(cancelled.ok, true, 'open-trip cancel succeeds');
      const saleAfter: any = await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('id', '=', saleId)
        .executeTakeFirst();
      assert.equal(saleAfter.status, 'cancelled');
      const tripAfter = await readTrip(db);
      assert.equal(Number(tripAfter.sales_amount), 0, 'cancel reverses sales_amount');
      assert.equal(Number(tripAfter.cash_collected), 0, 'cancel reverses cash_collected');
    } finally {
      await db.destroy();
    }
    console.log('  P0-09 open-trip cancel with counter reversal passed');
  }

  // 10. P1-36: expense on an open trip records; on a settled trip
  // refuses and writes nothing; a governance rejection still
  // records its suspicion event and writes no expense.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const van = buildVanService(db);
      const recorded: any = await van.recordTripExpense(1, TENANT, ACCOUNT, {
        clientTxId: 'p7-van-pack2-bogo-settled-l-1',
        tripId: 1,
        expenseType: 'fuel',
        amount: 50,
        notes: 'بنزين',
      });
      assert.equal(recorded.ok, true, 'open-trip expense records');
      assert.equal(recorded.totalTripExpenses, 50);
      assert.equal(await countRows(db, 'van_trip_expenses'), 1);

      // Owner 2026-12-24: no supervisor PIN for any expense — a
      // non-routine meals expense with a description records.
      const meals: any = await van.recordTripExpense(1, TENANT, ACCOUNT, {
        clientTxId: 'p7-van-pack2-bogo-settled-l-2',
        tripId: 1,
        expenseType: 'meals',
        amount: 50,
        notes: 'أكل',
      });
      assert.equal(meals.ok, true, 'non-routine expense records without a PIN');
      assert.equal(await countRows(db, 'van_trip_expenses'), 2);

      suspicionEvents.length = 0;
      await expectCode(
        van.recordTripExpense(1, TENANT, ACCOUNT, {
          clientTxId: 'p7-van-pack2-bogo-settled-l-2b',
          tripId: 1,
          expenseType: 'meals',
          amount: 50,
          notes: ' ',
        }),
        'EXPENSE_NOTES_REQUIRED',
        400,
      );
      assert.equal(await countRows(db, 'van_trip_expenses'), 2, 'governance rejection writes no expense');
      assert.equal(suspicionEvents.length, 1, 'governance rejection still records the suspicion event');

      await (db as any)
        .updateTable('van_sales_trips')
        .set({ status: 'settled', settlement_status: 'settled' })
        .where('id', '=', 1)
        .execute();
      await expectCode(
        van.recordTripExpense(1, TENANT, ACCOUNT, {
          clientTxId: 'p7-van-pack2-bogo-settled-l-3',
          tripId: 1,
          expenseType: 'fuel',
          amount: 50,
          notes: 'بنزين',
        }),
        'INVALID_TRIP',
        400,
      );
      assert.equal(await countRows(db, 'van_trip_expenses'), 2, 'settled-trip expense writes nothing');
    } finally {
      await db.destroy();
    }
    console.log('  P1-36 open expense records, settled refused, governance intact passed');
  }

  console.log('van-pack2-bogo-settled-lock: OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
