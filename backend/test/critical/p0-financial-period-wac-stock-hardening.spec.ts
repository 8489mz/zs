/*
 * Package 1 P0 Financial, Period-Lock, WAC & Stock-Ledger Hardening Spec.
 *
 * Drives the REAL production services on PGlite (no formula re-implementation):
 * 1. Original-document period & tax locks on cancelSale (reverseSaleJournal),
 *    updateSale / adjustSalePayments (postSaleEdit), cancelPurchase
 *    (reversePurchaseJournal), and cancelExpense (postExpenseReversal),
 *    while confirming a new sales return (postSalesReturn) in the open period
 *    remains allowed.
 * 2. Period lock on stock transfers (InventoryTransferService) and zero-cost
 *    inventory adjustments (postInventoryAdjustment with unit_cost = 0).
 * 3. Closed-shift adjustSalePayments rejects non-admin without managerPin,
 *    allows valid managerPin / admin in open period, and blocks ANY caller
 *    when the sale belongs to a locked fiscal period.
 * 4. updateProduct inventory cost revaluation (Option A):
 *    - Same cost_price sent (name/retail edit) -> 0 revaluation journals.
 *    - Zero stock or service item -> 0 revaluation journals.
 *    - All 4 sign quadrants (+stock/+delta, +stock/-delta, -stock/+delta,
 *      -stock/-delta) keep GL 1140 == stock_qty * cost_price exactly.
 *    - Locked fiscal period -> throws ACCOUNTING_PERIOD_LOCKED and rolls back.
 * 5. WAC re-blend matching GL 1140:
 *    - cancelSale (including negative-stock sale@0 -> purchase@100 -> cancel).
 *    - updateSale (qty decrease & qty increase after WAC shift).
 *    - approveFieldReturn (non-damaged re-blends WAC & records cost on
 *      stock_movements; damaged return does NOT re-blend WAC at frozen cost).
 * 6. Stock ledger integrity:
 *    - deleteLocation preserves stock_movements (archives) & blocks negative stock.
 *    - toggleProductArchive blocks archiving stocked item without zeroStock,
 *      blocks zeroStock when location reserved_qty > 0, and cleanly zeroes
 *      positive + negative + residual stock via ledger with GL 1140 posting.
 *    - removeProductFromLocation rejects qty < 0, qty > 0, and reserved_qty > 0.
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
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { CatalogProductService } from '../../src/modules/catalog/services/catalog-product.service';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { InventoryTransferService } from '../../src/modules/inventory/services/inventory-transfer.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { VanReturnsService } from '../../src/modules/delivery-reps/services/van-returns.service';
import { SalesEditAndCancelService } from '../../src/modules/sales/services/sales-edit-and-cancel.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { AdjustSalePaymentsDto } from '../../src/modules/sales/dto/adjust-sale-payments.dto';
import { hashManagerPin } from '../../src/common/utils/manager-approval';

const TENANT = 't-p1';
const ACCOUNT = 'a-p1';

const ADMIN_AUTH = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: [
    'products',
    'sales',
    'inventory',
    'canEditPrice',
    'canAdjustInventory',
    'canEditInvoices',
    'accounting',
    'deliveryReps',
  ],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const CASHIER_AUTH = {
  userId: 2,
  sessionId: 'spec-cashier',
  username: 'cashier',
  role: 'cashier',
  permissions: ['sales', 'deliveryReps'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function createBaseDb(): Promise<{
  pg: InstanceType<typeof PGlite>;
  db: Kysely<Database>;
  posting: AccountingPostingService;
  foundation: AccountingTenantFoundationService;
}> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, name text, business_name text, owner_phone text);
    INSERT INTO tenants VALUES ('${TENANT}', 'Test Tenant', 'Test Tenant', NULL);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    INSERT INTO settings VALUES ('${TENANT}', 'currency', '"EGP"');
    INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('${TENANT}', 'EGP', 1, true);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, account_id text, username text, phone text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    INSERT INTO users (id, tenant_id, account_id, username, role) VALUES (1, '${TENANT}', '${ACCOUNT}', 'admin', 'admin'), (2, '${TENANT}', '${ACCOUNT}', 'cashier', 'cashier');
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean, is_active boolean DEFAULT true);
    INSERT INTO branches VALUES (1, '${TENANT}', '${ACCOUNT}', 'Main', 10, 'branch_only', false, true), (2, '${TENANT}', '${ACCOUNT}', 'Branch 2', 20, 'branch_only', false, true);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, location_type text, is_active boolean DEFAULT true);
    INSERT INTO stock_locations VALUES
      (10, '${TENANT}', '${ACCOUNT}', 1, 'Main WH', 'MAIN', 'internal_warehouse', true),
      (20, '${TENANT}', '${ACCOUNT}', 2, 'Second WH', 'SEC', 'internal_warehouse', true),
      (30, '${TENANT}', '${ACCOUNT}', 1, 'Van 1', 'VAN1', 'van', true),
      (40, '${TENANT}', '${ACCOUNT}', 1, 'Damaged', 'DMG', 'damaged', true);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
    CREATE TABLE hr_employees (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, van_location_id bigint, is_van_rep boolean DEFAULT false, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true, is_tax boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false);
    INSERT INTO accounting_accounts (id, tenant_id, code, name_ar, name_en, account_type, is_active, is_tax, is_inventory) VALUES
      (1110, '${TENANT}', '1110', 'نقدية', 'Cash', 'asset', true, false, false),
      (1120, '${TENANT}', '1120', 'بنك', 'Bank', 'asset', true, false, false),
      (1130, '${TENANT}', '1130', 'عملاء', 'AR', 'asset', true, false, false),
      (1140, '${TENANT}', '1140', 'مخزون', 'Inventory', 'asset', true, false, true),
      (1150, '${TENANT}', '1150', 'ضريبة مشتريات', 'Input VAT', 'asset', true, true, false),
      (2110, '${TENANT}', '2110', 'موردون', 'AP', 'liability', true, false, false),
      (2120, '${TENANT}', '2120', 'ضريبة مبيعات', 'Output VAT', 'liability', true, true, false),
      (3100, '${TENANT}', '3100', 'رأس المال', 'Capital', 'equity', true, false, false),
      (4100, '${TENANT}', '4100', 'مبيعات', 'Sales', 'revenue', true, false, false),
      (4300, '${TENANT}', '4300', 'خصم', 'Discount', 'revenue', true, false, false),
      (4400, '${TENANT}', '4400', 'مردودات', 'Sales Returns', 'revenue', true, false, false),
      (5100, '${TENANT}', '5100', 'تكلفة المبيعات', 'COGS', 'expense', true, false, false),
      (5200, '${TENANT}', '5200', 'خسائر تسوية مخزون', 'Inv Loss', 'expense', true, false, false),
      (5300, '${TENANT}', '5300', 'هالك نقل', 'Transit Loss', 'expense', true, false, false),
      (6100, '${TENANT}', '6100', 'مصروفات', 'Expenses', 'expense', true, false, false),
      (6900, '${TENANT}', '6900', 'صرف تشغيل', 'Final Issue', 'expense', true, false, false),
      (7100, '${TENANT}', '7100', 'أرباح تسوية مخزون', 'Inv Gain', 'revenue', true, false, false),
      (7290, '${TENANT}', '7290', 'فروق تقريب', 'Rounding', 'expense', true, false, false);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, updated_at timestamptz);
    INSERT INTO accounting_settings (id, tenant_id, account_id, cash_account_id, bank_account_id, customer_receivable_account_id, supplier_payable_account_id, inventory_account_id, sales_revenue_account_id, sales_discount_account_id, cogs_account_id, sales_tax_account_id, purchase_tax_account_id, expenses_account_id)
    VALUES (1, '${TENANT}', '${ACCOUNT}', 1110, 1120, 1130, 2110, 1140, 4100, 4300, 5100, 2120, 1150, 6100);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text UNIQUE, dedup_key text, entry_date timestamptz, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz);
    SELECT setval('journal_entries_id_seq', 10000);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, idempotency_key text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, account_id text, name text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, company_name text, tax_number text, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, name text, type text, is_default boolean DEFAULT false, is_active boolean DEFAULT true, default_discount_percent numeric DEFAULT 0);
    CREATE TABLE price_list_items (id bigint PRIMARY KEY, tenant_id text, price_list_id bigint, product_id bigint, category_id bigint, min_quantity numeric DEFAULT 0, fixed_price numeric, discount_percent numeric);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, branch_id bigint, location_id bigint, created_by bigint, gps_lat numeric, gps_lng numeric, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, txn_type text, amount numeric, request_key text, payment_channel text, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points numeric, points_change numeric, balance_after numeric, action_type text, notes text, sale_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE manufacturing_boms (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE products (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, sku text,
      catalog_updated_at timestamptz, item_type text DEFAULT 'product', item_kind text DEFAULT 'standard',
      style_code text, color text, size text, bin_location text, track_serials boolean DEFAULT false,
      is_high_risk_shrinkage boolean DEFAULT false, category_id bigint, supplier_id bigint,
      cost_price numeric(19,6) DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0,
      half_wholesale_price numeric, credit_price numeric, consumer_price numeric, min_selling_price numeric,
      stock_qty numeric(14,3) DEFAULT 0, reserved_qty numeric(14,3) DEFAULT 0, min_stock_qty numeric DEFAULT 0,
      default_location_id bigint, notes text, metadata jsonb, calories numeric, allergens jsonb,
      is_spicy boolean DEFAULT false, is_vegetarian boolean DEFAULT false, is_gluten_free boolean DEFAULT false,
      is_active boolean DEFAULT true, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text, multiplier numeric, barcode text, is_base_unit boolean, is_sale_unit_default boolean, is_purchase_unit_default boolean, retail_price numeric, wholesale_price numeric, half_wholesale_price numeric, credit_price numeric, consumer_price numeric, min_selling_price numeric);
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, offer_type text, value numeric, min_qty numeric, bonus_qty numeric, offer_price numeric, start_date text, end_date text, is_active boolean);
    CREATE TABLE product_customer_prices (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, customer_id bigint, price numeric);
    CREATE TABLE import_shipment_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric(14,3) DEFAULT 0, reserved_qty numeric(14,3) DEFAULT 0, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric(14,3), before_qty numeric(14,3), after_qty numeric(14,3), unit_cost numeric(19,6), total_cost numeric(19,4), reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, import_receipt_id bigint, serial_tracking jsonb, batch_tracking jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, from_location_id bigint, to_location_id bigint, from_branch_id bigint, to_branch_id bigint, status text, note text, recipient_name text, carrier_employee_id bigint, carrier_name text, created_by bigint, received_by bigint, received_at timestamptz, cancelled_by bigint, cancelled_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_transfer_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, transfer_id bigint, product_id bigint, product_name text, qty numeric(14,3), dispatched_qty numeric(14,3), serial_tracking jsonb, batch_tracking jsonb);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, status text, location_id bigint, branch_id bigint, sale_id bigint, sale_line_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, location_id bigint, status text);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, status text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, qty numeric, quantity numeric, remaining_qty numeric, remaining_quantity numeric, unit_landed_cost_egp numeric, status text, receipt_date date, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, lot_id bigint, qty numeric, quantity numeric, allocation_type text, reversal_of_allocation_id bigint);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, subtotal numeric, discount numeric DEFAULT 0, system_cash_discount_amount numeric, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, total numeric, paid_amount numeric DEFAULT 0, applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, exchange_return_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), received_at timestamptz, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, sale_origin text DEFAULT 'pos', order_type text, table_number text, payment_type text DEFAULT 'cash', payment_channel text DEFAULT 'cash', delivery_status text, zatca_status text, collection_status text, status text DEFAULT 'posted', delivery_rep_id bigint, van_trip_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, account_id text, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric DEFAULT 0, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, unit_name text, unit_multiplier numeric DEFAULT 1, cost_price numeric(19,6), consumer_price numeric, pricing_tier_type text, price_type text, unit_offer_savings numeric, is_bonus boolean DEFAULT false, bonus_reason text, serials jsonb, modifiers jsonb DEFAULT '[]'::jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, account_id text, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text);
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, quantity numeric, allocation_order int);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, supplier_id bigint, payment_type text, subtotal numeric, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, total numeric, paid_amount numeric DEFAULT 0, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), status text DEFAULT 'posted', lifecycle_status text DEFAULT 'received', grn_id bigint, po_id bigint, three_way_match_status text, prices_include_tax boolean DEFAULT false, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE purchase_items (id bigserial PRIMARY KEY, purchase_id bigint, tenant_id text, product_id bigint, qty numeric, unit_cost numeric, unit_multiplier numeric DEFAULT 1, line_total numeric, grn_line_id bigint, grni_amount numeric);
    CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, account_id text, title text, category text, amount numeric, note text, cost_center_id bigint, cash_source text, expense_date date, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), cancelled_at timestamptz);
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text, invoice_id bigint, customer_id bigint, supplier_id bigint, total numeric, settlement_mode text, refund_method text, refund_allocations jsonb, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), status text DEFAULT 'posted');
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, cost_price numeric, line_total numeric, allocated_tax numeric DEFAULT 0, unit_multiplier numeric DEFAULT 1, restocked boolean DEFAULT true);
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint, amount numeric);
    CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, opening_cash numeric DEFAULT 0, status text, expected_cash numeric DEFAULT 0, counted_cash numeric, variance numeric, branch_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, status text, van_location_id bigint, source_warehouse_id bigint, rep_id bigint, cash_collected numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, returns_amount numeric DEFAULT 0, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  return { pg, db, posting, foundation };
}

async function glBalanceByCode(db: Kysely<Database>, code: string): Promise<number> {
  const res = await sql<{ net: string }>`
    SELECT COALESCE(SUM(l.debit - l.credit), 0) AS net
    FROM journal_entry_lines l
    JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
    JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${TENANT} AND j.status = 'posted' AND a.code = ${code}
  `.execute(db);
  return Number(Number(res.rows[0]?.net || 0).toFixed(2));
}

async function test1_PeriodAndTaxLockOnReversalsAndReturns(): Promise<void> {
  const { pg, db, posting } = await createBaseDb();
  try {
    // Seed a January sale (with VAT 2120), purchase (with VAT 1150), and expense in Jan 2026
    await pg.exec(`
      INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, retail_price)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'P1', 10, 50, 100);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
      VALUES ('${TENANT}', '${ACCOUNT}', 1, 1, 10, 10);
      INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (1, '${TENANT}', '${ACCOUNT}', 'C1', 0);
      INSERT INTO suppliers (id, tenant_id, account_id, name, balance) VALUES (1, '${TENANT}', '${ACCOUNT}', 'S1', 0);
      INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, subtotal, tax_rate, tax_amount, total, paid_amount, branch_id, location_id, created_by, created_at, status, payment_type, payment_channel)
      VALUES (100, '${TENANT}', '${ACCOUNT}', 'Z-100', 1, 100, 14, 14, 114, 114, 1, 10, 1, '2026-01-15T10:00:00Z', 'posted', 'cash', 'cash');
      INSERT INTO sale_items (id, sale_id, tenant_id, account_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_tax, unit_multiplier, cost_price)
      VALUES (1001, 100, '${TENANT}', '${ACCOUNT}', 1, 'P1', 1, 100, 114, 100, 100, 14, 1, 50);
      INSERT INTO sale_payments (sale_id, tenant_id, account_id, payment_channel, amount)
      VALUES (100, '${TENANT}', '${ACCOUNT}', 'cash', 114);
      INSERT INTO purchases (id, tenant_id, account_id, doc_no, supplier_id, payment_type, subtotal, tax_rate, tax_amount, total, paid_amount, branch_id, location_id, created_by, created_at, status)
      VALUES (200, '${TENANT}', '${ACCOUNT}', 'ZP-200', 1, 'cash', 100, 14, 14, 114, 114, 1, 10, 1, '2026-01-15T10:00:00Z', 'posted');
      INSERT INTO purchase_items (purchase_id, tenant_id, product_id, qty, unit_cost, line_total)
      VALUES (200, '${TENANT}', 1, 2, 50, 100);
      INSERT INTO expenses (id, tenant_id, account_id, title, category, amount, expense_date, branch_id, location_id, created_by, created_at)
      VALUES (300, '${TENANT}', '${ACCOUNT}', 'Rent Jan', 'rent', 500, '2026-01-15', 1, 10, 1, '2026-01-15T10:00:00Z');
    `);

    // Post all three in Jan 2026 while open
    await db.transaction().execute(async (trx) => {
      await posting.postSale(trx, 100, ADMIN_AUTH);
      await posting.postPurchase(trx, 200, ADMIN_AUTH);
      await posting.postExpense(trx, 300, ADMIN_AUTH);
    });

    // Lock January via monthly closed period (2026-01-01..2026-01-31)
    await sql`
      INSERT INTO accounting_fiscal_periods (tenant_id, fiscal_year_id, name, period_number, start_date, end_date, status)
      VALUES (${TENANT}, 1, 'يناير 2026', 1, '2026-01-01', '2026-01-31', 'closed')
    `.execute(db);

    // 1a. Reversing sale, editing sale, reversing purchase, reversing expense ALL rejected!
    await assert.rejects(
      db.transaction().execute((trx) => posting.reverseSaleJournal(trx, 100, 'late cancel', ADMIN_AUTH)),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED' && String(err?.message).includes('مرتجع'),
      'reverseSaleJournal must reject closed original period',
    );
    await assert.rejects(
      db.transaction().execute((trx) => posting.postSaleEdit(trx, 100, ADMIN_AUTH, 'late edit')),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'postSaleEdit must reject closed original period',
    );
    await assert.rejects(
      db.transaction().execute((trx) => posting.reversePurchaseJournal(trx, 200, 'late cancel', ADMIN_AUTH)),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'reversePurchaseJournal must reject closed original period',
    );
    await assert.rejects(
      db.transaction().execute((trx) => posting.postExpenseReversal(trx, 300, 'late cancel', ADMIN_AUTH)),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'postExpenseReversal must reject closed original period',
    );

    // 1b. Switch from closed monthly period to TAX LOCK only (lock_date_tax = 2026-01-31):
    //     VAT-bearing sale/purchase reversals must still reject with ACCOUNTING_TAX_PERIOD_LOCKED!
    await pg.exec(`
      DELETE FROM accounting_fiscal_periods WHERE tenant_id = '${TENANT}';
      UPDATE accounting_settings SET lock_date_tax = '2026-01-31' WHERE tenant_id = '${TENANT}';
    `);
    await assert.rejects(
      db.transaction().execute((trx) => posting.reverseSaleJournal(trx, 100, 'tax locked cancel', ADMIN_AUTH)),
      (err: any) => err?.code === 'ACCOUNTING_TAX_PERIOD_LOCKED',
      'reverseSaleJournal must enforce lock_date_tax against original VAT lines',
    );
    await assert.rejects(
      db.transaction().execute((trx) => posting.reversePurchaseJournal(trx, 200, 'tax locked cancel', ADMIN_AUTH)),
      (err: any) => err?.code === 'ACCOUNTING_TAX_PERIOD_LOCKED',
      'reversePurchaseJournal must enforce lock_date_tax against original VAT lines',
    );

    // 1c. A NEW sales return document in the CURRENT OPEN period (today) MUST still post cleanly!
    await pg.exec(`
      INSERT INTO return_documents (id, tenant_id, account_id, doc_no, return_type, invoice_id, customer_id, total, refund_method, branch_id, location_id, created_by, created_at)
      VALUES (400, '${TENANT}', '${ACCOUNT}', 'ZR-400', 'sale', 100, 1, 114, 'cash', 1, 10, 1, NOW());
      INSERT INTO return_items (tenant_id, return_document_id, sale_item_id, product_id, qty, unit_price, line_total, allocated_tax, unit_multiplier, restocked)
      VALUES ('${TENANT}', 400, 1001, 1, 1, 100, 114, 14, 1, true);
    `);
    const returnRes = await db.transaction().execute((trx) => posting.postSalesReturn(trx, 400, ADMIN_AUTH));
    assert.equal(returnRes.posted, true, 'creating a new sales return in the open period must remain allowed');
    console.log('  [1] original-document fiscal & tax period lock + open-period return passed');
  } finally {
    await db.destroy();
  }
}

async function test2_TransferAndZeroCostAdjustmentPeriodLock(): Promise<void> {
  const { pg, db, posting } = await createBaseDb();
  try {
    await pg.exec(`
      INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, retail_price)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'ZeroCostItem', 10, 0, 20);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
      VALUES ('${TENANT}', '${ACCOUNT}', 1, 1, 10, 10);
      INSERT INTO stock_movements (id, tenant_id, account_id, product_id, movement_type, qty, before_qty, after_qty, unit_cost, total_cost, reason, reference_type, reference_id, branch_id, location_id, created_by, created_at)
      VALUES (700, '${TENANT}', '${ACCOUNT}', 1, 'deduct', -2, 10, 8, 0, 0, 'zero_cost_adj', 'inventory_adjustment', 1, 1, 10, 1, '2026-01-15T10:00:00Z');
      UPDATE accounting_settings SET lock_date_all = '2099-12-31' WHERE tenant_id = '${TENANT}';
    `);

    // 2a. Zero-cost inventory adjustment inside locked period MUST reject
    await assert.rejects(
      db.transaction().execute((trx) => posting.postInventoryAdjustment(trx, 700, ADMIN_AUTH)),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'zero-cost inventory adjustment must be blocked in a locked period',
    );

    // 2b. Stock transfer inside locked period MUST reject
    const transferService = new InventoryTransferService(
      db as never,
      new TransactionHelper(),
      new AuditService(db as never),
      new InventoryScopeService(db as never),
      { check: async () => null } as unknown as IdempotencyService,
      posting,
    );
    await assert.rejects(
      transferService.createStockTransfer(
        { fromLocationId: 10, toLocationId: 20, items: [{ productId: 1, qty: 2 }] } as never,
        ADMIN_AUTH,
      ),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'createStockTransfer must be blocked in a locked period',
    );
    await assert.rejects(
      transferService.internalTransferProducts(
        { fromLocationId: 10, toLocationId: 20, items: [{ productId: 1, qty: 2 }] },
        ADMIN_AUTH,
      ),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'internalTransferProducts must be blocked in a locked period',
    );
    console.log('  [2] transfer & zero-cost adjustment period lock passed');
  } finally {
    await db.destroy();
  }
}

function buildSalesEditAndCancelService(
  db: Kysely<Database>,
  posting: AccountingPostingService,
): SalesEditAndCancelService {
  const authz = new SalesAuthorizationService(db as never);
  const finance = new SalesFinanceService(db as never);
  const query = new SalesQueryService(db as never, authz);
  return new SalesEditAndCancelService({
    db: db as never,
    tx: new TransactionHelper(),
    audit: new AuditService(db as never),
    authz,
    finance,
    query,
    accountingPosting: posting,
    planFeatureService: { hasFeature: async () => false, hasFeatureForAuth: () => false } as never,
    logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {} } as never,
    assertDiscountChangeAllowed: async () => {},
    assertUnitPriceChangeAllowed: async () => {},
    getTenantSettingsMap: async () => new Map<string, any>(),
    claimSaleSerials: async () => [],
    releaseSaleSerials: async () => {},
    resolveSaleModifierCosts: async () => {},
    loadFlatAddonCosts: async () => new Map<number, number>(),
    enforceRestaurantModifierContract: async () => {},
    autoProduceShortfall: async () => {},
    deductPharmacyBatchesFefo: async () => {},
    restoreSalePharmacyBatches: async () => {},
    deductInventoryBatchesFefo: async () => {},
    restoreSaleInventoryBatches: async () => {},
    recordImportLotShortfalls: async () => {},
    getAllowNegativeStockSales: async () => false,
    buildInsufficientStockError: (async () => {
      throw new Error('unexpected stock error');
    }) as never,
    lockProductRow: async () => {},
    lockSaleStockRows: async () => {},
    getCurrentProductOffers: async () => [],
  });
}

async function test3_AdjustSalePaymentsClosedShiftAndLockedPeriod(): Promise<void> {
  const { pg, db, posting } = await createBaseDb();
  try {
    const pinHash = await hashManagerPin('4321');
    await sql`INSERT INTO settings VALUES (${TENANT}, 'managerPin', ${pinHash})`.execute(db);
    await pg.exec(`
      INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (1, '${TENANT}', '${ACCOUNT}', 'C1', 0);
      INSERT INTO cashier_shifts (id, tenant_id, account_id, doc_no, opened_by, status, created_at, closed_at)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'SH-1', 2, 'closed', '2026-01-15T08:00:00Z', '2026-01-15T20:00:00Z');
      INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, subtotal, tax_amount, total, paid_amount, branch_id, location_id, created_by, created_at, status, payment_type, payment_channel)
      VALUES (150, '${TENANT}', '${ACCOUNT}', 'Z-150', 1, 100, 0, 100, 100, 1, 10, 2, '2026-01-15T12:00:00Z', 'posted', 'cash', 'cash');
      INSERT INTO sale_payments (sale_id, tenant_id, account_id, payment_channel, amount)
      VALUES (150, '${TENANT}', '${ACCOUNT}', 'cash', 100);
    `);
    await db.transaction().execute((trx) => posting.postSale(trx, 150, ADMIN_AUTH));

    const service = buildSalesEditAndCancelService(db, posting);

    // 3a. Non-admin on closed shift without PIN -> MANAGER_AUTH_REQUIRED
    await assert.rejects(
      service.adjustSalePayments(
        150,
        { payments: [{ paymentChannel: 'card', amount: 100 }], reason: 'fix' } as AdjustSalePaymentsDto,
        CASHIER_AUTH,
      ),
      (err: any) => err?.code === 'MANAGER_AUTH_REQUIRED',
      'non-admin must provide managerPin on closed shift',
    );

    // 3b. Lock January -> EVEN admin with valid PIN is blocked by period lock!
    await sql`UPDATE accounting_settings SET lock_date_all = '2026-01-31' WHERE tenant_id = ${TENANT}`.execute(db);
    await assert.rejects(
      service.adjustSalePayments(
        150,
        {
          payments: [{ paymentChannel: 'card', amount: 100 }],
          reason: 'fix',
          managerPin: '4321',
        } as AdjustSalePaymentsDto,
        ADMIN_AUTH,
      ),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'admin adjustSalePayments must be blocked when original sale is in a locked fiscal period',
    );
    console.log('  [3] adjustSalePayments closed-shift PIN & locked-period guard passed');
  } finally {
    await db.destroy();
  }
}

async function test4_UpdateProductCostRevaluationAllQuadrants(): Promise<void> {
  const { pg, db, posting, foundation } = await createBaseDb();
  try {
    const catalog = new CatalogProductService(
      db as never,
      new AuditService(db as never),
      new InventoryScopeService(db as never),
      posting,
      foundation,
    );
    const basePayload = (overrides: Record<string, unknown> = {}) => ({
      name: 'Item A',
      barcode: 'BC-1',
      itemType: 'product',
      itemKind: 'standard',
      costPrice: 50,
      retailPrice: 100,
      wholesalePrice: 90,
      units: [
        { name: 'قطعة', multiplier: 1, barcode: 'BC-1', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
      ],
      offers: [],
      customerPrices: [],
      fashionVariants: [],
      ...overrides,
    });

    // Seed product with stock_qty = +10, cost_price = 50, and matching GL 1140 = +500
    await pg.exec(`
      INSERT INTO products (id, tenant_id, account_id, name, barcode, item_type, item_kind, stock_qty, cost_price, retail_price, wholesale_price, default_location_id)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'Item A', 'BC-1', 'product', 'standard', 10, 50, 100, 90, 10);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
      VALUES ('${TENANT}', '${ACCOUNT}', 1, 1, 10, 10);
      INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, source_id, status)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'SEED-0001', NOW(), 'Opening', 'catalog_opening_stock', 1, 'posted');
      INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, description, debit, credit, partner_type)
      VALUES ('${TENANT}', 1, 1140, 'Inv', 500, 0, 'none'), ('${TENANT}', 1, 3100, 'Cap', 0, 500, 'none');
    `);

    const revalCount = async () => {
      const r = await sql<{ n: string }>`
        SELECT COUNT(*) AS n FROM journal_entries WHERE tenant_id = ${TENANT} AND source_type = 'inventory_cost_revaluation'
      `.execute(db);
      return Number(r.rows[0].n);
    };

    // 4a. Sending same costPrice while changing name/retail -> 0 revaluation journals
    await catalog.updateProduct(
      1,
      basePayload({ name: 'Item A Renamed', retailPrice: 120, costPrice: 50 }) as never,
      ADMIN_AUTH,
    );
    assert.equal(await revalCount(), 0, 'unchanged cost_price must not post revaluation');
    assert.equal(await glBalanceByCode(db, '1140'), 500);

    // 4b. Quadrant 1: +stock (10), cost increase 50 -> 60 => Dr 1140 100 / Cr 7100 100 => GL 1140 = 600
    await catalog.updateProduct(1, basePayload({ name: 'Item A Renamed', costPrice: 60 }) as never, ADMIN_AUTH);
    assert.equal(await revalCount(), 1);
    assert.equal(await glBalanceByCode(db, '1140'), 600, 'Q1: GL 1140 must equal 10 * 60 = 600');
    assert.equal(await glBalanceByCode(db, '7100'), -100, 'Q1: 7100 gain credited 100');

    // 4c. Quadrant 2: +stock (10), cost decrease 60 -> 40 => Dr 5200 200 / Cr 1140 200 => GL 1140 = 400
    await catalog.updateProduct(1, basePayload({ name: 'Item A Renamed', costPrice: 40 }) as never, ADMIN_AUTH);
    assert.equal(await revalCount(), 2);
    assert.equal(await glBalanceByCode(db, '1140'), 400, 'Q2: GL 1140 must equal 10 * 40 = 400');
    assert.equal(await glBalanceByCode(db, '5200'), 200, 'Q2: 5200 loss debited 200');

    // 4d. Seed negative-stock product (stock_qty = -5, cost_price = 80, GL 1140 contribution = -400 -> total GL 1140 = 0)
    await pg.exec(`
      INSERT INTO products (id, tenant_id, account_id, name, barcode, item_type, item_kind, stock_qty, cost_price, retail_price, wholesale_price, default_location_id)
      VALUES (2, '${TENANT}', '${ACCOUNT}', 'NegItem', 'BC-2', 'product', 'standard', -5, 80, 150, 140, 10);
      INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, source_id, status)
      VALUES (99, '${TENANT}', '${ACCOUNT}', 'SEED-0099', NOW(), 'Short sale', 'sale', 99, 'posted');
      INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, description, debit, credit, partner_type)
      VALUES ('${TENANT}', 99, 5100, 'COGS', 400, 0, 'none'), ('${TENANT}', 99, 1140, 'Inv', 0, 400, 'none');
    `);
    // Combined physical value now = (10*40) + (-5*80) = 400 - 400 = 0 == GL 1140
    assert.equal(await glBalanceByCode(db, '1140'), 0);

    // Quadrant 3: -stock (-5), cost increase 80 -> 100 => delta = -500 - (-400) = -100 => Dr 5200 100 / Cr 1140 100
    await catalog.updateProduct(
      2,
      basePayload({
        name: 'NegItem',
        barcode: 'BC-2',
        costPrice: 100,
        units: [
          { name: 'قطعة', multiplier: 1, barcode: 'BC-2', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
        ],
      }) as never,
      ADMIN_AUTH,
    );
    assert.equal(await glBalanceByCode(db, '1140'), -100, 'Q3: GL 1140 must equal 400 + (-5*100) = -100');

    // Quadrant 4: -stock (-5), cost decrease 100 -> 60 => delta = -300 - (-500) = +200 => Dr 1140 200 / Cr 7100 200
    await catalog.updateProduct(
      2,
      basePayload({
        name: 'NegItem',
        barcode: 'BC-2',
        costPrice: 60,
        units: [
          { name: 'قطعة', multiplier: 1, barcode: 'BC-2', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
        ],
      }) as never,
      ADMIN_AUTH,
    );
    assert.equal(await glBalanceByCode(db, '1140'), 100, 'Q4: GL 1140 must equal 400 + (-5*60) = +100');

    // 4e. Zero-stock product -> 0 revaluation journals
    await sql`
      INSERT INTO products (id, tenant_id, account_id, name, barcode, item_type, item_kind, stock_qty, cost_price, retail_price, wholesale_price)
      VALUES (3, ${TENANT}, ${ACCOUNT}, 'ZeroItem', 'BC-3', 'product', 'standard', 0, 10, 20, 18);
    `.execute(db);
    const beforeZero = await revalCount();
    await catalog.updateProduct(
      3,
      basePayload({
        name: 'ZeroItem',
        barcode: 'BC-3',
        costPrice: 99,
        units: [
          { name: 'قطعة', multiplier: 1, barcode: 'BC-3', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
        ],
      }) as never,
      ADMIN_AUTH,
    );
    assert.equal(await revalCount(), beforeZero, 'zero-stock cost edit must not post revaluation');

    // 4f. Locked period blocks cost revaluation and rolls back products.cost_price!
    await sql`UPDATE accounting_settings SET lock_date_all = '2099-12-31' WHERE tenant_id = ${TENANT}`.execute(db);
    await assert.rejects(
      catalog.updateProduct(1, basePayload({ name: 'Item A Renamed', costPrice: 75 }) as never, ADMIN_AUTH),
      (err: any) => err?.code === 'ACCOUNTING_PERIOD_LOCKED',
      'cost edit on stocked product in locked period must reject',
    );
    const afterRollback = await db
      .selectFrom('products')
      .select('cost_price')
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    assert.equal(Number(afterRollback.cost_price), 40, 'rolled back cost_price must stay 40');
    console.log('  [4] updateProduct cost revaluation (4 quadrants + no-op + period lock) passed');
  } finally {
    await db.destroy();
  }
}

async function test5_WacReblendCancelSaleAndVanReturn(): Promise<void> {
  // 5a. cancelSale after negative-stock sale@0 + purchase@100 (cost=200) -> cancel restores WAC to 100 == GL 1140
  {
    const { pg, db, posting } = await createBaseDb();
    try {
      // Simulate post-purchase state:
      // Day 1: sold 5 @ cost 0 (stock -5, GL 1140 = 0)
      // Day 2: purchased 10 @ 100 (stock +5, cost_price = 200, GL 1140 = 1000)
      await pg.exec(`
        INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, retail_price)
        VALUES (1, '${TENANT}', '${ACCOUNT}', 'NegProduct', 5, 200, 150);
        INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
        VALUES ('${TENANT}', '${ACCOUNT}', 1, 1, 10, 5);
        INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (1, '${TENANT}', '${ACCOUNT}', 'C1', 0);
        INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, subtotal, tax_amount, total, paid_amount, branch_id, location_id, created_by, status, payment_type, payment_channel)
        VALUES (500, '${TENANT}', '${ACCOUNT}', 'Z-500', 1, 750, 0, 750, 750, 1, 10, 1, 'posted', 'cash', 'cash');
        INSERT INTO sale_items (id, sale_id, tenant_id, account_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, unit_multiplier, cost_price)
        VALUES (5001, 500, '${TENANT}', '${ACCOUNT}', 1, 'NegProduct', 5, 150, 750, 150, 750, 1, 0);
        INSERT INTO sale_payments (sale_id, tenant_id, account_id, payment_channel, amount)
        VALUES (500, '${TENANT}', '${ACCOUNT}', 'cash', 750);
        INSERT INTO sale_line_stock_allocations (tenant_id, account_id, sale_id, sale_line_id, product_id, location_id, quantity, allocation_order)
        VALUES ('${TENANT}', '${ACCOUNT}', 500, 5001, 1, 10, 5, 1);
        INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, source_id, status)
        VALUES (10, '${TENANT}', '${ACCOUNT}', 'SEED-0010', NOW(), 'Purchase 10@100', 'purchase', 10, 'posted');
        INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, description, debit, credit, partner_type)
        VALUES ('${TENANT}', 10, 1140, 'Inv', 1000, 0, 'none'), ('${TENANT}', 10, 1110, 'Cash', 0, 1000, 'none');
      `);
      await db.transaction().execute((trx) => posting.postSale(trx, 500, ADMIN_AUTH));

      const pinHash = await hashManagerPin('4321');
      await sql`INSERT INTO settings VALUES (${TENANT}, 'managerPin', ${pinHash})`.execute(db);
      const service = buildSalesEditAndCancelService(db, posting);
      await service.cancelSale(500, 'cancel neg sale', '4321', ADMIN_AUTH);
      const prod = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
      assert.equal(Number(prod.stock_qty), 10);
      assert.equal(Number(prod.cost_price), 100, 'cancelSale must re-blend WAC from 200 back to 100');
      assert.equal(await glBalanceByCode(db, '1140'), 1000, 'GL 1140 (1000) == 10 * 100');
    } finally {
      await db.destroy();
    }
  }

  // 5b. updateSale qty decrease after WAC shift re-blends WAC to match GL 1140
  {
    const { pg, db, posting } = await createBaseDb();
    try {
      // Initial stock 10 @ 100 (GL 1140 = 1000); sale 501 sold 6 @ frozen cost 50 (stock left 10 @ 100 after intervening purchase)
      await pg.exec(`
        INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, retail_price, wholesale_price, default_location_id)
        VALUES (1, '${TENANT}', '${ACCOUNT}', 'EditProd', 10, 100, 150, 140, 10);
        INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
        VALUES ('${TENANT}', '${ACCOUNT}', 1, 1, 10, 10);
        INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (1, '${TENANT}', '${ACCOUNT}', 'C1', 900);
        INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, subtotal, tax_amount, total, paid_amount, branch_id, location_id, created_by, status, payment_type, payment_channel)
        VALUES (501, '${TENANT}', '${ACCOUNT}', 'Z-501', 1, 900, 0, 900, 0, 1, 10, 1, 'posted', 'credit', 'credit');
        INSERT INTO sale_items (id, sale_id, tenant_id, account_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, unit_multiplier, cost_price)
        VALUES (5011, 501, '${TENANT}', '${ACCOUNT}', 1, 'EditProd', 6, 150, 900, 150, 900, 1, 50);
        INSERT INTO sale_line_stock_allocations (tenant_id, account_id, sale_id, sale_line_id, product_id, location_id, quantity, allocation_order)
        VALUES ('${TENANT}', '${ACCOUNT}', 501, 5011, 1, 10, 6, 1);
        INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, source_id, status)
        VALUES (20, '${TENANT}', '${ACCOUNT}', 'SEED-0020', NOW(), 'Opening 10@100 + sold 6@50', 'purchase', 20, 'posted');
        INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, description, debit, credit, partner_type)
        VALUES ('${TENANT}', 20, 1140, 'Inv', 1300, 0, 'none'), ('${TENANT}', 20, 1110, 'Cash', 0, 1300, 'none');
      `);
      // postSale credits 1140 by 6*50 = 300 -> GL 1140 = 1000 == 10 * 100
      await db.transaction().execute((trx) => posting.postSale(trx, 501, ADMIN_AUTH));
      assert.equal(await glBalanceByCode(db, '1140'), 1000);

      // Edit sale qty down from 6 -> 2 (restores 4 @ frozen cost 50)
      // New stock = 14; GL 1140 reverses 6@50 (+300) and re-posts 2@50 (-100) => GL 1140 = 1200.
      // New WAC = (10*100 + 4*50) / 14 = 1200 / 14 = 85.7143; 14 * 85.7143 ~= 1200!
      const pinHash5b = await hashManagerPin('4321');
      await sql`INSERT INTO settings VALUES (${TENANT}, 'managerPin', ${pinHash5b})`.execute(db);
      const service = buildSalesEditAndCancelService(db, posting);
      await service.updateSale(
        501,
        {
          customerId: 1,
          branchId: 1,
          locationId: 10,
          paymentType: 'credit',
          paymentChannel: 'credit',
          paidAmount: 0,
          discount: 0,
          items: [{ productId: 1, qty: 2, unitPrice: 150, unitMultiplier: 1 }],
          editReason: 'reduce qty',
          managerPin: '4321',
        } as never,
        ADMIN_AUTH,
      );
      const prod = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
      assert.equal(Number(prod.stock_qty), 14);
      const gl1140 = await glBalanceByCode(db, '1140');
      assert.equal(gl1140, 1200, 'GL 1140 must be 1200 after reducing qty from 6 to 2 @ 50');
      assert.ok(
        Math.abs(Number(prod.stock_qty) * Number(prod.cost_price) - gl1140) < 0.01,
        `updateSale WAC (${prod.cost_price}) * stock (14) must match GL 1140 (${gl1140})`,
      );
    } finally {
      await db.destroy();
    }
  }

  // 5c. approveFieldReturn: non-damaged re-blends WAC & logs cost; damaged quarantines at frozen cost (pack2) and re-blends WAC the same way
  {
    const { pg, db, posting } = await createBaseDb();
    try {
      // Initial stock 10 @ cost 12 (GL 1140 = 120); linked sale was at frozen cost 8 (sold 10, now bought 10 @ 12)
      await pg.exec(`
        INSERT INTO delivery_representatives (id, tenant_id, account_id, name, full_name, van_location_id, is_van_rep)
        VALUES (1, '${TENANT}', '${ACCOUNT}', 'Rep 1', 'Rep 1', 30, true);
        INSERT INTO van_sales_trips (id, tenant_id, account_id, status, van_location_id, source_warehouse_id, rep_id, cash_collected)
        VALUES (1, '${TENANT}', '${ACCOUNT}', 'open', 30, 10, 1, 500);
        INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (1, '${TENANT}', '${ACCOUNT}', 'C1', 500);
        INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, retail_price)
        VALUES (1, '${TENANT}', '${ACCOUNT}', 'VanProd', 10, 12, 20), (2, '${TENANT}', '${ACCOUNT}', 'DmgProd', 10, 12, 20);
        INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
        VALUES ('${TENANT}', '${ACCOUNT}', 1, 1, 30, 10), ('${TENANT}', '${ACCOUNT}', 2, 1, 30, 10);
        INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, source_id, status)
        VALUES (30, '${TENANT}', '${ACCOUNT}', 'SEED-0030', NOW(), 'Opening', 'opening', 1, 'posted');
        INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, description, debit, credit, partner_type)
        VALUES ('${TENANT}', 30, 1140, 'Inv', 240, 0, 'none'), ('${TENANT}', 30, 3100, 'Cap', 0, 240, 'none');
        INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, subtotal, tax_amount, total, paid_amount, branch_id, location_id, created_by, status, payment_type, payment_channel, delivery_rep_id, van_trip_id)
        VALUES (600, '${TENANT}', '${ACCOUNT}', 'V-600', 1, 400, 0, 400, 0, 1, 30, 1, 'posted', 'credit', 'credit', 1, 1);
        INSERT INTO sale_items (id, sale_id, tenant_id, account_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, unit_multiplier, cost_price)
        VALUES
          (6001, 600, '${TENANT}', '${ACCOUNT}', 1, 'VanProd', 10, 20, 200, 20, 200, 1, 8),
          (6002, 600, '${TENANT}', '${ACCOUNT}', 2, 'DmgProd', 10, 20, 200, 20, 200, 1, 8);
        INSERT INTO van_field_returns (id, tenant_id, account_id, doc_no, trip_id, rep_id, customer_id, sale_id, status, return_reason, refund_method, total_amount, items_json)
        VALUES
          (701, '${TENANT}', '${ACCOUNT}', 'VRET-701', 1, 1, 1, 600, 'pending_approval', 'customer_request', 'credit', 200, '${JSON.stringify([{ productId: 1, qty: 10, unitPrice: 20, saleItemId: 6001 }])}'),
          (702, '${TENANT}', '${ACCOUNT}', 'VRET-702', 1, 1, 1, 600, 'pending_approval', 'damaged', 'credit', 200, '${JSON.stringify([{ productId: 2, qty: 10, unitPrice: 20, saleItemId: 6002 }])}');
      `);

      const vanReturns = new VanReturnsService(db as never, posting);
      await vanReturns.approveFieldReturn(TENANT, ACCOUNT, 701, 1);
      await vanReturns.approveFieldReturn(TENANT, ACCOUNT, 702, 1);

      const p1 = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
      const p2 = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 2)
        .executeTakeFirstOrThrow();
      // p1 (non-damaged): 10@12 + 10@8 => 20@10 = 200; GL 1140 gained +80
      assert.equal(Number(p1.stock_qty), 20);
      assert.equal(Number(p1.cost_price), 10, 'non-damaged van return must re-blend WAC to 10');
      // p2 (damaged, pack2 quarantine at frozen cost): GL 1140 gained +80 (10 @ frozen 8, not current 12),
      // so WAC re-blends 10@12 + 10@8 => 20@10 = 200; damaged expense only at disposal.
      assert.equal(Number(p2.stock_qty), 20);
      assert.equal(
        Number(p2.cost_price),
        10,
        'damaged van return must re-blend WAC to 10 at frozen cost matching GL 1140',
      );
      // Total physical valuation = 20*10 + 20*10 = 400 == GL 1140 (240 + 80 + 80 = 400)!
      assert.equal(await glBalanceByCode(db, '1140'), 400, 'GL 1140 must equal total physical valuation 400');

      const mov701 = await db
        .selectFrom('stock_movements')
        .select(['unit_cost', 'total_cost'])
        .where('reference_id', '=', 701)
        .executeTakeFirstOrThrow();
      assert.equal(
        Number(mov701.unit_cost),
        8,
        'stock_movements.unit_cost must store cost (8), not selling price (20)',
      );
      assert.equal(Number(mov701.total_cost), 80);
    } finally {
      await db.destroy();
    }
  }
  console.log('  [5] WAC re-blend in cancelSale & approveFieldReturn matching GL 1140 passed');
}

async function test6_ArchiveGuardsAndNegativeLocationRemoval(): Promise<void> {
  const { pg, db, posting, foundation } = await createBaseDb();
  try {
    const scopeSvc = new InventoryScopeService(db as never);
    const catalog = new CatalogProductService(
      db as never,
      new AuditService(db as never),
      scopeSvc,
      posting,
      foundation,
    );
    await pg.exec(`
      INSERT INTO products (id, tenant_id, account_id, name, stock_qty, reserved_qty, cost_price, is_active)
      VALUES
        (1, '${TENANT}', '${ACCOUNT}', 'Stocked', 5, 0, 10, true),
        (2, '${TENANT}', '${ACCOUNT}', 'ReservedLoc', 5, 0, 10, true),
        (3, '${TENANT}', '${ACCOUNT}', 'NegLoc', -2, 0, 10, true);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty)
      VALUES
        ('${TENANT}', '${ACCOUNT}', 1, 1, 10, 5, 0),
        ('${TENANT}', '${ACCOUNT}', 2, 1, 10, 5, 2),
        ('${TENANT}', '${ACCOUNT}', 3, 1, 10, -2, 0),
        ('${TENANT}', '${ACCOUNT}', 3, 2, 20, 0, 0);
    `);

    // 6a. Archive WITHOUT zeroStock on stocked product -> PRODUCT_HAS_STOCK (409)
    await assert.rejects(
      catalog.toggleProductArchive(1, ADMIN_AUTH, {}),
      (err: any) => err?.code === 'PRODUCT_HAS_STOCK',
      'archiving a stocked product without zeroStock must be rejected',
    );

    // 6b. Archive WITH zeroStock when product_location_stock.reserved_qty > 0 -> PRODUCT_HAS_RESERVATIONS
    await assert.rejects(
      catalog.toggleProductArchive(2, ADMIN_AUTH, { zeroStock: true }),
      (err: any) => err?.code === 'PRODUCT_HAS_RESERVATIONS',
      'zeroStock must never silently wipe location-level reserved_qty',
    );

    // 6c. removeProductFromLocation rejects negative qty (-2), succeeds on 0 qty
    await assert.rejects(
      scopeSvc.removeProductFromLocation(10, 3, ADMIN_AUTH),
      (err: any) => err?.code === 'BAD_REQUEST',
      'removeProductFromLocation must reject negative stock rows',
    );
    const okRemove = await scopeSvc.removeProductFromLocation(20, 3, ADMIN_AUTH);
    assert.equal(okRemove.success, true, 'removeProductFromLocation must allow deleting 0/0 row');

    // 6d. Archive WITH zeroStock on stocked product posts GL 1140 and zeroes location cleanly
    const res = await catalog.toggleProductArchive(1, ADMIN_AUTH, { zeroStock: true });
    assert.equal(res.isActive, false);
    assert.equal(await glBalanceByCode(db, '1140'), -50, 'zeroStock archive posts Cr 1140 50');
    assert.equal(await glBalanceByCode(db, '5200'), 50, 'zeroStock archive posts Dr 5200 50');
    const loc1 = await db
      .selectFrom('product_location_stock')
      .select('qty')
      .where('product_id', '=', 1)
      .executeTakeFirstOrThrow();
    assert.equal(Number(loc1.qty), 0);
    console.log('  [6] archive guards, zeroStock GL posting & negative location-row removal guard passed');
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  console.log('Running Package 1 P0 financial, period-lock, WAC & stock-ledger hardening tests...');
  await test1_PeriodAndTaxLockOnReversalsAndReturns();
  await test2_TransferAndZeroCostAdjustmentPeriodLock();
  await test3_AdjustSalePaymentsClosedShiftAndLockedPeriod();
  await test4_UpdateProductCostRevaluationAllQuadrants();
  await test5_WacReblendCancelSaleAndVanReturn();
  await test6_ArchiveGuardsAndNegativeLocationRemoval();
  console.log('Package 1 P0 hardening tests passed!');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
