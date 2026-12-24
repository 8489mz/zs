/*
 * Priority 4B-2 — Multi-Channel Economic & Accounting Parity Matrix (Tier 1).
 *
 * Drives the REAL production backend services on PGlite (zero mocks on pricing,
 * stock ledger, or double-entry posting):
 *   - POS Online (`SalesService.createSale`)
 *   - Van Sales (`VanSalesService.executeFieldSale` + `submitFieldReturn` / `approveFieldReturn`)
 *   - Storefront (`StorefrontService.convertToSale` -> `SalesService.createSale`)
 *   - Returns (`ReturnsService.createReturn` + `VanSalesService.approveFieldReturn`)
 *   - Double-Entry GL (`AccountingPostingService`)
 *
 * Verifies exact economic parity (0 drift) across all channels for the same
 * commercial scenario while honoring genuine channel settlement semantics:
 *   - POS cash -> GL 1110 + treasury_transactions (stock from branch warehouse)
 *   - Van cash -> GL 1130 rep custody (partner_type='none', 0 treasury_transactions until settlement; stock from van location)
 *   - Storefront paid card -> GL 1120 Bank; Storefront COD -> GL 1130 customer receivable (stock from branch warehouse)
 *
 * Scenarios pinned:
 *   1. 3-Channel Tax-Exempt Full Settlement Parity (POS Cash vs Van Cash vs Storefront Card Prepaid):
 *      exact equality on Cr 4100 (300), Dr 4300 (30), Net Revenue (270), Cr 2120 VAT (0),
 *      Dr 5100 COGS = Cr 1140 Inventory = 120 (3 x 40 WAC), stock_movements (-3 @ 40),
 *      total settlement leg (270), and balanced journals (debit === credit).
 *   2. Taxed (14% VAT) + Partial Credit / Split Payment Parity (POS Partial Credit vs Van Split,
 *      plus Storefront COD under INV-STOREFRONT-CONVERSION-TAX-EXEMPT):
 *      exact equality between POS & Van on Cr 4100 (300), Dr 4300 (30), Cr 2120 VAT (37.80),
 *      Dr 5100 = Cr 1140 = 120, cash/custody leg (100), customer receivable & customer_ledger (207.80),
 *      and balanced journals.
 *   3. Multi-Channel Return Parity (returning qty=2 of 3):
 *      3A — Tax-Exempt 3-way return parity (POS Return vs Storefront Return vs Van Field Return):
 *           exact equality on reversed net revenue (180), VAT (0), COGS/Inventory (80), stock (+2), settlement (180).
 *      3B — Taxed (14% VAT) 2-way return parity (POS Return vs Van Field Return):
 *           exact equality on reversed net revenue (180), VAT (25.20), COGS/Inventory (80), stock (+2), total refund (205.20).
 *   4. 3-Decimal Book Precision Parity (KWD, 3dp):
 *      POS Online vs Van Sales on fractional unit prices, WAC, discount, and 5% VAT with 0-fils drift.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { roundMoney, type MoneyDigits } from '../../src/modules/accounting/engines/money-minor-units.engine';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { SalesService } from '../../src/modules/sales/sales.service';
import { StorefrontService } from '../../src/modules/storefront/storefront.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { ReturnsService } from '../../src/modules/returns/returns.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't-parity';
const ACCOUNT = 'a-parity';

type LooseDb = Kysely<Record<string, Record<string, unknown>>>;
function loose(db: Kysely<Database>): LooseDb {
  return db as unknown as LooseDb;
}

const ADMIN_AUTH: AuthContext = {
  userId: 1,
  sessionId: 'parity-sess',
  username: 'admin',
  role: 'admin',
  permissions: ['sales', 'canEditPrice', 'canDiscount', 'accounting', 'returns'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

interface ChannelPostingSnapshot {
  saleId: number;
  grossRevenue: number;
  salesDiscount: number;
  netRevenue: number;
  vatPayable: number;
  cogs: number;
  inventoryCredit: number;
  cashDrawerDebit: number;
  bankDebit: number;
  repCustodyDebit: number;
  customerReceivableDebit: number;
  totalSettlementDebit: number;
  totalDebit: number;
  totalCredit: number;
  treasuryDelta: number;
  customerLedgerDelta: number;
  stockQtyDelta: number;
  stockUnitCost: number;
  stockLocationId: number;
}

interface ReturnPostingSnapshot {
  returnId: number;
  revenueReversalDebit: number;
  vatReversalDebit: number;
  inventoryRestoreDebit: number;
  cogsReversalCredit: number;
  cashRefundCredit: number;
  bankRefundCredit: number;
  repCustodyCredit: number;
  customerReceivableCredit: number;
  totalSettlementCredit: number;
  totalDebit: number;
  totalCredit: number;
  stockQtyDelta: number;
}

async function createParityDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  SalesWriteService.invalidateSettingsCache(TENANT);

  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, slug text, activity_type text);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);

    CREATE TABLE accounting_settings (
      id bigint PRIMARY KEY, tenant_id text, account_id text,
      cash_account_id bigint, bank_account_id bigint,
      customer_receivable_account_id bigint, supplier_payable_account_id bigint,
      inventory_account_id bigint, sales_revenue_account_id bigint,
      sales_discount_account_id bigint, cogs_account_id bigint,
      sales_tax_account_id bigint, purchase_tax_account_id bigint,
      purchase_account_id bigint, expenses_account_id bigint,
      manufacturing_overhead_account_id bigint,
      lock_date_all date, lock_date_non_adviser date, lock_date_tax date
    );
    CREATE TABLE accounting_accounts (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, code text,
      name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset',
      normal_balance text DEFAULT 'debit', is_active boolean DEFAULT true, is_system boolean DEFAULT false,
      allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false, account_group text DEFAULT '',
      is_control_account boolean DEFAULT false, is_cash_bank boolean DEFAULT false,
      is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      CONSTRAINT uq_acct_parity_code UNIQUE (tenant_id, code)
    );
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text UNIQUE, dedup_key text,
      entry_date timestamptz, description text, source_type text, source_id bigint, status text,
      branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz,
      reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz,
      cancel_reason text, cash_flow_category text, updated_at timestamptz
    );
    CREATE TABLE journal_entry_lines (
      id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint,
      cost_center_id bigint, description text, debit numeric DEFAULT 0, credit numeric DEFAULT 0,
      partner_type text DEFAULT 'none', partner_id bigint, branch_id bigint, location_id bigint,
      is_reconciled boolean DEFAULT false
    );
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);

    CREATE TABLE products (
      id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text,
      stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0,
      retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0,
      credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0,
      is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint,
      item_type text DEFAULT 'product', updated_at timestamptz
    );
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text,
      qty numeric, before_qty numeric, after_qty numeric, reason text, note text,
      reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint,
      unit_cost numeric, total_cost numeric, import_receipt_id bigint, created_at timestamptz DEFAULT NOW()
    );

    CREATE TABLE customers (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text,
      balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false,
      credit_block_reason text, credit_override_by_user_id bigint, credit_override_reason text,
      customer_type text, price_list_id bigint, location_url text, metadata text,
      store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true,
      updated_at timestamptz
    );
    CREATE TABLE customer_ledger (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, supplier_id bigint,
      entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, van_trip_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());

    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, purchase_id bigint, purchase_item_id bigint, sale_id bigint, sale_item_id bigint, location_id bigint, branch_id bigint, cost_price numeric, warranty_end_date date, notes text, updated_at timestamptz);

    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, batch_id bigint, quantity numeric, qty numeric);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);

    CREATE TABLE pos_modifier_groups (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, selection_type text, is_mandatory boolean DEFAULT false, min_selections int DEFAULT 0, max_selections int DEFAULT 10, display_order int DEFAULT 0, is_active boolean DEFAULT true, is_splittable_in_half boolean DEFAULT false);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, account_id text, group_id bigint, name text, price numeric, cost_price numeric, component_product_id bigint, consumption_qty numeric, is_active boolean DEFAULT true, is_default boolean DEFAULT false, display_order int);
    CREATE TABLE product_pos_modifiers (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, modifier_group_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE addons (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, price numeric, cost_price numeric, is_active boolean DEFAULT true, created_at timestamptz DEFAULT NOW());
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT true, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());

    CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, 
      id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint,
      customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text,
      subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0,
      delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0,
      tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false,
      total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0,
      tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0,
      note text, status text, collection_status text, branch_id bigint, location_id bigint, created_by bigint,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz, received_at timestamptz,
      sale_origin text, exchange_return_id bigint, van_trip_id bigint, delivery_rep_id bigint,
      table_number text, order_type text, guest_count int, zatca_status text, cancel_reason text,
      cancelled_by bigint, cancelled_at timestamptz, delivery_status text, dining_course text,
      pager_number text, pos_terminal_code varchar(32), transfer_reference text, transfer_receipt_url text,
      recipient_name text, recipient_phone text, recipient_role text, recipient_signature text,
      delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text,
      packaging_breakdown text, gps_missing_reason text, is_credit_overridden boolean DEFAULT false,
      credit_override_by_user_id bigint, credit_override_reason text, terminal_id text,
      terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text,
      client_tx_id text
    );
    CREATE TABLE sale_items (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint,
      product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric,
      line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric,
      allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, unit_name text,
      unit_multiplier numeric DEFAULT 1, cost_price numeric DEFAULT 0, consumer_price numeric,
      pricing_tier_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false,
      bonus_reason text, price_type text, notes text, modifiers jsonb, serials jsonb
    );
    CREATE TABLE sale_payments (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text,
      amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric,
      card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text,
      terminal_rrn text, card_scheme text, card_last_four text, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());

    CREATE TABLE return_documents (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text,
      invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, note text,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT NOW(),
      exchange_return_id bigint, exchange_sale_id bigint, exchange_tip_relief numeric(15,3),
      exchange_courier_relief numeric(15,3), tip_relief numeric(15,3), courier_relief numeric(15,3),
      forfeited_header_discount numeric(15,3), goodwill_amount numeric(15,3), goodwill_reason text,
      header_discount_mode text
    );
    CREATE TABLE return_items (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint,
      product_id bigint, product_name text, qty numeric, unit_total numeric, line_total numeric,
      allocated_tax numeric DEFAULT 0, cost_price numeric DEFAULT 0, sale_item_id bigint, purchase_item_id bigint
    );

    CREATE TABLE delivery_representatives (
      id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text,
      vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false,
      is_active boolean DEFAULT true, rep_type text, permissions jsonb, metadata jsonb,
      updated_at timestamptz DEFAULT NOW(), branch_id bigint);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE van_sales_trips (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint,
      start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text,
      settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0,
      cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0,
      cash_refunds numeric DEFAULT 0,
      variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz,
      total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0
    );
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint,
      customer_id bigint, sale_id bigint, items_json jsonb, total_amount numeric DEFAULT 0,
      return_reason text, refund_method text, status text, notes text, approved_by bigint,
      approved_at timestamptz, rejected_by bigint, rejected_at timestamptz, rejection_reason text,
      journal_entry_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz
    );

    CREATE TABLE online_orders (
      id bigint PRIMARY KEY, tenant_id text, account_id text, order_number text,
      customer_name text, customer_phone text, customer_address text, customer_notes text,
      items_json text, subtotal numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, total_amount numeric DEFAULT 0,
      status text, payment_method text, payment_status text, gateway_provider text,
      gateway_transaction_id text, gateway_order_id text, gateway_response_json text, paid_at timestamptz,
      pager_number text, coupon_code text, discount_amount numeric DEFAULT 0,
      delivery_zone_id bigint, delivery_zone_name text, branch_id bigint, sale_id bigint,
      shipping_carrier text, fulfillment_type text, country_code text, pickup_branch_id bigint,
      access_token_hash text, kitchen_draft_sale_id bigint, order_type text, table_number text,
      stock_reserved boolean DEFAULT false, reserved_branch_id bigint, reserved_location_id bigint,
      stock_reserved_at timestamptz, idempotency_key text, dispatched_at timestamptz, delivered_at timestamptz,
      driver_cash_settled boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );

    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric DEFAULT 0, expected_cash numeric DEFAULT 0, counted_cash numeric, variance numeric, created_at timestamptz DEFAULT NOW(), closed_at timestamptz, updated_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, payment_channel text DEFAULT 'cash', note text, reference_type text, reference_id bigint, return_document_id bigint, created_by bigint, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL, idempotency_key text NOT NULL, operation_type text NOT NULL, status text NOT NULL, request_hash text NOT NULL, document_id text, response_payload text, error_code text, created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW(), completed_at timestamptz);
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE customer_payments (van_trip_id bigint, transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
    CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, amount numeric, title text, note text);
  `);

  return { pg, db };
}

async function seedWorld(
  db: Kysely<Database>,
  opts: { currency: 'EGP' | 'KWD'; taxRate: number; unitPrice: number; wacCost: number },
): Promise<void> {
  const anyDb = loose(db);
  await anyDb.insertInto('tenants').values({ id: TENANT, slug: TENANT, activity_type: 'retail_general' }).execute();
  await anyDb
    .insertInto('settings')
    .values([
      { tenant_id: TENANT, key: 'currency', value: opts.currency },
      { tenant_id: TENANT, key: 'taxRate', value: String(opts.taxRate) },
      { tenant_id: TENANT, key: 'vanRepDiscountCapPercent', value: '25' },
    ])
    .execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: opts.currency, exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', phone: '01000000001', role: 'admin', is_active: true })
    .execute();

  const accounts: Array<[number, string, string, boolean, boolean, boolean, boolean]> = [
    [1110, '1110', 'asset', true, false, false, false],
    [1120, '1120', 'asset', true, false, false, false],
    [1130, '1130', 'asset', false, true, false, false],
    [1140, '1140', 'asset', false, false, false, true],
    [2110, '2110', 'liability', false, false, true, false],
    [2115, '2115', 'liability', false, false, false, false],
    [2120, '2120', 'liability', false, false, false, false],
    [2147, '2147', 'liability', false, false, false, false],
    [2150, '2150', 'liability', false, false, false, false],
    [4100, '4100', 'revenue', false, false, false, false],
    [4200, '4200', 'revenue', false, false, false, false],
    [4300, '4300', 'contra_revenue', false, false, false, false],
    [4400, '4400', 'revenue', false, false, false, false],
    [5100, '5100', 'expense', false, false, false, false],
  ];
  for (const [id, code, type, isCashBank, isReceivable, isPayable, isInventory] of accounts) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({
        id,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        code,
        name_ar: code,
        account_type: type,
        is_active: true,
        is_tax: code === '2120',
        is_cash_bank: isCashBank,
        is_receivable: isReceivable,
        is_payable: isPayable,
        is_inventory: isInventory,
      })
      .execute();
  }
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
    })
    .execute();

  await anyDb
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main Branch', default_stock_location_id: 10 })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values([
      {
        id: 10,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Main Warehouse',
        code: 'WH-1',
        location_type: 'internal_warehouse',
        is_active: true,
      },
      {
        id: 20,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van Location',
        code: 'VAN-1',
        location_type: 'van',
        is_active: true,
      },
    ])
    .execute();

  await anyDb
    .insertInto('cashier_shifts')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: 'SHIFT-PARITY-1',
      opened_by: 1,
      status: 'open',
      branch_id: 1,
      location_id: 10,
      opening_cash: 1000,
      expected_cash: 1000,
    })
    .execute();

  // Separate identical SKUs per channel so stock deltas & WAC remain cleanly isolated per channel
  for (const productId of [101, 102, 103]) {
    const locationId = productId === 102 ? 20 : 10;
    await anyDb
      .insertInto('products')
      .values({
        id: productId,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: `Parity SKU ${productId}`,
        stock_qty: 50,
        cost_price: opts.wacCost,
        retail_price: opts.unitPrice,
        wholesale_price: opts.unitPrice,
        min_selling_price: 0,
        is_active: true,
        item_type: 'product',
        default_location_id: locationId,
      })
      .execute();
    await anyDb
      .insertInto('product_location_stock')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: productId,
        branch_id: 1,
        location_id: locationId,
        qty: 50,
      })
      .execute();
  }

  // Three distinct customers (POS, Van, Storefront) with generous credit limits
  await anyDb
    .insertInto('customers')
    .values([
      {
        id: 501,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'POS Customer',
        phone: '01111111101',
        balance: 0,
        credit_limit: 50000,
        customer_type: 'retail',
        is_active: true,
      },
      {
        id: 502,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Van Customer',
        phone: '01111111102',
        balance: 0,
        credit_limit: 50000,
        customer_type: 'retail',
        is_active: true,
      },
      {
        id: 503,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Storefront Customer',
        phone: '01111111103',
        balance: 0,
        credit_limit: 50000,
        customer_type: 'retail',
        is_active: true,
      },
    ])
    .execute();

  // Delivery reps: rep 10 = van rep (with discount & invoice-discount permissions); rep 11 = store fleet delivery rep
  await anyDb
    .insertInto('delivery_representatives')
    .values([
      {
        id: 10,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Van Rep',
        full_name: 'Van Rep',
        phone: '01200000010',
        van_location_id: 20,
        is_van_rep: true,
        is_active: true,
        rep_type: 'van',
        permissions: JSON.stringify({ can_give_discount: true, can_give_invoice_discount: true }),
      },
      {
        id: 11,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Store Fleet Rep',
        full_name: 'Store Fleet Rep',
        phone: null,
        is_van_rep: false,
        is_active: true,
        rep_type: 'store_fleet',
      },
    ])
    .execute();
  await anyDb
    .insertInto('fleet_vehicles')
    .values({ id: 10, tenant_id: TENANT, assigned_rep_id: 10, van_location_id: 20, current_odometer: 1000 })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: 90,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: 10,
      vehicle_id: 10,
      van_location_id: 20,
      source_warehouse_id: 10,
      status: 'open',
      settlement_status: 'pending',
    })
    .execute();
}

function buildServices(db: Kysely<Database>) {
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const tx = new TransactionHelper();
  const audit = new AuditService(db);
  const idempotency = new IdempotencyService(db);
  const authz = new SalesAuthorizationService(db);
  const finance = new SalesFinanceService(db);
  const query = new SalesQueryService(db, authz);
  const planFeatures = {
    hasFeature: (_planId: unknown, _extra: unknown, feature: string) => feature === 'pos',
    hasFeatureForAuth: (_auth: unknown, feature: string) => feature === 'pos',
  };

  const returnsService = new ReturnsService(
    db,
    tx,
    { log: async () => undefined, logWithExecutor: async () => undefined } as unknown as AuditService,
    posting,
    idempotency,
  );
  const salesWrite = new SalesWriteService(
    db,
    tx,
    audit,
    authz,
    finance,
    query,
    posting,
    idempotency,
    planFeatures as never,
    returnsService as never,
  );
  const salesService = new SalesService(query, salesWrite);
  const storefrontService = new StorefrontService(db, salesService, {} as never, {} as never);

  const fraudStub = {
    recordSuspicionEvent: async () => undefined,
    getSummary: async () => ({}),
    getEvents: async () => [],
  };
  const vanService = new VanSalesService(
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
  const vanMutable = vanService as unknown as {
    resolveSystemAuthContext: () => Promise<AuthContext>;
    verifySupervisorPin: () => Promise<{ approved: boolean; supervisorId: number; supervisorName: string }>;
  };
  vanMutable.resolveSystemAuthContext = async () => ADMIN_AUTH;
  vanMutable.verifySupervisorPin = async () => ({ approved: true, supervisorId: 1, supervisorName: 'admin' });

  return { salesService, vanService, storefrontService, returnsService };
}

async function inspectSalePosting(
  db: Kysely<Database>,
  saleId: number,
  productId: number,
  customerId: number,
  digits: MoneyDigits,
): Promise<ChannelPostingSnapshot> {
  const anyDb = loose(db);
  const jeRows = await anyDb
    .selectFrom('journal_entries')
    .select(['id'])
    .where('tenant_id', '=', TENANT)
    .where('source_type', '=', 'sale')
    .where('source_id', '=', saleId)
    .where('status', '=', 'posted')
    .execute();
  assert.equal(jeRows.length, 1, `Sale #${saleId} must produce exactly one posted sale journal`);
  const jeId = Number(jeRows[0].id);

  const lines = await anyDb
    .selectFrom('journal_entry_lines')
    .select(['account_id', 'debit', 'credit', 'partner_type', 'partner_id'])
    .where('tenant_id', '=', TENANT)
    .where('journal_entry_id', '=', jeId)
    .execute();

  const sumLine = (accountId: number, side: 'debit' | 'credit', filter?: (row: Record<string, unknown>) => boolean) =>
    roundMoney(
      lines
        .filter((l) => Number(l.account_id) === accountId && (!filter || filter(l)))
        .reduce((s, l) => s + Number(l[side] || 0), 0),
      digits,
    );

  const grossRevenue = sumLine(4100, 'credit');
  const salesDiscount = sumLine(4300, 'debit');
  const netRevenue = roundMoney(grossRevenue - salesDiscount, digits);
  const vatPayable = sumLine(2120, 'credit');
  const cogs = sumLine(5100, 'debit');
  const inventoryCredit = sumLine(1140, 'credit');
  const cashDrawerDebit = sumLine(1110, 'debit');
  const bankDebit = sumLine(1120, 'debit');
  const repCustodyDebit = sumLine(1130, 'debit', (r) => String(r.partner_type || 'none') === 'none');
  const customerReceivableDebit = sumLine(
    1130,
    'debit',
    (r) => String(r.partner_type || '') === 'customer' && Number(r.partner_id) === customerId,
  );
  const totalSettlementDebit = roundMoney(
    cashDrawerDebit + bankDebit + repCustodyDebit + customerReceivableDebit,
    digits,
  );
  const totalDebit = roundMoney(
    lines.reduce((s, l) => s + Number(l.debit || 0), 0),
    digits,
  );
  const totalCredit = roundMoney(
    lines.reduce((s, l) => s + Number(l.credit || 0), 0),
    digits,
  );

  const treasuryRows = await anyDb
    .selectFrom('treasury_transactions')
    .select(['amount'])
    .where('tenant_id', '=', TENANT)
    .where('reference_type', '=', 'sale')
    .where('reference_id', '=', saleId)
    .execute();
  const treasuryDelta = roundMoney(
    treasuryRows.reduce((s, r) => s + Number(r.amount || 0), 0),
    digits,
  );

  const ledgerRows = await anyDb
    .selectFrom('customer_ledger')
    .select(['amount'])
    .where('tenant_id', '=', TENANT)
    .where('customer_id', '=', customerId)
    .where('reference_type', '=', 'sale')
    .where('reference_id', '=', saleId)
    .execute();
  const customerLedgerDelta = roundMoney(
    ledgerRows.reduce((s, r) => s + Number(r.amount || 0), 0),
    digits,
  );

  const saleRow = await anyDb
    .selectFrom('sales')
    .select(['sale_origin', 'van_trip_id'])
    .where('tenant_id', '=', TENANT)
    .where('id', '=', saleId)
    .executeTakeFirst();
  const isVanSale = String(saleRow?.sale_origin || '') === 'van_sale';
  let movementsQuery = anyDb
    .selectFrom('stock_movements')
    .select(['qty', 'unit_cost', 'location_id'])
    .where('tenant_id', '=', TENANT)
    .where('product_id', '=', productId);
  if (isVanSale) {
    movementsQuery = movementsQuery
      .where('movement_type', '=', 'van_sale')
      .where('reference_type', '=', 'van_sales_trip')
      .where('reference_id', '=', Number(saleRow?.van_trip_id || 0));
  } else {
    movementsQuery = movementsQuery.where('reference_id', '=', saleId);
  }
  const movements = await movementsQuery.execute();
  assert.ok(movements.length >= 1, `Sale #${saleId} must write at least one stock_movements row`);
  const stockQtyDelta = Number(movements.reduce((s, m) => s + Number(m.qty || 0), 0).toFixed(3));
  const stockUnitCost = Number(movements[0].unit_cost || 0);
  const stockLocationId = Number(movements[0].location_id || 0);

  return {
    saleId,
    grossRevenue,
    salesDiscount,
    netRevenue,
    vatPayable,
    cogs,
    inventoryCredit,
    cashDrawerDebit,
    bankDebit,
    repCustodyDebit,
    customerReceivableDebit,
    totalSettlementDebit,
    totalDebit,
    totalCredit,
    treasuryDelta,
    customerLedgerDelta,
    stockQtyDelta,
    stockUnitCost,
    stockLocationId,
  };
}

async function inspectReturnPosting(
  db: Kysely<Database>,
  sourceType: 'sales_return' | 'van_field_return',
  returnId: number,
  productId: number,
  digits: MoneyDigits,
): Promise<ReturnPostingSnapshot> {
  const anyDb = loose(db);
  const jeRows = await anyDb
    .selectFrom('journal_entries')
    .select(['id'])
    .where('tenant_id', '=', TENANT)
    .where('source_type', '=', sourceType)
    .where('source_id', '=', returnId)
    .where('status', '=', 'posted')
    .execute();
  assert.equal(jeRows.length, 1, `Return ${sourceType}#${returnId} must produce exactly one posted journal`);
  const jeId = Number(jeRows[0].id);

  const lines = await anyDb
    .selectFrom('journal_entry_lines')
    .select(['account_id', 'debit', 'credit', 'partner_type'])
    .where('tenant_id', '=', TENANT)
    .where('journal_entry_id', '=', jeId)
    .execute();

  const sumLine = (accountId: number, side: 'debit' | 'credit', filter?: (row: Record<string, unknown>) => boolean) =>
    roundMoney(
      lines
        .filter((l) => Number(l.account_id) === accountId && (!filter || filter(l)))
        .reduce((s, l) => s + Number(l[side] || 0), 0),
      digits,
    );

  // Revenue reversal: standard returns debit 4400 (Sales Returns), van returns debit 4100 (Sales Revenue)
  const revenueReversalDebit = roundMoney(
    sumLine(4100, 'debit') + sumLine(4400, 'debit') - sumLine(4300, 'credit'),
    digits,
  );
  const vatReversalDebit = sumLine(2120, 'debit');
  const inventoryRestoreDebit = sumLine(1140, 'debit');
  const cogsReversalCredit = sumLine(5100, 'credit');
  const cashRefundCredit = sumLine(1110, 'credit');
  const bankRefundCredit = sumLine(1120, 'credit');
  const repCustodyCredit = sumLine(1130, 'credit', (r) => String(r.partner_type || 'none') === 'none');
  const customerReceivableCredit = sumLine(1130, 'credit', (r) => String(r.partner_type || '') === 'customer');
  const totalSettlementCredit = roundMoney(
    cashRefundCredit + bankRefundCredit + repCustodyCredit + customerReceivableCredit,
    digits,
  );
  const totalDebit = roundMoney(
    lines.reduce((s, l) => s + Number(l.debit || 0), 0),
    digits,
  );
  const totalCredit = roundMoney(
    lines.reduce((s, l) => s + Number(l.credit || 0), 0),
    digits,
  );

  const movements = await anyDb
    .selectFrom('stock_movements')
    .select(['qty'])
    .where('tenant_id', '=', TENANT)
    .where('product_id', '=', productId)
    .where('qty', '>', 0)
    .execute();
  const stockQtyDelta = Number(movements.reduce((s, m) => s + Number(m.qty || 0), 0).toFixed(3));

  return {
    returnId,
    revenueReversalDebit,
    vatReversalDebit,
    inventoryRestoreDebit,
    cogsReversalCredit,
    cashRefundCredit,
    bankRefundCredit,
    repCustodyCredit,
    customerReceivableCredit,
    totalSettlementCredit,
    totalDebit,
    totalCredit,
    stockQtyDelta,
  };
}

async function seedStorefrontOrder(
  db: Kysely<Database>,
  params: {
    id: number;
    productId: number;
    qty: number;
    unitPrice: number;
    discount: number;
    paidOnline: boolean;
    fulfillmentType: 'pickup' | 'delivery';
    customerPhone: string;
    customerName: string;
  },
): Promise<void> {
  const subtotal = params.qty * params.unitPrice;
  const total = subtotal - params.discount;
  await loose(db)
    .insertInto('online_orders')
    .values({
      id: params.id,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      order_number: `SF-PARITY-${params.id}`,
      customer_name: params.customerName,
      customer_phone: params.customerPhone,
      customer_address: 'Cairo',
      items_json: JSON.stringify([
        { productId: params.productId, quantity: params.qty, unitPrice: params.unitPrice, total: subtotal },
      ]),
      subtotal,
      delivery_fee: 0,
      discount_amount: params.discount,
      coupon_code: params.discount > 0 ? 'PARITY30' : null,
      total_amount: total,
      status: 'confirmed',
      payment_method: params.paidOnline ? 'card' : 'cash',
      payment_status: params.paidOnline ? 'paid' : 'unpaid',
      gateway_provider: params.paidOnline ? 'stripe' : null,
      fulfillment_type: params.fulfillmentType,
      branch_id: 1,
      sale_id: null,
    })
    .execute();
}

async function runScenario1ThreeChannelExemptParityAndReturns(): Promise<void> {
  const { db } = await createParityDb();
  try {
    await seedWorld(db, { currency: 'EGP', taxRate: 0, unitPrice: 100, wacCost: 40 });
    const { salesService, vanService, storefrontService, returnsService } = buildServices(db);

    // 1. POS Online (Cash)
    const posRes = (await salesService.createSale(
      {
        source: 'pos',
        branchId: 1,
        locationId: 10,
        customerId: 501,
        paymentType: 'cash',
        paymentChannel: 'cash',
        discount: 30,
        taxRate: 0,
        pricesIncludeTax: false,
        items: [{ productId: 101, qty: 3, price: 100, unitName: 'قطعة', unitMultiplier: 1 }],
        payments: [{ paymentChannel: 'cash', amount: 270 }],
        paidAmount: 270,
        tenderedAmount: 270,
      } as never,
      ADMIN_AUTH,
    )) as { sale?: { id?: string | number }; saleId?: number };
    const posSaleId = Number(posRes.saleId ?? posRes.sale?.id);

    // 2. Van Sales (Cash -> Rep Custody 1130 partner_type='none')
    const vanRes = (await vanService.executeFieldSale(10, TENANT, ACCOUNT, {
      tripId: 90,
      customerId: 502,
      paymentMethod: 'cash',
      paidAmount: 270,
      cashDiscountAmount: 30,
      items: [{ productId: 102, qty: 3, unitPrice: 100 }],
      clientTxId: 'parity-s1-van',
    })) as { saleId: number };
    const vanSaleId = Number(vanRes.saleId);

    // 3. Storefront -> convertToSale (Prepaid online pickup -> Bank 1120)
    await seedStorefrontOrder(db, {
      id: 701,
      productId: 103,
      qty: 3,
      unitPrice: 100,
      discount: 30,
      paidOnline: true,
      fulfillmentType: 'pickup',
      customerPhone: '01111111103',
      customerName: 'Storefront Customer',
    });
    const sfRes = (await storefrontService.convertToSale(701, ADMIN_AUTH)) as { saleId: number };
    const sfSaleId = Number(sfRes.saleId);

    const pos = await inspectSalePosting(db, posSaleId, 101, 501, 2);
    const van = await inspectSalePosting(db, vanSaleId, 102, 502, 2);
    const sf = await inspectSalePosting(db, sfSaleId, 103, 503, 2);

    // Exact 3-channel economic parity assertions
    for (const [label, snap] of [
      ['POS', pos],
      ['Van', van],
      ['Storefront', sf],
    ] as const) {
      assert.equal(snap.grossRevenue, 300, `${label}: gross revenue Cr 4100`);
      assert.equal(snap.salesDiscount, 30, `${label}: sales discount Dr 4300`);
      assert.equal(snap.netRevenue, 270, `${label}: net revenue`);
      assert.equal(snap.vatPayable, 0, `${label}: VAT Cr 2120`);
      assert.equal(snap.cogs, 120, `${label}: COGS Dr 5100 (3 x 40 WAC)`);
      assert.equal(snap.inventoryCredit, 120, `${label}: Inventory Cr 1140`);
      assert.equal(snap.stockQtyDelta, -3, `${label}: stock_movements qty delta`);
      assert.equal(snap.stockUnitCost, 40, `${label}: stock_movements unit_cost`);
      assert.equal(snap.totalSettlementDebit, 270, `${label}: total settlement asset debit`);
      assert.equal(snap.totalDebit, snap.totalCredit, `${label}: balanced journal`);
    }

    // Channel-specific custody / cash / bank routing assertions
    assert.equal(pos.cashDrawerDebit, 270, 'POS cash enters GL 1110');
    assert.equal(pos.treasuryDelta, 270, 'POS cash writes treasury_transactions +270');
    assert.equal(pos.stockLocationId, 10, 'POS deducts Main Warehouse');

    assert.equal(van.repCustodyDebit, 270, 'Van cash sits in Rep Custody (1130 partner_type=none)');
    assert.equal(van.cashDrawerDebit, 0, 'Van cash must NOT hit 1110 before trip settlement');
    assert.equal(van.treasuryDelta, 0, 'Van cash must NOT write treasury_transactions before trip settlement');
    assert.equal(van.stockLocationId, 20, 'Van deducts Van Location');

    assert.equal(sf.bankDebit, 270, 'Storefront card-prepaid enters GL 1120 Bank');
    assert.equal(sf.cashDrawerDebit, 0, 'Storefront card-prepaid must NOT hit 1110');
    assert.equal(sf.stockLocationId, 10, 'Storefront deducts Main Warehouse');

    // Scenario 3A — 3-Channel Return Parity (return qty=2 of 3 on all 3 channels)
    const posSaleItem = await loose(db)
      .selectFrom('sale_items')
      .select(['id'])
      .where('sale_id', '=', posSaleId)
      .executeTakeFirstOrThrow();
    const posRetRes = (await returnsService.createReturn(
      {
        type: 'sale',
        invoiceId: posSaleId,
        settlementMode: 'refund',
        refundMethod: 'cash',
        items: [{ saleItemId: Number(posSaleItem.id), productId: 101, qty: 2 }],
      } as never,
      ADMIN_AUTH,
    )) as { id?: number; returnDocument?: { id?: string | number }; returnId?: number };
    const posReturnId = Number(posRetRes.id ?? posRetRes.returnId ?? posRetRes.returnDocument?.id);

    const sfSaleItem = await loose(db)
      .selectFrom('sale_items')
      .select(['id'])
      .where('sale_id', '=', sfSaleId)
      .executeTakeFirstOrThrow();
    const sfRetRes = (await returnsService.createReturn(
      {
        type: 'sale',
        invoiceId: sfSaleId,
        settlementMode: 'refund',
        refundMethod: 'card',
        items: [{ saleItemId: Number(sfSaleItem.id), productId: 103, qty: 2 }],
      } as never,
      ADMIN_AUTH,
    )) as { id?: number; returnDocument?: { id?: string | number }; returnId?: number };
    const sfReturnId = Number(sfRetRes.id ?? sfRetRes.returnId ?? sfRetRes.returnDocument?.id);

    const vanRetSubmit = (await vanService.submitFieldReturn(10, TENANT, ACCOUNT, {
      tripId: 90,
      customerId: 502,
      saleId: vanSaleId,
      returnReason: 'customer_request',
      refundMethod: 'cash',
      items: [{ productId: 102, qty: 2, unitPrice: 90 }],
    })) as { returnId: number };
    await vanService.approveFieldReturn(TENANT, ACCOUNT, Number(vanRetSubmit.returnId), 1);

    const posRet = await inspectReturnPosting(db, 'sales_return', posReturnId, 101, 2);
    const sfRet = await inspectReturnPosting(db, 'sales_return', sfReturnId, 103, 2);
    const vanRet = await inspectReturnPosting(db, 'van_field_return', Number(vanRetSubmit.returnId), 102, 2);

    for (const [label, ret] of [
      ['POS Return', posRet],
      ['Storefront Return', sfRet],
      ['Van Return', vanRet],
    ] as const) {
      assert.equal(ret.revenueReversalDebit, 180, `${label}: reversed net revenue`);
      assert.equal(ret.vatReversalDebit, 0, `${label}: reversed VAT`);
      assert.equal(ret.inventoryRestoreDebit, 80, `${label}: restored Inventory Dr 1140 (2 x 40 WAC)`);
      assert.equal(ret.cogsReversalCredit, 80, `${label}: reversed COGS Cr 5100`);
      assert.equal(ret.stockQtyDelta, 2, `${label}: restored stock_movements qty +2`);
      assert.equal(ret.totalSettlementCredit, 180, `${label}: total refund/custody credit`);
      assert.equal(ret.totalDebit, ret.totalCredit, `${label}: balanced return journal`);
    }
    assert.equal(posRet.cashRefundCredit, 180, 'POS cash return credits 1110');
    // INV-SALE-RETURN-CASH-ONLY: storefront card-prepaid return refunds cash from drawer (1110), never reverses Visa/1120
    assert.equal(sfRet.cashRefundCredit, 180, 'Storefront return refunds cash from drawer (INV-SALE-RETURN-CASH-ONLY)');
    assert.equal(sfRet.bankRefundCredit, 0, 'Storefront return must NOT credit bank 1120 (INV-SALE-RETURN-CASH-ONLY)');
    assert.equal(vanRet.repCustodyCredit, 180, 'Van cash return credits 1130 rep custody');
  } finally {
    await db.destroy();
  }
}

async function runScenario2TaxedSplitAndReturnParity(): Promise<void> {
  const { db } = await createParityDb();
  try {
    // 14% exclusive VAT, unitPrice=100, WAC=40, qty=3, discount=30 -> net=270, VAT=37.80, total=307.80
    // Partial payment: 100 cash + 207.80 customer credit
    await seedWorld(db, { currency: 'EGP', taxRate: 14, unitPrice: 100, wacCost: 40 });
    const { salesService, vanService, storefrontService, returnsService } = buildServices(db);

    // 1. POS Online (partial credit: 100 cash + 207.80 credit)
    const posRes = (await salesService.createSale(
      {
        source: 'pos',
        branchId: 1,
        locationId: 10,
        customerId: 501,
        paymentType: 'credit',
        paymentChannel: 'mixed',
        discount: 30,
        taxRate: 14,
        pricesIncludeTax: false,
        items: [{ productId: 101, qty: 3, price: 100, unitName: 'قطعة', unitMultiplier: 1 }],
        payments: [{ paymentChannel: 'cash', amount: 100 }],
        paidAmount: 100,
        tenderedAmount: 100,
      } as never,
      ADMIN_AUTH,
    )) as { sale?: { id?: string | number }; saleId?: number };
    const posSaleId = Number(posRes.saleId ?? posRes.sale?.id);

    // 2. Van Sales (split: 100 cash in rep custody + 207.80 customer credit)
    const vanRes = (await vanService.executeFieldSale(10, TENANT, ACCOUNT, {
      tripId: 90,
      customerId: 502,
      paymentMethod: 'split',
      paidAmount: 100,
      cashDiscountAmount: 30,
      items: [{ productId: 102, qty: 3, unitPrice: 100 }],
      clientTxId: 'parity-s2-van-split',
    })) as { saleId: number };
    const vanSaleId = Number(vanRes.saleId);

    // 3. Storefront COD under taxRate=14 (must honor INV-STOREFRONT-CONVERSION-TAX-EXEMPT)
    await seedStorefrontOrder(db, {
      id: 702,
      productId: 103,
      qty: 3,
      unitPrice: 100,
      discount: 30,
      paidOnline: false,
      fulfillmentType: 'delivery',
      customerPhone: '01111111103',
      customerName: 'Storefront Customer',
    });
    const sfRes = (await storefrontService.convertToSale(702, ADMIN_AUTH, 11)) as { saleId: number };
    const sfSaleId = Number(sfRes.saleId);

    const pos = await inspectSalePosting(db, posSaleId, 101, 501, 2);
    const van = await inspectSalePosting(db, vanSaleId, 102, 502, 2);
    const sf = await inspectSalePosting(db, sfSaleId, 103, 503, 2);

    // Exact taxed + split-credit parity between POS Online & Van Sales
    for (const [label, snap] of [
      ['POS Taxed Split', pos],
      ['Van Taxed Split', van],
    ] as const) {
      assert.equal(snap.grossRevenue, 300, `${label}: Cr 4100`);
      assert.equal(snap.salesDiscount, 30, `${label}: Dr 4300`);
      assert.equal(snap.netRevenue, 270, `${label}: net revenue`);
      assert.equal(snap.vatPayable, 37.8, `${label}: VAT Cr 2120 (14% of 270)`);
      assert.equal(snap.cogs, 120, `${label}: COGS Dr 5100`);
      assert.equal(snap.inventoryCredit, 120, `${label}: Inventory Cr 1140`);
      assert.equal(snap.stockQtyDelta, -3, `${label}: stock delta`);
      assert.equal(snap.stockUnitCost, 40, `${label}: stock unit_cost`);
      assert.equal(snap.customerReceivableDebit, 207.8, `${label}: Dr 1130 customer receivable`);
      assert.equal(snap.customerLedgerDelta, 207.8, `${label}: customer_ledger +207.80`);
      assert.equal(snap.totalSettlementDebit, 307.8, `${label}: total cash/custody + credit`);
      assert.equal(snap.totalDebit, snap.totalCredit, `${label}: balanced journal`);
    }
    assert.equal(pos.cashDrawerDebit, 100, 'POS paid leg enters GL 1110');
    assert.equal(pos.treasuryDelta, 100, 'POS paid leg writes treasury_transactions +100');
    assert.equal(van.repCustodyDebit, 100, 'Van paid leg sits in Rep Custody 1130 (partner_type=none)');
    assert.equal(van.treasuryDelta, 0, 'Van paid leg writes 0 treasury_transactions before settlement');

    // Storefront COD under taxRate=14 keeps exact revenue/discount/COGS/stock parity while honoring tax-exempt checkout
    assert.equal(sf.grossRevenue, 300, 'Storefront COD: Cr 4100 matches');
    assert.equal(sf.salesDiscount, 30, 'Storefront COD: Dr 4300 matches');
    assert.equal(sf.netRevenue, 270, 'Storefront COD: net revenue matches');
    assert.equal(sf.vatPayable, 0, 'Storefront COD: INV-STOREFRONT-CONVERSION-TAX-EXEMPT');
    assert.equal(sf.cogs, 120, 'Storefront COD: COGS matches');
    assert.equal(sf.inventoryCredit, 120, 'Storefront COD: Inventory matches');
    assert.equal(sf.customerReceivableDebit, 270, 'Storefront COD: customer receivable 270');
    assert.equal(sf.customerLedgerDelta, 270, 'Storefront COD: customer_ledger +270');
    assert.equal(sf.totalDebit, sf.totalCredit, 'Storefront COD: balanced journal');

    // Scenario 3B — Taxed (14% VAT) Return Parity: return qty=2 of 3 against the credit leg (205.20 <= 207.80)
    const posSaleItem = await loose(db)
      .selectFrom('sale_items')
      .select(['id'])
      .where('sale_id', '=', posSaleId)
      .executeTakeFirstOrThrow();
    const posRetRes = (await returnsService.createReturn(
      {
        type: 'sale',
        invoiceId: posSaleId,
        settlementMode: 'refund',
        refundMethod: 'cash',
        items: [{ saleItemId: Number(posSaleItem.id), productId: 101, qty: 2 }],
      } as never,
      ADMIN_AUTH,
    )) as { id?: number; returnDocument?: { id?: string | number }; returnId?: number };
    const posReturnId = Number(posRetRes.id ?? posRetRes.returnId ?? posRetRes.returnDocument?.id);

    // Van field return on taxed sale: effective unit = 307.80 / 3 = 102.60 -> qty 2 = 205.20 (credit leg)
    const vanRetSubmit = (await vanService.submitFieldReturn(10, TENANT, ACCOUNT, {
      tripId: 90,
      customerId: 502,
      saleId: vanSaleId,
      returnReason: 'customer_request',
      refundMethod: 'credit',
      items: [{ productId: 102, qty: 2, unitPrice: 102.6 }],
    })) as { returnId: number };
    await vanService.approveFieldReturn(TENANT, ACCOUNT, Number(vanRetSubmit.returnId), 1);

    const posRet = await inspectReturnPosting(db, 'sales_return', posReturnId, 101, 2);
    const vanRet = await inspectReturnPosting(db, 'van_field_return', Number(vanRetSubmit.returnId), 102, 2);

    assert.equal(posRet.revenueReversalDebit, 180, 'POS Taxed Return: reversed net revenue');
    assert.equal(vanRet.revenueReversalDebit, 180, 'Van Taxed Return: reversed net revenue');
    assert.equal(posRet.vatReversalDebit, 25.2, 'POS Taxed Return: reversed VAT Dr 2120');
    assert.equal(vanRet.vatReversalDebit, 25.2, 'Van Taxed Return: reversed VAT Dr 2120');
    assert.equal(posRet.inventoryRestoreDebit, 80, 'POS Taxed Return: Dr 1140');
    assert.equal(vanRet.inventoryRestoreDebit, 80, 'Van Taxed Return: Dr 1140');
    assert.equal(posRet.cogsReversalCredit, 80, 'POS Taxed Return: Cr 5100');
    assert.equal(vanRet.cogsReversalCredit, 80, 'Van Taxed Return: Cr 5100');
    assert.equal(posRet.customerReceivableCredit, 205.2, 'POS Taxed Return: Cr 1130 customer');
    assert.equal(vanRet.customerReceivableCredit, 205.2, 'Van Taxed Return: Cr 1130 customer');
    assert.equal(posRet.stockQtyDelta, 2, 'POS Taxed Return: stock +2');
    assert.equal(vanRet.stockQtyDelta, 2, 'Van Taxed Return: stock +2');
    assert.equal(posRet.totalDebit, posRet.totalCredit, 'POS Taxed Return: balanced');
    assert.equal(vanRet.totalDebit, vanRet.totalCredit, 'Van Taxed Return: balanced');
  } finally {
    await db.destroy();
  }
}

async function runScenario4KwdThreeDecimalParity(): Promise<void> {
  const { db } = await createParityDb();
  try {
    // KWD (3dp): qty=3, unitPrice=12.345 -> subtotal=37.035, discount=1.115 -> net=35.920,
    // tax 5% -> 1.796, total=37.716; WAC=4.125 -> COGS=12.375
    await seedWorld(db, { currency: 'KWD', taxRate: 5, unitPrice: 12.345, wacCost: 4.125 });
    const { salesService, vanService } = buildServices(db);

    const posRes = (await salesService.createSale(
      {
        source: 'pos',
        branchId: 1,
        locationId: 10,
        customerId: 501,
        paymentType: 'cash',
        paymentChannel: 'cash',
        discount: 1.115,
        taxRate: 5,
        pricesIncludeTax: false,
        items: [{ productId: 101, qty: 3, price: 12.345, unitName: 'قطعة', unitMultiplier: 1 }],
        payments: [{ paymentChannel: 'cash', amount: 37.716 }],
        paidAmount: 37.716,
        tenderedAmount: 37.716,
      } as never,
      ADMIN_AUTH,
    )) as { sale?: { id?: string | number }; saleId?: number };
    const posSaleId = Number(posRes.saleId ?? posRes.sale?.id);

    const vanRes = (await vanService.executeFieldSale(10, TENANT, ACCOUNT, {
      tripId: 90,
      customerId: 502,
      paymentMethod: 'cash',
      paidAmount: 37.716,
      cashDiscountAmount: 1.115,
      items: [{ productId: 102, qty: 3, unitPrice: 12.345 }],
      clientTxId: 'parity-s4-van-kwd',
    })) as { saleId: number };
    const vanSaleId = Number(vanRes.saleId);

    const pos = await inspectSalePosting(db, posSaleId, 101, 501, 3);
    const van = await inspectSalePosting(db, vanSaleId, 102, 502, 3);

    assert.equal(pos.grossRevenue, 37.035);
    assert.equal(van.grossRevenue, 37.035);
    assert.equal(pos.salesDiscount, 1.115);
    assert.equal(van.salesDiscount, 1.115);
    assert.equal(pos.netRevenue, 35.92);
    assert.equal(van.netRevenue, 35.92);
    assert.equal(pos.vatPayable, 1.796);
    assert.equal(van.vatPayable, 1.796);
    assert.equal(pos.cogs, 12.375);
    assert.equal(van.cogs, 12.375);
    assert.equal(pos.inventoryCredit, 12.375);
    assert.equal(van.inventoryCredit, 12.375);
    assert.equal(pos.cashDrawerDebit, 37.716);
    assert.equal(van.repCustodyDebit, 37.716);
    assert.equal(pos.totalDebit, pos.totalCredit);
    assert.equal(van.totalDebit, van.totalCredit);
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await runScenario1ThreeChannelExemptParityAndReturns();
  await runScenario2TaxedSplitAndReturnParity();
  await runScenario4KwdThreeDecimalParity();
  console.log('multi-channel-parity.spec: ok (3-channel exempt + taxed/split + return + KWD 3dp parity verified)');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
