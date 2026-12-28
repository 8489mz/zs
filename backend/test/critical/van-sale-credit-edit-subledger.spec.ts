/*
 * Regression Spec: Van Sale AR Partner Attribution & Post-Edit Customer Subledger Sync.
 *
 * Covers the production anomaly detected on 2026-12-05 (VAN-261205-0001, 770 -> 1540,
 * customer_id=3070) and every related van/edit/cancel path through the real production
 * services (`VanSalesService`, `SalesWriteService`, `AccountingPostingService`, and
 * `AccountingIntegrityService`) on PGlite:
 *
 * Package 2 P0-09/P1-12 superseded the settled-trip edit these cases
 * originally exercised: a settled trip's invoice is now immutable
 * (409 VAN_TRIP_SETTLED_INVOICE_LOCKED; correction by return or
 * settlement document only), and an open trip's invoice was already
 * edit-refused, so there is no van-trip edit left to carry the old
 * sale_edit subledger-parity assertions. Cases 1-4 therefore keep
 * every creation/settlement subledger assertion and now prove the
 * attempted post-settlement edit is refused with NO mutation to the
 * sale, the customer balance, rep custody, or the journals.
 *
 * 1. Credit van sale (770, edit to 1540 attempted after settlement):
 *    - Creation posts Dr 1130 with partner_type='customer' and partner_id=3070,
 *      customers.balance === 770, and CUSTOMER_GL_SUBLEDGER count === 0.
 *    - After trip settlement the edit is refused 409; total stays 770,
 *      balance stays 770, no sale_edit journal exists, integrity clean.
 *
 * 2. Cash van sale (770, exact production VAN-261205-0001 shape):
 *    - Creation posts Dr 1130 rep custody (partner_type='none', partner_id=null) = 770
 *      and leaves customers.balance=0.
 *    - Trip settlement clears rep custody (Dr 1110 770 / Cr 1130 none 770).
 *    - The post-settlement edit to 1540 is refused 409; total, balance (0),
 *      rep custody (0) and journals are unchanged, integrity clean.
 *
 * 3. Split van sale (300 cash + 470 credit = 770):
 *    - Balance is the 470 credit leg; settlement clears the 300 custody.
 *    - The post-settlement edit is refused 409; balance stays 470,
 *      rep custody stays 0, no sale_edit journal, integrity clean.
 *
 * 4. Credit van sale customer reassignment attempted after settlement
 *    (customer 3070 -> 3071, 770 -> 1540): refused 409; the sale keeps
 *    customer 3070 and total 770, balances unchanged, integrity clean.
 *
 * 5. Van cash sale cancel + fail-closed missing-customer guards:
 *    - Cancelling a van cash sale with a named customer leaves customers.balance === 0.
 *    - Credit van sale with whitespace/default walk-in name and no customerId fails closed
 *      with CREDIT_REQUIRES_CUSTOMER; postSale on a credit van sale with customer_id=NULL
 *      fails closed with VAN_CREDIT_CUSTOMER_REQUIRED.
 *
 * 6. Partial & full van field collections on a credit van sale:
 *    - Cr 1130 carries partner_type='customer' and partner_id=3070; CUSTOMER_GL_SUBLEDGER === 0.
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
import { AccountingIntegrityService } from '../../src/modules/accounting/services/accounting-integrity.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { recordCustomerLedgerEntry } from '../../src/common/utils/partner-ledger-writer';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't-van-subledger';
const ACCOUNT = 'a-van-subledger';
const CUSTOMER_ID = 3070;
const CUSTOMER_2_ID = 3071;
const PRODUCT_ID = 101;
const REP_ID = 7;
const TRIP_ID = 11;
const MAIN_LOC_ID = 10;
const VAN_LOC_ID = 20;

const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec-admin',
  username: 'admin',
  role: 'admin',
  permissions: ['sales', 'canEditPrice', 'accounting', 'deliveryReps'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

interface Harness {
  pg: PGlite;
  db: Kysely<Database>;
  vanSales: VanSalesService;
  sales: SalesWriteService;
  posting: AccountingPostingService;
  integrity: AccountingIntegrityService;
}

async function createHarness(): Promise<Harness> {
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
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);

    CREATE TABLE accounting_settings (
      id bigint PRIMARY KEY, tenant_id text, account_id text,
      cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint,
      supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint,
      sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint,
      purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint,
      manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date
    );
    CREATE TABLE accounting_accounts (
      id bigint PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text, name_en text,
      account_type text, normal_balance text DEFAULT 'debit', is_active boolean DEFAULT true,
      is_tax boolean DEFAULT false, account_group text DEFAULT '', is_control_account boolean DEFAULT false,
      is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false,
      is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, is_system boolean DEFAULT true,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_cheques (id bigint PRIMARY KEY, tenant_id text, type text, status text, journal_entry_id bigint);
    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text,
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
      retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric(14, 3),
      credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0,
      is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint,
      item_type text DEFAULT 'product', updated_at timestamptz
    );
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric DEFAULT 0, after_qty numeric DEFAULT 0, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);

    CREATE TABLE customers (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text,
      balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false,
      credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text,
      store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true,
      updated_at timestamptz
    );
    CREATE TABLE customer_ledger (
      id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric,
      balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint,
      branch_id bigint, location_id bigint, created_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT now());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, balance numeric DEFAULT 0);
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, entry_type text, amount numeric, reference_type text, reference_id bigint);
    CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());

    CREATE TABLE sales (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint,
      customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text,
      subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric DEFAULT 0,
      delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0,
      tip_amount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0,
      prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0,
      applied_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0,
      store_credit_used numeric DEFAULT 0, note text, status text, collection_status text,
      branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(),
      received_at timestamptz, updated_at timestamptz, sale_origin text, exchange_return_id bigint,
      van_trip_id bigint, delivery_rep_id bigint, table_number text, order_type text, guest_count int,
      zatca_status text, cancel_reason text, cancelled_by bigint, cancelled_at timestamptz,
      delivery_status text, dining_course text, pager_number text, transfer_reference text,
      transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text,
      recipient_signature text, delivery_gps_lat numeric, delivery_gps_lng numeric, gps_missing_reason text,
      delivery_proof_photo text, packaging_breakdown text, is_credit_overridden boolean DEFAULT false,
      credit_override_by_user_id bigint, credit_override_reason text, terminal_id text,
      terminal_auth_code text, terminal_rrn text, card_scheme text, card_last_four text, pos_terminal_code text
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
      card_rrn text, card_auth_code text, terminal_id text, terminal_auth_code text, terminal_rrn text,
      card_scheme text, card_last_four text
    );
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_line_id bigint, product_id bigint, location_id bigint, branch_id bigint, qty numeric, quantity numeric, allocation_order int, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, sale_id bigint, sale_item_id bigint, updated_at timestamptz);
    CREATE TABLE pos_modifier_options (id bigint PRIMARY KEY, tenant_id text, component_product_id bigint, consumption_qty numeric);
    CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
    CREATE TABLE manufacturing_bom_lines (id bigint PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
    CREATE TABLE pos_audit_events (id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint, sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, invoice_type text, invoice_id bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, terminal_code text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric DEFAULT 0, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint, variance_approved_by bigint, variance_approved_at timestamptz, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), closed_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, request_key text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text DEFAULT 'cash', return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE treasury_transfers (id bigserial PRIMARY KEY, tenant_id text, from_account_id bigint, to_account_id bigint, amount numeric, journal_entry_id bigint);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), status text DEFAULT 'posted');
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric DEFAULT 0, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, product_id bigint, sale_item_id bigint, qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, allocated_tax numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, lot_id bigint, allocation_type text, quantity numeric, reversal_of_allocation_id bigint, product_id bigint, location_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, branch_id bigint, quantity numeric, remaining_quantity numeric, status text, receipt_date date, lot_number text, cost_price numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text DEFAULT 'cash', amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text DEFAULT 'cash', cash_source text DEFAULT 'cash_drawer', amount numeric, note text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, van_trip_id bigint, payment_channel text DEFAULT 'cash', amount numeric, note text);
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz DEFAULT NOW(), cancelled_at timestamptz, cash_source text DEFAULT 'cash_drawer', branch_id bigint, location_id bigint, amount numeric, title text, note text);
    CREATE TABLE held_sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, price_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, collection_status text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE restaurant_86_items (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, product_id bigint, product_name text, component_product_id bigint, is_86ed boolean DEFAULT false, reason text, auto_restore_at timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);

  await pg.exec(`
    INSERT INTO tenants (id) VALUES ('${TENANT}');
    INSERT INTO settings (tenant_id, key, value) VALUES
      ('${TENANT}', 'currency', 'EGP'),
      ('${TENANT}', 'managerPin', '"1234"');
    INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base)
      VALUES ('${TENANT}', 'EGP', 1, true);
    INSERT INTO users (id, tenant_id, username, role, is_active)
      VALUES (1, '${TENANT}', 'admin', 'admin', true);

    INSERT INTO accounting_accounts (id, tenant_id, account_id, code, name_ar, account_type, is_active, is_cash_bank, is_receivable, is_inventory) VALUES
      (1110, '${TENANT}', '${ACCOUNT}', '1110', 'الخزينة', 'asset', true, true, false, false),
      (1120, '${TENANT}', '${ACCOUNT}', '1120', 'البنك', 'asset', true, true, false, false),
      (1130, '${TENANT}', '${ACCOUNT}', '1130', 'العملاء', 'asset', true, false, true, false),
      (1140, '${TENANT}', '${ACCOUNT}', '1140', 'المخزون', 'asset', true, false, false, true),
      (2120, '${TENANT}', '${ACCOUNT}', '2120', 'ضريبة مبيعات', 'liability', true, false, false, false),
      (4100, '${TENANT}', '${ACCOUNT}', '4100', 'المبيعات', 'revenue', true, false, false, false),
      (4300, '${TENANT}', '${ACCOUNT}', '4300', 'خصومات', 'contra_revenue', true, false, false, false),
      (5100, '${TENANT}', '${ACCOUNT}', '5100', 'تكلفة المبيعات', 'expense', true, false, false, false);

    INSERT INTO accounting_settings (
      id, tenant_id, account_id, cash_account_id, bank_account_id, customer_receivable_account_id,
      inventory_account_id, sales_revenue_account_id, sales_discount_account_id, cogs_account_id, sales_tax_account_id
    ) VALUES (1, '${TENANT}', '${ACCOUNT}', 1110, 1120, 1130, 1140, 4100, 4300, 5100, 2120);

    INSERT INTO branches (id, tenant_id, name, default_stock_location_id)
      VALUES (1, '${TENANT}', 'Main', ${MAIN_LOC_ID});
    INSERT INTO stock_locations (id, tenant_id, account_id, branch_id, name, location_type, is_active) VALUES
      (${MAIN_LOC_ID}, '${TENANT}', '${ACCOUNT}', 1, 'Main warehouse', 'internal_warehouse', true),
      (${VAN_LOC_ID}, '${TENANT}', '${ACCOUNT}', 1, 'Van 1', 'van', true);
    INSERT INTO delivery_representatives (id, tenant_id, account_id, name, full_name, van_location_id, is_van_rep)
      VALUES (${REP_ID}, '${TENANT}', '${ACCOUNT}', 'Rep 7', 'Rep 7', ${VAN_LOC_ID}, true);
    INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, van_location_id, status, settlement_status, opened_at)
      VALUES (${TRIP_ID}, '${TENANT}', '${ACCOUNT}', ${REP_ID}, ${VAN_LOC_ID}, 'open', 'open', NOW());

    INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, retail_price, wholesale_price, credit_price, min_selling_price, is_active, item_type)
      VALUES (${PRODUCT_ID}, '${TENANT}', '${ACCOUNT}', 'Item 110', 100, 50, 110, 110, 110, 1, true, 'product');
    INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty)
      VALUES ('${TENANT}', '${ACCOUNT}', ${PRODUCT_ID}, 1, ${VAN_LOC_ID}, 100);
    INSERT INTO stock_movements (tenant_id, account_id, product_id, movement_type, qty, before_qty, after_qty, branch_id, location_id, unit_cost, total_cost)
      VALUES ('${TENANT}', '${ACCOUNT}', ${PRODUCT_ID}, 'opening', 100, 0, 100, 1, ${VAN_LOC_ID}, 50, 5000);
    INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, source_id, status, branch_id, location_id)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'JE-OPEN-1', NOW(), 'Opening stock', 'opening_balance', 1, 'posted', 1, ${VAN_LOC_ID});
    INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, description, debit, credit, partner_type, partner_id, branch_id, location_id) VALUES
      ('${TENANT}', 1, 1140, 'Opening inventory', 5000, 0, 'none', NULL, 1, ${VAN_LOC_ID}),
      ('${TENANT}', 1, 4100, 'Opening equity offset', 0, 5000, 'none', NULL, 1, ${VAN_LOC_ID});

    INSERT INTO customers (id, tenant_id, account_id, name, balance, credit_limit, is_credit_blocked, is_active) VALUES
      (${CUSTOMER_ID}, '${TENANT}', '${ACCOUNT}', 'Customer 3070', 0, 0, false, true),
      (${CUSTOMER_2_ID}, '${TENANT}', '${ACCOUNT}', 'Customer 3071', 0, 0, false, true);
    SELECT setval('journal_entries_id_seq', 100);
    SELECT setval('customers_id_seq', 4000);
    SELECT setval('van_sales_trips_id_seq', 100);
  `);

  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const fraudStub = { recordSuspicionEvent: async () => {}, getSummary: async () => ({}), getEvents: async () => [] };
  const vanSales = new VanSalesService(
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
  (vanSales as unknown as Record<string, unknown>).resolveSystemAuthContext = async () => adminAuth;
  (vanSales as unknown as Record<string, unknown>).verifySupervisorPin = async () => ({
    approved: true,
    supervisorId: 1,
    supervisorName: 'Admin',
  });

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
  const drawer = new CashDrawerService(db, new TransactionHelper(), posting);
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
    {} as never,
    undefined,
    undefined,
    drawer,
  );
  const integrity = new AccountingIntegrityService(db);
  return { pg, db, vanSales, sales, posting, integrity };
}

async function getCustomerBalance(db: Kysely<Database>, customerId: number): Promise<number> {
  const row = await db
    .selectFrom('customers')
    .select('balance')
    .where('id', '=', customerId)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow();
  return Number(row.balance || 0);
}

async function getJournalArLines(db: Kysely<Database>, sourceType: string, saleId: number) {
  return db
    .selectFrom('journal_entry_lines as l')
    .innerJoin('journal_entries as j', 'j.id', 'l.journal_entry_id')
    .select(['l.debit', 'l.credit', 'l.partner_type', 'l.partner_id', 'j.reversed_by_entry_id'])
    .where('j.tenant_id', '=', TENANT)
    .where('j.source_type', '=', sourceType)
    .where('j.source_id', '=', saleId)
    .where('l.account_id', '=', 1130)
    .execute();
}

async function getNetRepCustody1130(db: Kysely<Database>): Promise<number> {
  const row = await sql<{ net: string }>`
    SELECT COALESCE(SUM(l.debit - l.credit), 0) AS net
    FROM journal_entry_lines l
    JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${TENANT} AND j.status = 'posted' AND l.account_id = 1130 AND l.partner_type = 'none'
  `.execute(db);
  return Number(row.rows[0]?.net || 0);
}

async function assertIntegrityClean(integrity: AccountingIntegrityService, label: string): Promise<void> {
  const report = await integrity.runForTenant(TENANT);
  for (const code of ['CUSTOMER_GL_SUBLEDGER', 'CUSTOMER_LEDGER_CACHE', 'POSTED_JOURNAL_BALANCE', 'SALE_EDIT_NET']) {
    const check = report.checks.find((c) => c.code === code);
    assert.ok(check != null, `${label}: check ${code} must exist`);
    assert.equal(check.count, 0, `${label}: ${code} must be 0, got ${JSON.stringify(check.samples)}`);
  }
}

async function settleTripStatus(db: Kysely<Database>, posting: AccountingPostingService, expectedCash: number) {
  if (expectedCash > 0) {
    await db.transaction().execute(async (trx) => {
      await posting.postVanTripSettlement(
        trx,
        TRIP_ID,
        { expectedCash, countedCash: expectedCash, branchId: 1, locationId: VAN_LOC_ID, repId: REP_ID },
        adminAuth,
      );
    });
  }
  await db
    .updateTable('van_sales_trips')
    .set({ status: 'settled', settlement_status: 'settled' } as never)
    .where('id', '=', TRIP_ID)
    .where('tenant_id', '=', TENANT)
    .execute();
}

function buildEditPayload(qty: number, customerId: number, paymentType: 'cash' | 'credit' = 'credit') {
  return {
    customerId,
    paymentType,
    paymentChannel: paymentType,
    discount: 0,
    note: '',
    editReason: 'مضاعفة الكمية بعد المراجعة',
    managerPin: '1234',
    storeCreditUsed: 0,
    taxRate: 0,
    pricesIncludeTax: false,
    branchId: 1,
    locationId: VAN_LOC_ID,
    items: [{ productId: PRODUCT_ID, qty, unitName: 'قطعة', unitMultiplier: 1, price: 110, priceType: 'retail' }],
  };
}

/**
 * Package 2 P0-09: editing a settled trip's invoice must refuse
 * 409 VAN_TRIP_SETTLED_INVOICE_LOCKED before any stock/journal work.
 */
async function assertSettledEditRefused(sales: any, saleId: number, payload: unknown): Promise<void> {
  await assert.rejects(
    () => sales.updateSale(saleId, payload as never, adminAuth),
    (err: { code?: string; statusCode?: number }) =>
      err?.code === 'VAN_TRIP_SETTLED_INVOICE_LOCKED' && err?.statusCode === 409,
    'settled-trip edit must refuse 409 VAN_TRIP_SETTLED_INVOICE_LOCKED',
  );
}

async function main(): Promise<void> {
  // 1. Credit van sale (770): partner_id=3070 on 1130 + balance 770; post-settlement edit refused, nothing moves.
  {
    const { db, vanSales, sales, posting, integrity } = await createHarness();
    try {
      const created = await vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
        tripId: TRIP_ID,
        customerId: CUSTOMER_ID,
        paymentMethod: 'credit',
        items: [{ productId: PRODUCT_ID, qty: 7, unitPrice: 110 }],
      });
      assert.equal(created.total, 770);
      assert.equal(await getCustomerBalance(db, CUSTOMER_ID), 770, 'credit van sale must raise balance to 770');

      const saleArLines = await getJournalArLines(db, 'sale', created.saleId);
      assert.equal(saleArLines.length, 1, 'credit van sale must post one AR 1130 line');
      assert.equal(Number(saleArLines[0].debit), 770);
      assert.equal(
        saleArLines[0].partner_type,
        'customer',
        'credit van sale 1130 line must carry partner_type=customer',
      );
      assert.equal(
        Number(saleArLines[0].partner_id),
        CUSTOMER_ID,
        'credit van sale 1130 line must carry partner_id=3070',
      );
      await assertIntegrityClean(integrity, 'case1-after-create');

      await settleTripStatus(db, posting, 0);
      await assertSettledEditRefused(sales, created.saleId, buildEditPayload(14, CUSTOMER_ID, 'credit'));

      const saleAfter = await db
        .selectFrom('sales')
        .select(['total', 'payment_type', 'customer_id'])
        .where('id', '=', created.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(saleAfter.total), 770, 'refused settled-trip edit must not change the total');
      assert.equal(saleAfter.payment_type, 'credit');
      assert.equal(Number(saleAfter.customer_id), CUSTOMER_ID);
      assert.equal(
        await getCustomerBalance(db, CUSTOMER_ID),
        770,
        'refused settled-trip edit must not move the customer balance',
      );
      const editArLines = await getJournalArLines(db, 'sale_edit', created.saleId);
      assert.equal(editArLines.length, 0, 'refused settled-trip edit must post no sale_edit journal');
      await assertIntegrityClean(integrity, 'case1-after-refused-edit');
      console.log('  1. Credit van sale 770 partner_id + balance; settled edit refused 409, no mutation passed');
    } finally {
      await db.destroy();
    }
  }

  // 2. Exact production VAN-261205-0001 shape: van CASH sale (770) settled; edit to (1540) now refused.
  {
    const { db, vanSales, sales, posting, integrity } = await createHarness();
    try {
      const created = await vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
        tripId: TRIP_ID,
        customerId: CUSTOMER_ID,
        paymentMethod: 'cash',
        paidAmount: 770,
        items: [{ productId: PRODUCT_ID, qty: 7, unitPrice: 110 }],
      });
      assert.equal(created.total, 770);
      assert.equal(await getCustomerBalance(db, CUSTOMER_ID), 0, 'van cash sale must leave customer balance at 0');

      const saleArLines = await getJournalArLines(db, 'sale', created.saleId);
      assert.equal(saleArLines.length, 1);
      assert.equal(Number(saleArLines[0].debit), 770);
      assert.equal(saleArLines[0].partner_type, 'none', 'van cash sale sits in rep custody (partner_type=none)');
      assert.equal(saleArLines[0].partner_id, null);

      await settleTripStatus(db, posting, 770);
      assert.equal(await getNetRepCustody1130(db), 0, 'trip settlement must clear rep custody to 0');
      await assertIntegrityClean(integrity, 'case2-after-settle');

      // Doubling the settled invoice from 770 to 1540 is refused outright
      // (P0-09): the settlement already closed rep custody on 770.
      await assertSettledEditRefused(sales, created.saleId, buildEditPayload(14, CUSTOMER_ID, 'cash'));

      const saleAfter = await db
        .selectFrom('sales')
        .select(['total', 'payment_type', 'payment_channel', 'paid_amount'])
        .where('id', '=', created.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(saleAfter.total), 770, 'refused settled-trip edit must not change the total');
      assert.equal(
        await getCustomerBalance(db, CUSTOMER_ID),
        0,
        'refused settled-trip edit must not invent customer AR',
      );
      const editArLines = await getJournalArLines(db, 'sale_edit', created.saleId);
      assert.equal(editArLines.length, 0, 'refused settled-trip edit must post no sale_edit journal');
      assert.equal(await getNetRepCustody1130(db), 0, 'net rep custody 1130 (none) must stay 0');
      await assertIntegrityClean(integrity, 'case2-after-refused-edit');
      console.log('  2. Van cash sale 770 settled; edit refused 409, custody/balance/subledger unchanged passed');
    } finally {
      await db.destroy();
    }
  }

  // 3. Van SPLIT sale (300 cash + 470 credit = 770) settled; edit to 1540 now refused.
  {
    const { db, vanSales, sales, posting, integrity } = await createHarness();
    try {
      const created = await vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
        tripId: TRIP_ID,
        customerId: CUSTOMER_ID,
        paymentMethod: 'split',
        paidAmount: 300,
        items: [{ productId: PRODUCT_ID, qty: 7, unitPrice: 110 }],
      });
      assert.equal(await getCustomerBalance(db, CUSTOMER_ID), 470);
      await settleTripStatus(db, posting, 300);
      await assertIntegrityClean(integrity, 'case3-after-settle');

      await assertSettledEditRefused(sales, created.saleId, buildEditPayload(14, CUSTOMER_ID, 'credit'));

      const saleAfter = await db
        .selectFrom('sales')
        .select(['total'])
        .where('id', '=', created.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(saleAfter.total), 770, 'refused settled-trip edit must not change the total');
      assert.equal(
        await getCustomerBalance(db, CUSTOMER_ID),
        470,
        'refused settled-trip edit must keep the 470 credit-leg balance',
      );
      const editArLines = await getJournalArLines(db, 'sale_edit', created.saleId);
      assert.equal(editArLines.length, 0, 'refused settled-trip edit must post no sale_edit journal');
      assert.equal(await getNetRepCustody1130(db), 0, 'net rep custody must stay 0');
      await assertIntegrityClean(integrity, 'case3-after-refused-edit');
      console.log('  3. Van split sale 770 (300+470) settled; edit refused 409, subledger & GL unchanged passed');
    } finally {
      await db.destroy();
    }
  }

  // 4. Credit van sale: customer reassignment (3070 -> 3071) + doubled total attempted after settlement, refused.
  {
    const { db, vanSales, sales, posting, integrity } = await createHarness();
    try {
      const created = await vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
        tripId: TRIP_ID,
        customerId: CUSTOMER_ID,
        paymentMethod: 'credit',
        items: [{ productId: PRODUCT_ID, qty: 7, unitPrice: 110 }],
      });
      await settleTripStatus(db, posting, 0);
      await assertSettledEditRefused(sales, created.saleId, buildEditPayload(14, CUSTOMER_2_ID, 'credit'));

      const saleAfter = await db
        .selectFrom('sales')
        .select(['total', 'customer_id'])
        .where('id', '=', created.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(saleAfter.total), 770, 'refused settled-trip edit must not change the total');
      assert.equal(Number(saleAfter.customer_id), CUSTOMER_ID, 'refused edit must not reassign the customer');
      assert.equal(await getCustomerBalance(db, CUSTOMER_ID), 770, 'customer 3070 balance must stay 770');
      assert.equal(await getCustomerBalance(db, CUSTOMER_2_ID), 0, 'customer 3071 balance must stay 0');
      const editArLines = await getJournalArLines(db, 'sale_edit', created.saleId);
      assert.equal(editArLines.length, 0, 'refused settled-trip edit must post no sale_edit journal');
      await assertIntegrityClean(integrity, 'case4-refused-customer-switch');
      console.log('  4. Credit van sale customer switch after settlement refused 409, balances unchanged passed');
    } finally {
      await db.destroy();
    }
  }

  // 5. Van cash cancel leaves customer balance 0 + fail-closed missing-customer guards on credit van sales.
  {
    const { db, vanSales, sales, posting, integrity } = await createHarness();
    try {
      const created = await vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
        tripId: TRIP_ID,
        customerId: CUSTOMER_ID,
        paymentMethod: 'cash',
        paidAmount: 770,
        items: [{ productId: PRODUCT_ID, qty: 7, unitPrice: 110 }],
      });
      await sales.cancelSale(created.saleId, 'إلغاء فاتورة نقدية', '1234', adminAuth);
      assert.equal(
        await getCustomerBalance(db, CUSTOMER_ID),
        0,
        'cancelling van cash sale must not make customer balance negative',
      );
      await assertIntegrityClean(integrity, 'case5-van-cash-cancel');

      // Walk-in default name / whitespace must be refused for credit van sales.
      for (const badName of ['   ', 'عميل نقدي ميداني']) {
        await assert.rejects(
          () =>
            vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
              tripId: TRIP_ID,
              customerName: badName,
              paymentMethod: 'credit',
              items: [{ productId: PRODUCT_ID, qty: 1, unitPrice: 110 }],
            }),
          (err: { code?: string }) => err?.code === 'CREDIT_REQUIRES_CUSTOMER',
          `credit van sale with bad customerName "${badName}" must throw CREDIT_REQUIRES_CUSTOMER`,
        );
      }

      // Direct postSale on a malformed credit van sale with NULL customer_id must fail closed.
      await sql`
        INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, subtotal, total, paid_amount, status, payment_type, sale_origin, branch_id, location_id)
        VALUES (9999, ${TENANT}, ${ACCOUNT}, 'VAN-BAD-NULL', NULL, 110, 110, 0, 'posted', 'credit', 'van_sale', 1, ${VAN_LOC_ID})
      `.execute(db);
      await assert.rejects(
        () => db.transaction().execute((trx) => posting.postSale(trx, 9999, adminAuth)),
        (err: { code?: string }) => err?.code === 'VAN_CREDIT_CUSTOMER_REQUIRED',
        'postSale must fail closed when a credit van sale has customer_id = NULL',
      );
      console.log('  5. Van cash cancel + fail-closed missing-customer guards passed');
    } finally {
      await db.destroy();
    }
  }

  // 6. Partial & full van field collections on a credit van sale keep partner_id=3070 and integrity clean.
  {
    const { db, vanSales, posting, integrity } = await createHarness();
    try {
      await vanSales.executeFieldSale(REP_ID, TENANT, ACCOUNT, {
        tripId: TRIP_ID,
        customerId: CUSTOMER_ID,
        paymentMethod: 'credit',
        items: [{ productId: PRODUCT_ID, qty: 7, unitPrice: 110 }],
      });

      // Partial field collection (300) + remaining full field collection (470).
      for (const [colId, amount, expectedAfter] of [
        [501, 300, 470],
        [502, 470, 0],
      ] as const) {
        await db.transaction().execute(async (trx) => {
          await trx
            .updateTable('customers')
            .set({ balance: sql`COALESCE(balance, 0) - ${amount}` })
            .where('id', '=', CUSTOMER_ID)
            .where('tenant_id', '=', TENANT)
            .execute();
          await recordCustomerLedgerEntry(trx, {
            customerId: CUSTOMER_ID,
            entryType: 'customer_collection',
            amount: -amount,
            balanceAfter: expectedAfter,
            note: `تحصيل ميداني #${colId}`,
            referenceType: 'van_collection',
            referenceId: TRIP_ID,
            vanTripId: TRIP_ID,
            tenantId: TENANT,
            accountId: ACCOUNT,
          });
          await posting.postVanFieldCollection(
            trx,
            colId,
            {
              amount,
              customerId: CUSTOMER_ID,
              branchId: 1,
              locationId: VAN_LOC_ID,
              paymentMethod: 'cash',
              repId: REP_ID,
            },
            adminAuth,
          );
        });
        const colLines = await getJournalArLines(db, 'van_field_collection', colId);
        const creditLine = colLines.find((l) => Number(l.credit) === amount);
        assert.ok(
          creditLine && creditLine.partner_type === 'customer' && Number(creditLine.partner_id) === CUSTOMER_ID,
          `collection #${colId} Cr 1130 must carry partner_type=customer and partner_id=3070`,
        );
        assert.equal(await getCustomerBalance(db, CUSTOMER_ID), expectedAfter);
        await assertIntegrityClean(integrity, `case6-collection-${colId}`);
      }
      console.log('  6. Partial & full van field collections partner_id + integrity passed');
    } finally {
      await db.destroy();
    }
  }

  console.log('van-sale-credit-edit-subledger: ALL CASES PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
