/*
 * INV-MONEY-4-INDICATORS (4c): the home payment breakdown must count a
 * cash van sale as CASH, not credit.
 *
 * LIVE CASE on emad 2026-12-03: home showed cash 100 / credit 3,440
 * for a day holding a 2,580 cash van sale, a 100 POS cash sale and an
 * 860 credit sale. The breakdown SQL in `dashboardOverview` takes cash
 * from `sale_payments` cash legs (falling back to `paid_amount` only
 * when no tender row exists) and calls everything left on a sale with
 * a customer `credit` (total minus paid minus store credit minus
 * returns). But a cash van sale writes NO `sale_payments` row and
 * stores `paid_amount = 0` — the cash sits with the rep until
 * settlement (`collection_status = 'prepaid_by_rep'`, the trip's
 * `cash_collected`) — so the 2,580 read as cash 0 and credit +2,580.
 * The fix: a cash sale on a van trip (or prepaid by the rep) counts
 * at its full total as cash, and that amount is treated as paid in
 * the credit remainder, so it can never also read as credit.
 *
 * RULES PINNED HERE, driving the REAL ReportsService.dashboardOverview
 * on PGlite (tenant Africa/Cairo, branch 1 / location 1):
 * 1. The live shape: cash van 2,580 + POS cash 100 + credit 860 read
 *    as cash 2,680 / credit 860 (pre-fix: cash 100 / credit 3,440).
 * 2. POS cash keeps working both ways: a no-tender-row sale counts
 *    from `paid_amount`, a tender-row sale counts from its cash leg.
 * 3. A split POS invoice splits by its tender legs (cash 400 + card
 *    600 on a 1,000 invoice: cash 400, card 600, credit 0); a
 *    partly-paid POS invoice leaves only the remainder as credit.
 * 4. A van card sale stays card (never cash, never credit) and a van
 *    credit sale stays credit at its full total.
 * 5. KNOWN GAP, NOT FIXED HERE: a SPLIT van sale (part cash, part
 *    credit) has no per-sale cash amount stored anywhere — the writer
 *    keeps the cash leg only in the trip's `cash_collected` and an
 *    audit note — so the breakdown cannot split it and it stays
 *    credit at its full total. Counting it as cash at full total
 *    would overstate cash, so the fix deliberately only treats a
 *    full-cash (`payment_type = 'cash'`) van sale as cash.
 * 6. A van Instapay / Vodafone Cash sale lands in the INSTAPAY
 *    bucket, split out of online. The field-sale writer stores its
 *    tender channel as `bank_transfer` (Instapay) / `vodafone_cash`,
 *    with `paid_amount` at the full total; the instapay set names
 *    `instapay`/`bank_transfer`/`vodafone_cash` in both the tender
 *    sum and the no-tender-row fallback (whose payment-type gate
 *    also admits the van `instapay`/`vodafone_cash` types), while
 *    online is the `wallet` channel only. Read-side only, so rows
 *    already stored in those channels count without a backfill.
 *
 * RED-PROVEN: before the fix case 1 reads cash 100 / credit 3,440.
 * Prospective only; PGlite only. NOT wired into critical-specs.json
 * — an orphan spec by design, like the other round-9 package specs;
 * the inventory is derived from disk and the wired lists, so the
 * one new file needs no re-pin.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { getBusinessDayBounds } from '../../src/modules/reports/helpers/reports-range.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const AUTH = {
  userId: 1,
  sessionId: 'sess-spec',
  username: 'actor-1',
  role: 'admin',
  permissions: [],
  tenantId: 't1',
  accountId: 'a1',
} as unknown as AuthContext;

const TZ = 'Africa/Cairo';
const HOUR = 60 * 60 * 1000;

type OverviewResult = {
  paymentBreakdown: { cash: number; card: number; online: number; instapay: number; credit: number };
};

async function overview(db: Kysely<Database>, query: Record<string, unknown>): Promise<OverviewResult> {
  // A fresh service per call: dashboardOverview caches for 30s per
  // instance, and the cases below mutate the sales between calls.
  const service = new ReportsService(db as never);
  return (await service.dashboardOverview(query as never, AUTH)) as unknown as OverviewResult;
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  try {
    // Schema copied from reports-home-open-shift.spec.ts (the same
    // dashboardOverview harness), plus the van-sale columns on sales
    // the breakdown reads: van_trip_id, sale_origin,
    // collection_status.
    await pg.exec(`
      CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, parent_account_id bigint, is_posting boolean DEFAULT true, is_active boolean DEFAULT true);
      CREATE TABLE IF NOT EXISTS van_field_returns (approved_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, refund_method text, total_amount numeric DEFAULT 0, items_json jsonb, created_at timestamptz DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, shift_name text, van_location_id bigint, source_warehouse_id bigint, status text, opened_at timestamptz, closed_at timestamptz, start_odometer numeric DEFAULT 0, end_odometer numeric DEFAULT 0, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, variance numeric DEFAULT 0, settlement_status text, submitted_at timestamptz, business_day text, submitted_per_day_cash text, supervisor_id bigint, settled_by bigint, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean DEFAULT false, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric, subtotal numeric, tax_amount numeric, tax_rate numeric, discount numeric, delivery_fee numeric, delivery_fee_mode text, delivery_rep_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text, paid_amount numeric, tendered_amount numeric, change_amount numeric, store_credit_used numeric, payment_type text, payment_channel text, customer_id bigint, customer_name text, customer_phone text, customer_address text, prices_include_tax boolean, note text, table_number text, order_type text, delivery_status text, collection_status text, van_trip_id bigint, sale_origin text);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, supplier_id bigint);
      CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, amount numeric, is_active boolean, service_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, amount numeric, expense_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE stock_movements (id bigint PRIMARY KEY, tenant_id text, total_cost numeric, movement_type text, reason text, created_at timestamptz, branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, return_type text, doc_no text, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, invoice_id bigint, refund_allocations jsonb, settlement_mode text, refund_method text);
      CREATE TABLE return_items (id bigint PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, qty numeric, allocated_tax numeric, cost_price numeric, created_at timestamptz);
      CREATE TABLE treasury_transactions (id bigint PRIMARY KEY, tenant_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
      CREATE TABLE sale_items (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric, net_line_total numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, price_type text, modifiers jsonb, serials jsonb);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, retail_price numeric, stock_qty numeric, min_stock_qty numeric, cost_price numeric, is_active boolean, category_id bigint, supplier_id bigint);
      CREATE TABLE customers (balance numeric DEFAULT 0, id bigint PRIMARY KEY, tenant_id text, name text, phone text, address text, is_active boolean, credit_limit numeric, metadata text, customer_type text);
      CREATE TABLE suppliers (balance numeric DEFAULT 0, id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean);
      CREATE TABLE customer_ledger (id bigint PRIMARY KEY, tenant_id text, customer_id bigint, amount numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE supplier_ledger (id bigint PRIMARY KEY, tenant_id text, supplier_id bigint, amount numeric);
      CREATE TABLE product_offers (id bigint PRIMARY KEY, tenant_id text, is_active boolean, start_date date, end_date date);
      CREATE TABLE sale_payments (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, amount numeric, payment_channel text);
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, account_id text, opened_by bigint, status text, branch_id bigint, location_id bigint, created_at timestamptz, closed_at timestamptz, closed_by bigint, expected_cash numeric, counted_cash numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE stock_locations (branch_id bigint, id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, phone text, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
    `);

    const todayStart = getBusinessDayBounds(new Date(), TZ).start;
    const at = (hours: number): string => new Date(todayStart.getTime() + hours * HOUR).toISOString();

    await pg.query(
      `INSERT INTO settings (tenant_id, key, value) VALUES ('t1', 'timezone', '"${TZ}"'), ('t1', 'currency', 'EGP')`,
    );
    await pg.query(
      `INSERT INTO products (id, tenant_id, name, retail_price, stock_qty, min_stock_qty, cost_price, is_active) VALUES (1, 't1', 'Shirt', 30, 10, 2, 10, true)`,
    );
    await pg.query(
      `INSERT INTO customers (id, tenant_id, name, phone, is_active, credit_limit) VALUES (7, 't1', 'Wholesale Customer', '01000000007', true, 100000)`,
    );

    // The live emad shape, as the field-sale writer stores it: the
    // cash van sale has NO sale_payments row, paid_amount 0, a
    // customer (wholesale credit customer), van_trip_id set and
    // collection_status 'prepaid_by_rep'.
    await pg.query(`
      INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id, van_trip_id, sale_origin, collection_status) VALUES
        (1, 't1', 'a1', 2580, 0, 0, 0, 4, 1, 1, 1, '${at(10)}', 'posted', 0, 0, 'cash', 'cash', 7, 9, 'van_sale', 'prepaid_by_rep'),
        (2, 't1', 'a1', 100, 0, 0, 0, NULL, 1, 1, 1, '${at(11)}', 'posted', 100, 0, 'cash', 'cash', NULL, NULL, NULL, NULL),
        (3, 't1', 'a1', 860, 0, 0, 0, NULL, 1, 1, 1, '${at(12)}', 'posted', 0, 0, 'credit', 'credit', 7, NULL, NULL, NULL)
    `);

    // 1. The live shape: cash van 2,580 + POS cash 100 + credit 860.
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.paymentBreakdown.cash, 2680, '2,580 cash van + 100 POS cash');
      assert.equal(result.paymentBreakdown.credit, 860, 'only the credit sale');
      assert.equal(result.paymentBreakdown.card, 0);
      assert.equal(result.paymentBreakdown.online, 0);
      console.log('1. live shape reads cash 2,680 / credit 860 (pre-fix: cash 100 / credit 3,440), passed');
    }

    // POS cash both ways + split + partial + van card/credit.
    await pg.query(`
      INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id, van_trip_id, sale_origin, collection_status) VALUES
        (4, 't1', 'a1', 250, 0, 0, 0, NULL, 1, 1, 1, '${at(13)}', 'posted', 250, 0, 'cash', 'cash', NULL, NULL, NULL, NULL),
        (5, 't1', 'a1', 1000, 0, 0, 0, NULL, 1, 1, 1, '${at(14)}', 'posted', 1000, 0, 'cash', 'cash', 7, NULL, NULL, NULL),
        (6, 't1', 'a1', 1000, 0, 0, 0, NULL, 1, 1, 1, '${at(15)}', 'posted', 400, 0, 'cash', 'cash', 7, NULL, NULL, NULL),
        (7, 't1', 'a1', 500, 0, 0, 0, 4, 1, 1, 1, '${at(16)}', 'posted', 500, 0, 'card', 'card', 7, 9, 'van_sale', 'settled_to_bank'),
        (8, 't1', 'a1', 700, 0, 0, 0, 4, 1, 1, 1, '${at(17)}', 'posted', 0, 0, 'credit', 'credit', 7, 10, 'van_sale', NULL)
    `);
    await pg.query(`
      INSERT INTO sale_payments (id, tenant_id, sale_id, amount, payment_channel) VALUES
        (1, 't1', 4, 250, 'cash'),
        (2, 't1', 5, 400, 'cash'),
        (3, 't1', 5, 600, 'card'),
        (4, 't1', 6, 400, 'cash'),
        (5, 't1', 7, 500, 'card')
    `);

    // 2 + 3 + 4. Cash 2,580 (van) + 100 + 250 (tender row) + 400
    // (split cash leg) + 400 (partial cash leg) = 3,730; card 600
    // (split) + 500 (van card) = 1,100; credit 860 + 600 (partial
    // remainder) + 700 (van credit) = 2,160.
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.paymentBreakdown.cash, 3730, 'van cash 2,580 + POS 100 + 250 + split 400 + partial 400');
      assert.equal(result.paymentBreakdown.card, 1100, 'split card 600 + van card 500');
      assert.equal(result.paymentBreakdown.online, 0);
      assert.equal(result.paymentBreakdown.credit, 2160, 'credit 860 + partial remainder 600 + van credit 700');
      console.log(
        '2/3/4. tender-row POS cash, split legs and van card/credit split correctly (cash 3,730 / card 1,100 / credit 2,160), passed',
      );
    }

    // 5. KNOWN GAP: a split van sale stays credit at its full total.
    // The writer stores its cash leg only in the trip's
    // cash_collected, so there is no per-sale cash amount to count;
    // the fix must NOT promote the whole invoice to cash.
    await pg.query(`
      INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id, van_trip_id, sale_origin, collection_status) VALUES
        (9, 't1', 'a1', 900, 0, 0, 0, 4, 1, 1, 1, '${at(18)}', 'posted', 0, 0, 'split', 'mixed', 7, 9, 'van_sale', 'prepaid_by_rep')
    `);
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(result.paymentBreakdown.cash, 3730, 'split van sale adds no cash');
      assert.equal(result.paymentBreakdown.credit, 3060, '2,160 + the 900 split van invoice, still fully credit');
      console.log('5. split van sale stays fully credit (known gap: no per-sale cash amount stored), passed');
    }

    // 6. Van Instapay / Vodafone Cash sales land in INSTAPAY; wallet stays online.
    // Stored exactly as the field-sale writer stores them:
    // payment_type 'instapay' with tender channel 'bank_transfer',
    // payment_type 'vodafone_cash' with channel 'vodafone_cash',
    // paid_amount at the full total, collection_status
    // 'settled_to_bank', and a sale_payments row in the same
    // channel. Plus a no-tender-row Instapay sale (fallback reads
    // paid_amount) and a POS Instapay tender (the pre-existing
    // online channel must keep counting).
    await pg.query(`
      INSERT INTO sales (id, tenant_id, account_id, total, tax_amount, discount, delivery_fee, delivery_rep_id, branch_id, location_id, created_by, created_at, status, paid_amount, store_credit_used, payment_type, payment_channel, customer_id, van_trip_id, sale_origin, collection_status) VALUES
        (10, 't1', 'a1', 600, 0, 0, 0, 4, 1, 1, 1, '${at(19)}', 'posted', 600, 0, 'instapay', 'bank_transfer', 7, 9, 'van_sale', 'settled_to_bank'),
        (11, 't1', 'a1', 350, 0, 0, 0, 4, 1, 1, 1, '${at(20)}', 'posted', 350, 0, 'vodafone_cash', 'vodafone_cash', 7, 9, 'van_sale', 'settled_to_bank'),
        (12, 't1', 'a1', 200, 0, 0, 0, 4, 1, 1, 1, '${at(21)}', 'posted', 200, 0, 'instapay', 'bank_transfer', 7, 9, 'van_sale', 'settled_to_bank'),
        (13, 't1', 'a1', 150, 0, 0, 0, NULL, 1, 1, 1, '${at(22)}', 'posted', 150, 0, 'cash', 'instapay', NULL, NULL, NULL, NULL),
        (14, 't1', 'a1', 90, 0, 0, 0, NULL, 1, 1, 1, '${at(23)}', 'posted', 90, 0, 'cash', 'wallet', NULL, NULL, NULL, NULL)
    `);
    await pg.query(`
      INSERT INTO sale_payments (id, tenant_id, sale_id, amount, payment_channel) VALUES
        (6, 't1', 10, 600, 'bank_transfer'),
        (7, 't1', 11, 350, 'vodafone_cash'),
        (8, 't1', 13, 150, 'instapay'),
        (9, 't1', 14, 90, 'wallet')
    `);
    {
      const result = await overview(db, { branchId: 1, locationId: 1 });
      assert.equal(
        result.paymentBreakdown.instapay,
        1300,
        'van Instapay 600 (bank_transfer tender) + Vodafone Cash 350 + no-tender Instapay 200 + POS Instapay 150',
      );
      assert.equal(result.paymentBreakdown.online, 90, 'online is the wallet channel only');
      assert.equal(result.paymentBreakdown.cash, 3730, 'online sales add no cash');
      assert.equal(result.paymentBreakdown.card, 1100, 'online sales add no card');
      assert.equal(result.paymentBreakdown.credit, 3060, 'online sales add no credit');
      console.log(
        '6. van Instapay/Vodafone Cash read instapay 1,300, wallet online 90, cash/card/credit unchanged, passed',
      );
    }

    console.log('dashboard-payment-breakdown: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
