import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { ReturnsService } from '../../src/modules/returns/returns.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { adjustClosingReturnLinesIfClosing } from '../../src/common/utils/van-late-discount.helper';

/*
New file: backend/test/critical/sale-return-cash-only.spec.ts
Pins INV-SALE-RETURN-CASH-ONLY: EVERY sale return refunds the FULL
amount in CASH from the drawer, never back to the card — regardless
of how the original purchase was paid. There is NO shop mechanism
to refund to Visa at all; the card money stays in the shop's bank
account, and recording a card leg would just move the error from
the drawer to the bank. The alternative to a cash refund is
EXCHANGE (store credit), never a card reversal. There is no
by-method toggle anywhere in the refund flow: the backend ignores
a requested refundMethod 'card' and the form offers cash only.

THE DEFECT (proven in the live trial, tenant muse2, 2026-11-15):
invoice Z-261115-16457 was 35.00 cash + 35.00 card (split payment).
Its full return ZR-261115-0614 was recorded as a 70.00 CASH refund,
but the books posted only 35.00 cash out — the old allocation rule
split the refund by original method (35 cash + 35 card reversal),
so the close showed a -35.00 "shortage" that was the SYSTEM's
error, not the cashier's; the declared 8,403.48 was the correct
drawer cash. The form was RIGHT (70.00 cash) and the books were
wrong. The fix: the refund allocation is a single cash leg for the
full refund (journal 1110 Cr 70, 1120 Cr 0, treasury -70).

WHAT THIS PINS, driving the REAL ReturnsService on PGlite (fresh
database per case; audit + idempotency stubbed, tenant foundation
stubbed as in the returns-payout-truth spec, whose schema this
reuses):
- Case 1: a full return of a 35 cash + 35 card sale (70 total, no
  tip/fee) carries refundMethod 'cash' and refundAllocations
  [{cash 70}] in the create response and on the stored document;
  treasury moves -70; the return journal credits 1110 by 70 and
  credits 1120 by nothing (no 1120 line at all).
- Case 2: a full return of a card-only sale (299.70, recorded 'by
  card' as ZR-261115-0616) also refunds in full in cash —
  [{cash 299.70}], no card leg anywhere — and the reads the dialog
  renders from (listReturns, getReturnById) carry the same cash
  allocation and refundMethod 'cash'.
- Case 3: the backend ignores a requested refundMethod 'card'
  (sent for the split sale) — the return still refunds the full
  70.00 in cash.
- Case 4: a return of an unpaid credit sale still reverses the
  receivable only ([{receivable 100}], journal 1130 Cr 100) —
  no cash is handed for goods never paid for; treasury moves 0.
- Case 5: the generic /returns path on a PAID sale linked to a
  SETTLED van trip refuses the allocated cash leg with
  RETURN_CASH_REFUND_AFTER_SETTLEMENT (400) — the same refusal
  the field-return approval already gives — and writes zero
  return / treasury / journal / stock-movement rows (the cash
  was delivered to the safe at settlement).
- Case 6: the same settled-trip sale settled as store_credit
  passes ([{store_credit 70}], treasury moves 0).
- Case 7: an UNPAID sale on a settled trip passes receivable-only
  ([{receivable 100}], treasury moves 0).
- Case 8: a paid split sale (35 cash in rep custody + 35 card) on
  an OPEN trip refunds cash in full ([{cash 70}]) sourced once:
  the 35 custody leg deducts trip cash_collected (cash_refunds
  +35, journal Cr 1130 custody 35) and only the 35 card share
  leaves the drawer (treasury -35, journal Cr 1110 35).
- Case 9: the REAL van field cash sale shape (sale_origin
  'van_sale', payment_type/channel 'cash', collection_status
  'prepaid_by_rep', paid_amount 0 and NO sale_payments row — the
  cash sits in trip custody, not on the sale) on a SETTLED trip,
  sent with the exact ReturnsWorkspace payload
  (settlementMode 'refund', refundMethod 'cash', serials,
  managerPin/forfeit/goodwill fields), is refused with the same
  code and writes nothing. Before this case the allocated leg was
  receivable-only (originalPaid 0), so the allocated-cash check
  never fired and the return minted live (ZR-261206-0631).
- Case 10: the same settled van cash sale settled as
  store_credit passes; treasury moves 0.
- Case 11: the same van cash sale on an OPEN trip passes as a
  custody-sourced cash refund ([{cash 70}], treasury 0, trip
  cash_collected 70 -> 0, cash_refunds 70, journal Cr 1130
  custody 70 and no 1110 leg, customer balance unchanged) —
  settlement then expects only what the rep still holds.
- Case 12: a settled van SPLIT sale (payment_type 'split',
  channel 'mixed', collection_status 'prepaid_by_rep',
  paid_amount 0, no sale_payments) refunded in cash is refused.
- Case 13: a POS exchange on a settled-trip card van sale whose
  remainder would leave as cash is refused at settle; the same
  exchange settled as store_credit passes.
- Case 14 (ORDERING): a settled van cash sale whose line was
  already fully returned (remaining quantity 0) is still refused
  with RETURN_CASH_REFUND_AFTER_SETTLEMENT, not the quantity
  error — the settled-trip refusal fires before the per-line
  quantity checks.
- Case 15: the same fully-returned settled sale, settled as
  store_credit (no cash leg), is refused with
  RETURN_QTY_EXCEEDED — the ordering fix must not swallow
  genuine quantity errors for non-cash settlements.
*/

const ADMIN = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: [],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    CREATE TABLE tenants (id text PRIMARY KEY);
    INSERT INTO tenants VALUES ('t1');
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, default_stock_location_id bigint);
    INSERT INTO branches VALUES (1, 't1', 'Main', 1);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, name text, location_type text);
    INSERT INTO stock_locations VALUES (1, 't1', 1, 'Main Store', 'branch_stock');
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text,
      name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT '', account_group text DEFAULT '',
      normal_balance text DEFAULT '', is_active boolean DEFAULT true, is_system boolean DEFAULT false,
      allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false,
      is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false,
      is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      CONSTRAINT uq_acct_tenant_code UNIQUE (tenant_id, code));
    CREATE TABLE accounting_settings (id bigint, tenant_id text, account_id text, cash_account_id bigint,
      bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
      inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
      cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
      purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
      lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text,
      period_number int, start_date date, end_date date);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint,
      status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint,
      posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint,
      reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text,
      dedup_key text, cash_flow_category text);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint,
      tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
      partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text,
      barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0,
      is_active boolean DEFAULT true, track_serials boolean DEFAULT false, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE customers (id bigint, tenant_id text, name text, balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, updated_at timestamptz, address text, metadata text, customer_type text);
    CREATE TABLE customer_ledger (van_trip_id bigint, id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
      entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_loyalty_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
      points_change numeric, balance_after numeric, action_type text, sale_id bigint, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE suppliers (id bigint, tenant_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, doc_no text, supplier_id bigint);
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, entry_type text,
      amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint,
      status text, total numeric, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0,
      discount numeric DEFAULT 0, tax_amount numeric DEFAULT 0, subtotal numeric DEFAULT 0,
      prices_include_tax boolean DEFAULT false, payment_type text, payment_channel text,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-01',
      exchange_return_id bigint, tip_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0,
      delivery_fee_mode text, service_charge numeric DEFAULT 0, delivery_status text,
      delivery_rep_id bigint, collection_status text, order_type text,
      delivery_signature text, delivery_photo_url text, delivery_gps_lat numeric, delivery_gps_lng numeric,
      delivery_notes text, settled_at timestamptz, settled_by bigint, updated_at timestamptz, sale_origin text, van_trip_id bigint);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, status text,
      returns_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0,
      cash_refunds numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE sale_items (id bigint PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, product_id bigint,
      product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric,
      net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0,
      cost_price numeric DEFAULT 0, unit_multiplier numeric DEFAULT 1, serials text, modifiers text);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint,
      payment_channel text, amount numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_line_stock_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_line_id bigint, product_id bigint, quantity numeric, allocation_order int, location_id bigint);
    CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_id bigint, sale_item_id bigint, product_id bigint, batch_id bigint, qty numeric);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE import_sale_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_id bigint, sale_item_id bigint, product_id bigint, quantity numeric, allocation_type text,
      reversal_of_allocation_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, status text,
      remaining_quantity numeric, location_id bigint, receipt_date date, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text,
      invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, note text,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-02',
      exchange_return_id bigint, exchange_sale_id bigint,
      exchange_tip_relief numeric(15, 3), exchange_courier_relief numeric(15, 3),
      tip_relief numeric(15, 3), courier_relief numeric(15, 3),
      forfeited_header_discount numeric(15, 3), goodwill_amount numeric(15, 3), goodwill_reason text, header_discount_mode text);
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint,
      product_id bigint, product_name text, qty numeric, unit_total numeric, line_total numeric,
      allocated_tax numeric, cost_price numeric, sale_item_id bigint, purchase_item_id bigint);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric,
      reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, serial_number text,
      imei_2 text, status text, product_id bigint, purchase_id bigint, purchase_item_id bigint, sale_id bigint,
      sale_item_id bigint, location_id bigint, branch_id bigint, cost_price numeric, warranty_end_date date, notes text, updated_at timestamptz);
    CREATE TABLE pharmacy_drugs (id bigserial PRIMARY KEY, tenant_id text, product_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint,
      batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL,
      unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150),
      status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text,
      amount numeric, note text, reference_type text, reference_id bigint, return_document_id bigint,
      branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      opened_by bigint, status text, branch_id bigint, location_id bigint, expected_cash numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, is_active boolean DEFAULT true, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
    CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, status text, updated_at timestamptz);
    INSERT INTO accounting_settings VALUES
      (1,'t1','a1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
  `);
  for (const code of [1110, 1120, 1130, 1140, 1150, 2110, 2120, 4100, 4200, 4300, 4400, 5100, 2150]) {
    await pg.query('INSERT INTO accounting_accounts(id,tenant_id,account_id,code) VALUES ($1,$2,$3,$4)', [
      code,
      't1',
      'a1',
      String(code),
    ]);
  }
  return { pg, db };
}

function makeServices(db: Kysely<Database>): ReturnsService {
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const auditStub = { log: async () => undefined, logWithExecutor: async () => undefined };
  const idempotencyStub = { check: async () => null, commitOperation: async () => undefined };
  return new ReturnsService(
    db as any,
    new TransactionHelper(),
    auditStub as any,
    posting as any,
    idempotencyStub as any,
  );
}

async function seedBase(db: Kysely<Database>): Promise<void> {
  await sql`INSERT INTO settings VALUES ('t1', 'currency', 'EGP')`.execute(db);
  await sql`INSERT INTO settings VALUES ('t1', 'managerPin', '"2468"')`.execute(db);
  const adminRecord = await createPasswordRecord('admin-pass');
  await sql`INSERT INTO users VALUES (1, 't1', 'admin', 1, 'admin', ${adminRecord.hash}, ${adminRecord.salt}, true)`.execute(
    db,
  );
  await sql`INSERT INTO users VALUES (2, 't1', 'cashier', 1, 'cashier', '', '', true)`.execute(db);
  await sql`INSERT INTO cashier_shifts VALUES (1, 't1', 'a1', 'SHIFT-1', 1, 'open', 1, 1, 0, NOW())`.execute(db);
  await sql`INSERT INTO products VALUES (10, 't1', 'a1', 'Widget', '', '', '', 100, 0, 10, true, false, NOW())`.execute(
    db,
  );
  await sql`INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty, updated_at) VALUES ('t1', 'a1', 10, 1, 1, 100, 0, NOW())`.execute(
    db,
  );
  await sql`INSERT INTO customers VALUES (25, 't1', 'Cash customer', 0, 0, 0, 0, false, NOW())`.execute(db);
}

/* The live-trial shape: one unit at 70, paid 35 cash + 35 card,
   no tip / fee / service, so the full return refunds exactly 70. */
async function seedSplitSale(db: Kysely<Database>): Promise<number> {
  await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, delivery_fee_mode, service_charge)
    VALUES (1, 't1', 'a1', 'S-1', 25, 'posted', 70, 70, 0, 0, 0, 70, false, 'cash', 'cash', 1, 1, 0, 0, NULL, 0)`.execute(
    db,
  );
  await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier)
    VALUES (10, 't1', 'a1', 1, 10, 'Widget', 1, 70, 70, 70, 70, 0, 0, 0, 1)`.execute(db);
  await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1', 'a1', 1, 'cash', 35)`.execute(
    db,
  );
  await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1', 'a1', 1, 'card', 35)`.execute(
    db,
  );
  return 1;
}

/* The card-only trial shape (ZR-261115-0616): one unit at 299.70,
   paid wholly by card — its return must still be cash in full. */
async function seedCardSale(db: Kysely<Database>): Promise<number> {
  await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, delivery_fee_mode, service_charge)
    VALUES (1, 't1', 'a1', 'S-1', 25, 'posted', 299.70, 299.70, 0, 0, 0, 299.70, false, 'cash', 'card', 1, 1, 0, 0, NULL, 0)`.execute(
    db,
  );
  await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier)
    VALUES (10, 't1', 'a1', 1, 10, 'Widget', 1, 299.70, 299.70, 299.70, 299.70, 0, 0, 0, 1)`.execute(db);
  await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1', 'a1', 1, 'card', 299.70)`.execute(
    db,
  );
  return 1;
}

/* An unpaid credit sale: one unit at 100, nothing paid, the whole
   100 still owed — its return reverses the receivable, no cash. */
async function seedCreditSale(db: Kysely<Database>): Promise<number> {
  await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, delivery_fee_mode, service_charge)
    VALUES (1, 't1', 'a1', 'S-1', 25, 'posted', 100, 0, 0, 0, 0, 100, false, 'credit', 'credit', 1, 1, 0, 0, NULL, 0)`.execute(
    db,
  );
  await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier)
    VALUES (10, 't1', 'a1', 1, 10, 'Widget', 1, 100, 100, 100, 100, 0, 0, 0, 1)`.execute(db);
  return 1;
}

/* Link sale 1 to van trip 7 in the given status. */
async function attachTrip(db: Kysely<Database>, status: 'open' | 'settled', cashCollected = 0): Promise<void> {
  await sql`INSERT INTO van_sales_trips (id, tenant_id, status, returns_amount, cash_collected, cash_refunds, updated_at)
    VALUES (7, 't1', ${status}, 0, ${cashCollected}, 0, NOW())`.execute(db);
  await sql`UPDATE sales SET van_trip_id = 7 WHERE id = 1`.execute(db);
}

async function tripCounters(db: Kysely<Database>): Promise<Record<string, number>> {
  const row = await sql<{ returns_amount: string; cash_collected: string; cash_refunds: string }>`
    SELECT returns_amount, cash_collected, cash_refunds FROM van_sales_trips WHERE id = 7`.execute(db);
  return {
    returnsAmount: Number(row.rows[0].returns_amount),
    cashCollected: Number(row.rows[0].cash_collected),
    cashRefunds: Number(row.rows[0].cash_refunds),
  };
}

/* A prior full return that already consumed sale line 10 (qty 1):
 * the generic return history for sale 1 now shows remaining 0. */
async function seedPriorFullReturn(db: Kysely<Database>): Promise<void> {
  await sql`INSERT INTO return_documents (id, tenant_id, account_id, doc_no, return_type, invoice_id, settlement_mode, refund_method, refund_allocations, total)
    VALUES (1, 't1', 'a1', 'ZR-PRIOR', 'sale', 1, 'refund', 'cash', '[{"tender":"cash","amount":70}]', 70)`.execute(db);
  await sql`INSERT INTO return_items (tenant_id, account_id, return_document_id, product_id, product_name, qty, unit_total, line_total, allocated_tax, cost_price, sale_item_id)
    VALUES ('t1', 'a1', 1, 10, 'Widget', 1, 70, 70, 0, 0, 10)`.execute(db);
}

/* The REAL van field-sale shape: execute-field-sale-internal
   inserts paid_amount 0 for cash/split (only card/instapay stamp
   paid_amount = total) and writes a sale_payments row ONLY for
   card/instapay — field cash lives in van_sales_trips.cash_collected
   until settlement. No sale_payments row is seeded here on purpose. */
async function seedVanFieldSale(db: Kysely<Database>, paymentType: 'cash' | 'split' | 'card'): Promise<number> {
  const channel = paymentType === 'cash' ? 'cash' : paymentType === 'card' ? 'card' : 'mixed';
  const collection = paymentType === 'card' ? 'settled_to_bank' : 'prepaid_by_rep';
  const paid = paymentType === 'card' ? 70 : 0;
  await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, delivery_fee_mode, service_charge, collection_status, sale_origin, delivery_rep_id)
    VALUES (1, 't1', 'a1', 'VAN-261203-0003', 25, 'posted', 70, ${paid}, 0, 0, 0, 70, false, ${paymentType}, ${channel}, 1, 1, 0, 0, NULL, 0, ${collection}, 'van_sale', 3)`.execute(
    db,
  );
  await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier)
    VALUES (10, 't1', 'a1', 1, 10, 'Widget', 1, 70, 70, 70, 70, 0, 0, 0, 1)`.execute(db);
  if (paymentType === 'card') {
    await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1', 'a1', 1, 'card', 70)`.execute(
      db,
    );
  }
  return 1;
}

/* The exact payload ReturnsWorkspace.createMutation sends
   (frontend/src/features/returns/components/ReturnsWorkspace.tsx):
   every field, including the undefined optional ones. */
function supervisorReturnPayload(settlementMode: 'refund' | 'store_credit'): Record<string, unknown> {
  return {
    type: 'sale',
    invoiceId: 1,
    items: [
      {
        productId: 10,
        productName: 'Widget',
        qty: 1,
        saleItemId: 10,
        serials: [],
        purchaseItemId: undefined,
      },
    ],
    settlementMode,
    refundMethod: 'cash',
    note: 'spec return',
    managerPin: undefined,
    forfeitHeaderDiscount: undefined,
    goodwillRefundAmount: undefined,
    goodwillRefundReason: undefined,
  };
}

async function countRows(db: Kysely<Database>, table: string): Promise<number> {
  const row = await sql<{ c: string }>`SELECT COUNT(*) AS c FROM ${sql.table(table)}`.execute(db);
  return Number(row.rows[0].c);
}

async function returnDoc(db: Kysely<Database>, id: number): Promise<any> {
  return db.selectFrom('return_documents').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

function parseAllocations(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function treasurySum(db: Kysely<Database>, txnType: string): Promise<number> {
  const row = await sql<{
    s: string;
  }>`SELECT COALESCE(SUM(amount), 0) AS s FROM treasury_transactions WHERE txn_type = ${txnType}`.execute(db);
  return Number(row.rows[0].s);
}

async function journalBySource(
  pg: PGlite,
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Map<string, { debit: number; credit: number }>> {
  const entries = (await (db as any)
    .selectFrom('journal_entries')
    .select('id')
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .execute()) as Array<{ id: number }>;
  assert.equal(entries.length, 1, `expected exactly one ${sourceType} journal for ${sourceId}`);
  const rows = await pg.query<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l JOIN accounting_accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1`,
    [Number(entries[0].id)],
  );
  const byCode = new Map<string, { debit: number; credit: number }>();
  for (const row of rows.rows) byCode.set(row.code, { debit: Number(row.debit), credit: Number(row.credit) });
  return byCode;
}

async function createFullReturn(
  returns: ReturnsService,
  saleId: number,
  unitPrice: number,
  refundMethod: 'cash' | 'card',
  settlementMode: 'refund' | 'store_credit' = 'refund',
): Promise<Record<string, unknown>> {
  const result = (await returns.createReturn(
    {
      type: 'sale',
      invoiceId: saleId,
      note: 'spec return',
      items: [{ productId: 10, productName: 'Widget', qty: 1, saleItemId: 10 }],
      settlementMode,
      refundMethod,
    } as never,
    ADMIN,
  )) as unknown as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.refundTotal, unitPrice);
  return result;
}

async function seedLateDiscount(
  db: Kysely<Database>,
  amount: number,
  cash: number,
  credit: number,
  electronic: number,
): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS van_late_discounts (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, amount numeric, cash_amount numeric, credit_amount numeric, electronic_amount numeric)`.execute(
    db,
  );
  await sql`INSERT INTO van_late_discounts (tenant_id, sale_id, amount, cash_amount, credit_amount, electronic_amount) VALUES ('t1', 1, ${amount}, ${cash}, ${credit}, ${electronic})`.execute(
    db,
  );
}

async function main(): Promise<void> {
  // Case 1 — split-paid sale (35 cash + 35 card), full return:
  // ONE cash leg for the full 70; the journal credits cash 1110
  // by 70 and bank 1120 by nothing; treasury moves -70.
  {
    const { pg, db } = await makeDb();
    try {
      await seedBase(db);
      await seedSplitSale(db);
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 70, 'cash');
      assert.equal(result.refundMethod, 'cash');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 70 }]);
      const doc = await returnDoc(db, Number(result.id));
      assert.equal(doc.refund_method, 'cash');
      assert.deepEqual(parseAllocations(doc.refund_allocations), [{ tender: 'cash', amount: 70 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), -70);
      const journal = await journalBySource(pg, db, 'sales_return', Number(result.id));
      assert.equal(journal.get('4400')?.debit, 70);
      assert.equal(journal.get('1110')?.credit, 70);
      assert.equal(journal.get('1120'), undefined, 'no bank leg: the card money stays in the shop bank account');
    } finally {
      await db.destroy();
    }
  }

  // Case 2 — card-only sale (299.70), full return: cash in full
  // too, no card leg anywhere; the reads the dialog renders from
  // carry the same cash allocation and refundMethod 'cash'.
  {
    const { pg, db } = await makeDb();
    try {
      await seedBase(db);
      await seedCardSale(db);
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 299.7, 'cash');
      assert.equal(result.refundMethod, 'cash');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 299.7 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), -299.7);
      const journal = await journalBySource(pg, db, 'sales_return', Number(result.id));
      assert.equal(journal.get('4400')?.debit, 299.7);
      assert.equal(journal.get('1110')?.credit, 299.7);
      assert.equal(journal.get('1120'), undefined, 'no bank leg on a card-only return either');
      const listed = (await returns.listReturns({}, ADMIN)) as unknown as { returns: Array<Record<string, unknown>> };
      const row = listed.returns.find((entry) => String(entry.id) === String(result.id));
      assert.ok(row, 'created return must appear in listReturns');
      assert.equal(row.refundMethod, 'cash');
      assert.deepEqual(parseAllocations((row as Record<string, unknown>).refundAllocations), [
        { tender: 'cash', amount: 299.7 },
      ]);
      const detail = (await returns.getReturnById(Number(result.id), ADMIN)) as unknown as {
        returnDocument: Record<string, unknown>;
      };
      assert.equal(detail.returnDocument.refundMethod, 'cash');
      assert.deepEqual(parseAllocations(detail.returnDocument.refundAllocations), [{ tender: 'cash', amount: 299.7 }]);
      assert.equal(detail.returnDocument.refundTotal, 299.7);
    } finally {
      await db.destroy();
    }
  }

  // Case 3 — the backend ignores a requested refundMethod 'card':
  // the split sale still refunds the full 70.00 in cash.
  {
    const { pg, db } = await makeDb();
    try {
      await seedBase(db);
      await seedSplitSale(db);
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 70, 'card');
      assert.equal(result.refundMethod, 'cash');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 70 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), -70);
      const journal = await journalBySource(pg, db, 'sales_return', Number(result.id));
      assert.equal(journal.get('1110')?.credit, 70);
      assert.equal(journal.get('1120'), undefined);
    } finally {
      await db.destroy();
    }
  }

  // Case 4 — unpaid credit sale: the return reverses the
  // receivable only ([{receivable 100}], journal 1130 Cr 100) —
  // no cash is handed for goods never paid for; treasury moves 0.
  {
    const { pg, db } = await makeDb();
    try {
      await seedBase(db);
      await seedCreditSale(db);
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 100, 'cash');
      assert.equal(result.refundMethod, 'receivable');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'receivable', amount: 100 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), 0);
      const journal = await journalBySource(pg, db, 'sales_return', Number(result.id));
      assert.equal(journal.get('4400')?.debit, 100);
      assert.equal(journal.get('1130')?.credit, 100);
      assert.equal(journal.get('1110'), undefined, 'no cash leg on an unpaid return');
      assert.equal(journal.get('1120'), undefined);
    } finally {
      await db.destroy();
    }
  }

  // Case 5 — paid sale on a SETTLED van trip, generic /returns
  // path: the allocated cash leg is refused with the dedicated
  // code and nothing is written (restock rolls back too).
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedSplitSale(db);
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      await assert.rejects(
        returns.createReturn(
          {
            type: 'sale',
            invoiceId: 1,
            note: 'spec return',
            items: [{ productId: 10, productName: 'Widget', qty: 1, saleItemId: 10 }],
            settlementMode: 'refund',
            refundMethod: 'cash',
          } as never,
          ADMIN,
        ),
        (error: any) => {
          assert.equal(error?.code, 'RETURN_CASH_REFUND_AFTER_SETTLEMENT');
          assert.equal(error?.statusCode, 400);
          return true;
        },
      );
      assert.equal(await countRows(db, 'return_documents'), 0, 'no return document on refusal');
      assert.equal(await countRows(db, 'return_items'), 0, 'no return items on refusal');
      assert.equal(await countRows(db, 'treasury_transactions'), 0, 'no treasury row on refusal');
      assert.equal(await countRows(db, 'journal_entries'), 0, 'no journal on refusal');
      assert.equal(await countRows(db, 'stock_movements'), 0, 'restock rolled back on refusal');
      const product = await sql<{ stock_qty: string }>`SELECT stock_qty FROM products WHERE id = 10`.execute(db);
      assert.equal(Number(product.rows[0].stock_qty), 100, 'stock unchanged on refusal');
    } finally {
      await db.destroy();
    }
  }

  // Case 6 — same settled-trip paid sale, store_credit
  // settlement: no cash leg, so it passes; treasury moves 0.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedSplitSale(db);
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 70, 'cash', 'store_credit');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'store_credit', amount: 70 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), 0);
    } finally {
      await db.destroy();
    }
  }

  // Case 7 — unpaid credit sale on a settled trip:
  // receivable-only, no cash leg, passes; treasury moves 0.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedCreditSale(db);
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 100, 'cash');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'receivable', amount: 100 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), 0);
    } finally {
      await db.destroy();
    }
  }

  // Case 8 — paid split sale on an OPEN trip: cash refund in
  // full, sourced once — 35 from rep custody, 35 from the drawer.
  {
    const { pg, db } = await makeDb();
    try {
      await seedBase(db);
      await seedSplitSale(db);
      await attachTrip(db, 'open', 35);
      const returns = makeServices(db);
      const result = await createFullReturn(returns, 1, 70, 'cash');
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 70 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), -35);
      assert.deepEqual(await tripCounters(db), { returnsAmount: 70, cashCollected: 0, cashRefunds: 35 });
      const journal = await journalBySource(pg, db, 'sales_return', Number(result.id));
      assert.equal(journal.get('1130')?.credit, 35, 'custody leg credits pooled rep custody');
      assert.equal(journal.get('1110')?.credit, 35, 'only the card share credits drawer cash');
    } finally {
      await db.destroy();
    }
  }

  // Case 9 — REAL van cash shape on a SETTLED trip, exact
  // supervisor payload: refused, nothing written. This is the
  // live ZR-261206-0631 bypass (paid_amount 0, no sale_payments,
  // so the allocation was receivable-only).
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'cash');
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      await assert.rejects(returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN), (error: any) => {
        assert.equal(error?.code, 'RETURN_CASH_REFUND_AFTER_SETTLEMENT');
        assert.equal(error?.statusCode, 400);
        assert.match(String(error?.message || ''), /بعد تسوية الرحلة/);
        return true;
      });
      assert.equal(await countRows(db, 'return_documents'), 0, 'no return document on refusal');
      assert.equal(await countRows(db, 'return_items'), 0, 'no return items on refusal');
      assert.equal(await countRows(db, 'treasury_transactions'), 0, 'no treasury row on refusal');
      assert.equal(await countRows(db, 'journal_entries'), 0, 'no journal on refusal');
      assert.equal(await countRows(db, 'customer_ledger'), 0, 'no customer ledger row on refusal');
      assert.equal(await countRows(db, 'stock_movements'), 0, 'restock rolled back on refusal');
    } finally {
      await db.destroy();
    }
  }

  // Case 10 — same settled van cash sale, store_credit: passes.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'cash');
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      const result = (await returns.createReturn(
        supervisorReturnPayload('store_credit') as never,
        ADMIN,
      )) as unknown as Record<string, unknown>;
      assert.equal(result.ok, true);
      // The field-cash leg is recognized as paid, so store-credit
      // settlement allocates store credit (not a receivable
      // reversal); it is not refused and no cash leaves the
      // treasury or the settled trip custody.
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'store_credit', amount: 70 }]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), 0);
      assert.equal(await countRows(db, 'return_documents'), 1);
    } finally {
      await db.destroy();
    }
  }

  // Case 11 — same van cash sale on an OPEN trip: custody-sourced
  // cash refund, deducted exactly once.
  {
    const { pg, db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'cash');
      await attachTrip(db, 'open', 70);
      const returns = makeServices(db);
      const result = (await returns.createReturn(
        supervisorReturnPayload('refund') as never,
        ADMIN,
      )) as unknown as Record<string, unknown>;
      assert.equal(result.ok, true);
      assert.deepEqual(parseAllocations(result.refundAllocations), [{ tender: 'cash', amount: 70 }]);
      assert.equal(await countRows(db, 'return_documents'), 1);
      assert.equal(await treasurySum(db, 'sale_return_refund'), 0, 'no drawer deduction');
      assert.deepEqual(await tripCounters(db), { returnsAmount: 70, cashCollected: 0, cashRefunds: 70 });
      const journal = await journalBySource(pg, db, 'sales_return', Number(result.id));
      assert.equal(journal.get('1130')?.credit, 70, 'custody leg credits pooled rep custody');
      assert.equal(journal.get('1110'), undefined, 'no drawer-cash leg');
      const cust = await sql<{ balance: string }>`SELECT balance FROM customers WHERE id = 25`.execute(db);
      assert.equal(Number(cust.rows[0].balance), 0, 'customer balance unchanged by a cash refund');
    } finally {
      await db.destroy();
    }
  }

  // Case 12 — settled van SPLIT sale (cash collected in the
  // field, paid_amount 0): cash refund refused.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'split');
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      await assert.rejects(
        returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN),
        (error: any) => error?.code === 'RETURN_CASH_REFUND_AFTER_SETTLEMENT' && error?.statusCode === 400,
      );
      assert.equal(await countRows(db, 'return_documents'), 0, 'no return document on refusal');
    } finally {
      await db.destroy();
    }
  }

  // Case 14 — ORDERING: the settled van cash sale was already
  // fully returned, so its remaining quantity is 0. The attempt
  // must still be refused with the post-settlement code — before
  // the ordering fix the per-line quantity check fired first and
  // the supervisor saw only the raw English quantity sentence.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'cash');
      await attachTrip(db, 'settled');
      await seedPriorFullReturn(db);
      const returns = makeServices(db);
      await assert.rejects(returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN), (error: any) => {
        assert.equal(error?.code, 'RETURN_CASH_REFUND_AFTER_SETTLEMENT');
        assert.equal(error?.statusCode, 400);
        assert.match(String(error?.message || ''), /بعد تسوية الرحلة/);
        return true;
      });
      assert.equal(await countRows(db, 'return_documents'), 1, 'no new return document on refusal');
      assert.equal(await countRows(db, 'return_items'), 1, 'no new return items on refusal');
      assert.equal(await countRows(db, 'treasury_transactions'), 0, 'no treasury row on refusal');
      assert.equal(await countRows(db, 'journal_entries'), 0, 'no journal on refusal');
    } finally {
      await db.destroy();
    }
  }

  // Case 15 — the ordering fix must not swallow genuine quantity
  // errors: the same fully-returned settled sale, settled as
  // store_credit (no cash leg), is refused with the quantity code.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'cash');
      await attachTrip(db, 'settled');
      await seedPriorFullReturn(db);
      const returns = makeServices(db);
      await assert.rejects(
        returns.createReturn(supervisorReturnPayload('store_credit') as never, ADMIN),
        (error: any) => {
          assert.equal(error?.code, 'RETURN_QTY_EXCEEDED');
          assert.equal(error?.statusCode, 400);
          return true;
        },
      );
      assert.equal(await countRows(db, 'return_documents'), 1, 'no new return document on quantity refusal');
    } finally {
      await db.destroy();
    }
  }

  // Case 13 — POS exchange on a settled-trip card van sale: a
  // cash remainder is refused at settle (the whole transaction
  // rolls back); a store_credit remainder passes.
  for (const requested of ['cash', 'store_credit'] as const) {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'card');
      await attachTrip(db, 'settled');
      const returns = makeServices(db);
      const runExchange = () =>
        db.transaction().execute(async (trx) => {
          const context = await returns.prepareExchangeReturn(
            trx as never,
            {
              type: 'sale',
              invoiceId: 1,
              managerPin: undefined,
              note: 'استبدال فوري ذري',
              items: [{ productId: 10, qty: 1, saleItemId: 10, serials: [] }],
            } as never,
            ADMIN,
          );
          return returns.settleExchangeReturn(trx as never, context, 40, requested, ADMIN, undefined);
        });
      if (requested === 'cash') {
        await assert.rejects(
          runExchange(),
          (error: any) => error?.code === 'RETURN_CASH_REFUND_AFTER_SETTLEMENT' && error?.statusCode === 400,
        );
        assert.equal(await countRows(db, 'return_documents'), 0, 'exchange return rolled back on refusal');
        assert.equal(await countRows(db, 'treasury_transactions'), 0, 'no treasury row on refusal');
      } else {
        const settlement = await runExchange();
        assert.equal(Number(settlement.refundAmount), 30);
        assert.equal(await treasurySum(db, 'sale_return_refund'), 0);
      }
    } finally {
      await db.destroy();
    }
  }

  // Cases 16-20 (Claude PR94): generic /returns caps NET of late discount.
  // 16: van cash 70, late cash 30, open trip custody 40 -> refund 40 custody.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'cash');
      await attachTrip(db, 'open', 40);
      await seedLateDiscount(db, 30, 30, 0, 0);
      const returns = makeServices(db);
      const preview: any = await returns.previewReturnRelief(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(preview.goodsTotal, 40, 'preview nets late discount');
      const result: any = await returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(result.refundTotal, 40);
      assert.deepEqual(parseAllocations((await returnDoc(db, result.returnId ?? result.id ?? 1)).refund_allocations), [
        { tender: 'cash', amount: 40 },
      ]);
      assert.equal(await treasurySum(db, 'sale_return_refund'), 0, 'custody-sourced, drawer untouched');
      const counters = await tripCounters(db);
      assert.equal(counters.cashCollected, 0, 'custody 40 -> 0, never negative');
    } finally {
      await db.destroy();
    }
  }
  // 17: credit 100, late credit 40 -> receivable 60 only.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedCreditSale(db);
      await seedLateDiscount(db, 40, 0, 40, 0);
      const returns = makeServices(db);
      const result: any = await returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(result.refundTotal, 60);
      assert.deepEqual(parseAllocations((await returnDoc(db, 1)).refund_allocations), [
        { tender: 'receivable', amount: 60 },
      ]);
    } finally {
      await db.destroy();
    }
  }
  // 18: card/electronic 70, late electronic 30, store_credit -> 40.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'card');
      await attachTrip(db, 'settled');
      await seedLateDiscount(db, 30, 0, 0, 30);
      const returns = makeServices(db);
      const result: any = await returns.createReturn(supervisorReturnPayload('store_credit') as never, ADMIN);
      assert.equal(result.refundTotal, 40);
      assert.deepEqual(parseAllocations((await returnDoc(db, 1)).refund_allocations), [
        { tender: 'store_credit', amount: 40 },
      ]);
    } finally {
      await db.destroy();
    }
  }
  // 19: partial unit pricing net: 2x50 cash paid 100, late cash 40 -> 30 + 30.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, service_charge) VALUES (1,'t1','a1','S-1',25,'posted',100,100,0,0,0,100,false,'cash','cash',1,1,0,0,0)`.execute(
        db,
      );
      await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier) VALUES (10,'t1','a1',1,10,'Widget',2,50,100,50,100,0,0,0,1)`.execute(
        db,
      );
      await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1','a1',1,'cash',100)`.execute(
        db,
      );
      await seedLateDiscount(db, 40, 40, 0, 0);
      const returns = makeServices(db);
      const payload = supervisorReturnPayload('refund');
      const first: any = await returns.createReturn(payload as never, ADMIN);
      assert.equal(first.refundTotal, 30, 'first unit at net 30, not gross 50');
      const second: any = await returns.createReturn(payload as never, ADMIN);
      assert.equal(second.refundTotal, 30, 'second unit also 30, cumulative 60');
    } finally {
      await db.destroy();
    }
  }
  // 20: split 70 cash + 30 credit, late 40 (cash first) -> cash 30 + receivable 30.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, service_charge) VALUES (1,'t1','a1','S-1',25,'posted',100,70,0,0,0,100,false,'split','mixed',1,1,0,0,0)`.execute(
        db,
      );
      await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier) VALUES (10,'t1','a1',1,10,'Widget',1,100,100,100,100,0,0,0,1)`.execute(
        db,
      );
      await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1','a1',1,'cash',70)`.execute(
        db,
      );
      await seedLateDiscount(db, 40, 40, 0, 0);
      const returns = makeServices(db);
      const result: any = await returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(result.refundTotal, 60);
      const allocs = parseAllocations((await returnDoc(db, 1)).refund_allocations) as Array<{
        tender: string;
        amount: number;
      }>;
      assert.equal(allocs.find((a) => a.tender === 'cash')?.amount, 30);
      assert.equal(allocs.find((a) => a.tender === 'receivable')?.amount, 30);
    } finally {
      await db.destroy();
    }
  }

  // 21: exchange on electronic sale with late discount: credit is net 40.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await seedVanFieldSale(db, 'card');
      await attachTrip(db, 'settled');
      await seedLateDiscount(db, 30, 0, 0, 30);
      const returns = makeServices(db);
      const settlement: any = await db.transaction().execute(async (trx) => {
        const context: any = await returns.prepareExchangeReturn(
          trx as never,
          {
            type: 'sale',
            invoiceId: 1,
            note: 'استبدال',
            items: [{ productId: 10, qty: 1, saleItemId: 10, serials: [] }],
          } as never,
          ADMIN,
        );
        assert.equal(Number(context.total), 40, 'exchange credit nets late discount');
        return returns.settleExchangeReturn(trx as never, context, 40, 'store_credit', ADMIN, undefined);
      });
      assert.equal(Number(settlement.refundAmount), 0);
    } finally {
      await db.destroy();
    }
  }

  // Cases 22-24 (Claude PR94 remaining item 3, office rounding):
  // three separate 1x10 lines, late discount 10 => net goods 20.
  // Each line scales to 6.67; together they read 20.01 against a
  // 20 cap. The return that closes the invoice takes the exact
  // remainder, and preview equals execution — in one document and
  // sequentially.
  const seedThreeLinesLate = async (db: Kysely<Database>): Promise<void> => {
    await seedBase(db);
    await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, service_charge) VALUES (1,'t1','a1','S-1',25,'posted',30,30,0,0,0,30,false,'cash','cash',1,1,0,0,0)`.execute(
      db,
    );
    for (const lineId of [10, 11, 12]) {
      await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier) VALUES (${lineId},'t1','a1',1,10,'Widget',1,10,10,10,10,0,0,0,1)`.execute(
        db,
      );
    }
    await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1','a1',1,'cash',30)`.execute(
      db,
    );
    await seedLateDiscount(db, 10, 10, 0, 0);
  };
  const threeLinePayload = (lineIds: number[]): Record<string, unknown> => ({
    type: 'sale',
    invoiceId: 1,
    items: lineIds.map((saleItemId) => ({ productId: 10, productName: 'Widget', qty: 1, saleItemId, serials: [] })),
    settlementMode: 'refund',
    refundMethod: 'cash',
    note: 'spec return',
  });
  // 22: all three lines in one document: preview 20, execution 20.
  {
    const { db } = await makeDb();
    try {
      await seedThreeLinesLate(db);
      const returns = makeServices(db);
      const preview: any = await returns.previewReturnRelief(threeLinePayload([10, 11, 12]) as never, ADMIN);
      assert.equal(preview.goodsTotal, 20, 'preview closing total is the exact remainder, not 20.01');
      const result: any = await returns.createReturn(threeLinePayload([10, 11, 12]) as never, ADMIN);
      assert.equal(result.refundTotal, 20, 'execution equals preview at exactly 20');
      const doc = await returnDoc(db, 1);
      assert.equal(Number(doc.total), 20);
      const items = await (db as any).selectFrom('return_items').select(['line_total']).execute();
      assert.equal(
        items.reduce((sum: number, row: any) => sum + Number(row.line_total), 0),
        20,
        'stored return lines sum to the exact remainder',
      );
    } finally {
      await db.destroy();
    }
  }
  // 23: sequential: 6.67 + 6.67, then the closing line previews and
  // executes at the exact remainder 6.66 (total 20).
  {
    const { db } = await makeDb();
    try {
      await seedThreeLinesLate(db);
      const returns = makeServices(db);
      for (const lineId of [10, 11]) {
        const preview: any = await returns.previewReturnRelief(threeLinePayload([lineId]) as never, ADMIN);
        assert.equal(preview.goodsTotal, 6.67);
        const result: any = await returns.createReturn(threeLinePayload([lineId]) as never, ADMIN);
        assert.equal(result.refundTotal, 6.67);
      }
      const closingPreview: any = await returns.previewReturnRelief(threeLinePayload([12]) as never, ADMIN);
      assert.equal(closingPreview.goodsTotal, 6.66, 'closing preview takes the exact remainder');
      const closing: any = await returns.createReturn(threeLinePayload([12]) as never, ADMIN);
      assert.equal(closing.refundTotal, 6.66, 'closing execution equals preview');
    } finally {
      await db.destroy();
    }
  }
  // 24: legacy tax-exclusive line, net_line_total NULL: goods 100 +
  // tax 14 = total 114, late discount 14 => net owed 100. The net
  // factor must be computed AFTER the legacy backfill (net 100 +
  // allocated tax 14), so preview is 100 and execution accepts 100
  // instead of pricing 114 against the 100 cap.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, service_charge) VALUES (1,'t1','a1','S-1',25,'posted',114,114,0,0,14,100,false,'cash','cash',1,1,0,0,0)`.execute(
        db,
      );
      await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier) VALUES (10,'t1','a1',1,10,'Widget',1,100,100,NULL,NULL,0,NULL,0,1)`.execute(
        db,
      );
      await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1','a1',1,'cash',114)`.execute(
        db,
      );
      await seedLateDiscount(db, 14, 14, 0, 0);
      const returns = makeServices(db);
      const preview: any = await returns.previewReturnRelief(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(preview.goodsTotal, 100, 'legacy preview nets the late discount after allocation');
      const result: any = await returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(result.refundTotal, 100, 'legacy execution accepts exactly 100');
    } finally {
      await db.destroy();
    }
  }

  // 25 (reviewer): legacy tax-exclusive line with NO late discount:
  // preview allocates legacy lines exactly like execution backfills,
  // so preview = execution = 114 (goods 100 + tax 14), never 100.
  {
    const { db } = await makeDb();
    try {
      await seedBase(db);
      await sql`INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, status, total, paid_amount, store_credit_used, discount, tax_amount, subtotal, prices_include_tax, payment_type, payment_channel, branch_id, location_id, tip_amount, delivery_fee, service_charge) VALUES (1,'t1','a1','S-1',25,'posted',114,114,0,0,14,100,false,'cash','cash',1,1,0,0,0)`.execute(
        db,
      );
      await sql`INSERT INTO sale_items (id, tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, line_total, net_unit_price, net_line_total, allocated_discount, allocated_tax, cost_price, unit_multiplier) VALUES (10,'t1','a1',1,10,'Widget',1,100,100,NULL,NULL,0,NULL,0,1)`.execute(
        db,
      );
      await sql`INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount) VALUES ('t1','a1',1,'cash',114)`.execute(
        db,
      );
      const returns = makeServices(db);
      const preview: any = await returns.previewReturnRelief(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(preview.goodsTotal, 114, 'legacy preview allocates regardless of late discount');
      const result: any = await returns.createReturn(supervisorReturnPayload('refund') as never, ADMIN);
      assert.equal(result.refundTotal, 114, 'legacy execution equals preview');
    } finally {
      await db.destroy();
    }
  }
  // 26 (reviewer): the closing rounding band counts SALE lines +
  // prior docs + 1 (drift accumulates per sale line), not requested
  // lines: 7 sale lines, 1 prior doc, closing diff 4 minor units
  // adjusts to the exact remainder.
  {
    const lines = [{ qty: 1, lineTotal: 8.57, allocatedTax: 0, unitTotal: 8.57 }];
    const saleItems = [10, 11, 12, 13, 14, 15, 16].map((id) => ({ id, qty: 1 }));
    const returnedQtyByLine = new Map(saleItems.slice(0, 6).map((line) => [line.id, 1]));
    const total = adjustClosingReturnLinesIfClosing({
      lines,
      saleItems,
      returnedQtyByLine,
      requestedQtyByLine: new Map([[16, 1]]),
      sale: { total: 70, delivery_fee: 0, service_charge: 0, tip_amount: 0 },
      lateAmount: 10,
      priorGoodsTotal: 51.47,
      priorGoodsDocs: 1,
      round: (value: number) => Math.round(value * 100) / 100,
      moneyDigits: 2,
    });
    assert.equal(total, 8.53, 'closing band is saleLines + priorDocs + 1');
    assert.equal(lines[0].lineTotal, 8.53);
  }

  console.log('Sale-return cash-only tests passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
