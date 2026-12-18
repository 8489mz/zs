/*
 * INV-SHIFT-EXPECTED-PER-METHOD-COLLECTIONS: the shift's expected
 * per-method totals must count ALL collections during the shift —
 * POS sales AND customer-account receipts — the same way for every
 * method. Before this package, expected cash counted non-POS cash
 * receipts (INV-REST-SHIFT-CLOSE-CONTROL I25) but expected
 * Visa/wallet/InstaPay counted POS sales only, so a cashier who
 * declared his full InstaPay got a false variance.
 *
 * LIVE PROOF (test10k, shift SHIFT-261114-0028, 2026-11-14): the
 * cash section of the closed shift's detail reads opening 1,000 +
 * cash sales 870 + cash deposits 100 + customer cash collections
 * 200 − disbursements 975 = expected 1,195 (the +200 is the
 * non-POS cash receipt REC-261114-000009); the sales section reads
 * InstaPay 395 = POS sales only (75 + 120 + 200 split) — the
 * non-POS InstaPay receipt REC-261114-000010 of 100 is NOT
 * included. Declaring the full 495 would have shown a false +100.
 *
 * WHAT THIS PINS (PGlite, production CashDrawerService, same
 * harness as cash-drawer-shift-close-control.spec.ts):
 * 1. POS InstaPay sale 395 + non-POS InstaPay receipt 100: declaring
 *    495 with 2 operations approves clean (delta 0, countDelta 0,
 *    detailDelta 0).
 * 2. The same shift declaring POS-only 395 / 1 operation: review
 *    demands a >=10-char note (delta -100, countDelta -1); a long
 *    note approves.
 * 3. POS card sale 200 + non-POS card receipt 50: declaring 250
 *    with 2 operations approves clean.
 * 4. Cash regression: POS cash sale 100 + non-POS cash receipt 50
 *    → expected cash = opening 100 + 150; the hydrated row exposes
 *    customerCollectionsByChannel per channel with counts.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';

const codeOf = (error: unknown): string => (error as { code?: string })?.code || '';

async function main() {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const drawer = new CashDrawerService(db, new TransactionHelper(), posting);
  const manager2 = {
    tenantId: 't1',
    accountId: 'a1',
    role: 'admin',
    userId: 2,
    username: 'manager2',
    permissions: [],
  } as unknown as AuthContext;
  const cashier3 = {
    tenantId: 't1',
    accountId: 'a1',
    role: 'cashier',
    userId: 3,
    username: 'cashier3',
    permissions: [],
  } as unknown as AuthContext;

  const shiftRow = async (id: number) => {
    const r = await pg.query<{
      status: string;
      close_note: string;
      counted_cash: string | null;
      variance: string | null;
      expected_cash: string;
      closed_by: string | null;
      closed_at: string | null;
    }>(
      'SELECT status, close_note, counted_cash, variance, expected_cash, closed_by, closed_at FROM cashier_shifts WHERE id=$1',
      [id],
    );
    return r.rows[0];
  };
  const shiftIdOf = async (opener: number): Promise<number> => {
    const r = await pg.query<{ id: string }>(
      'SELECT id FROM cashier_shifts WHERE opened_by=$1 ORDER BY id DESC LIMIT 1',
      [opener],
    );
    return Number(r.rows[0].id);
  };

  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY);
      INSERT INTO tenants VALUES ('t1');
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text DEFAULT '', default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text DEFAULT '', branch_id bigint);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text, is_active boolean DEFAULT true, password_hash text, password_salt text, default_branch_id bigint);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE cashier_shifts (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, tenant_id text, account_id text, doc_no text, branch_id bigint, location_id bigint,
        opened_by bigint, opening_cash numeric, opening_note text, status text,
        expected_cash numeric, counted_cash numeric, variance numeric,
        variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint,
        variance_approved_by bigint, variance_approved_at timestamptz,
        close_note text, closed_by bigint, closed_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), terminal_code varchar(32));
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, doc_no text,
        customer_id bigint, customer_name text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0,
        tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0,
        tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, status text, note text,
        branch_id bigint, location_id bigint, created_by bigint, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text,
        delivery_rep_id bigint, delivery_status text, collection_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        pos_terminal_code varchar(32));
      CREATE TABLE sale_payments (id bigint PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, tenant_id text, account_id text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, line_discount numeric DEFAULT 0);
      CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, amount numeric, payment_channel text, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint, note text);
      CREATE TABLE treasury_transactions (id bigint PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, payment_channel text, created_at timestamptz DEFAULT now(), request_key text);
      CREATE TABLE supplier_payments (id bigint PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, amount numeric, note text, payment_channel text, payment_date timestamptz, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, title text, note text, expense_date timestamptz, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text);
      CREATE TABLE customer_payments (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, note text, payment_channel text, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE held_sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, price_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, collection_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE customers (id bigint, tenant_id text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
        name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset',
        account_group text DEFAULT '', is_active boolean DEFAULT true, is_tax boolean DEFAULT false);
      CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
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
      INSERT INTO branches VALUES (1, 't1', NULL);
      INSERT INTO settings VALUES ('t1','currency','KWD');
      INSERT INTO accounting_settings VALUES
        (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
    `);
    for (const [code, type] of [
      [1110, 'asset'],
      [7110, 'revenue'],
      [7210, 'expense'],
      [1135, 'asset'],
    ] as const) {
      await pg.query('INSERT INTO accounting_accounts(id,tenant_id,code,account_type) VALUES ($1,$2,$3,$4)', [
        code,
        't1',
        String(code),
        type,
      ]);
    }
    const passwords: Record<number, string> = { 2: 'pw-manager-2', 3: 'pw-cashier-3' };
    for (const [id, role, branch] of [
      [2, 'admin', null],
      [3, 'cashier', 1],
    ] as const) {
      const rec = await createPasswordRecord(passwords[id as number]);
      await pg.query(
        'INSERT INTO users(id,tenant_id,username,role,is_active,password_hash,password_salt,default_branch_id) VALUES ($1,$2,$3,$4,true,$5,$6,$7)',
        [id, 't1', `user${id}`, role, rec.hash, rec.salt, branch],
      );
    }
    await pg.query(`INSERT INTO user_branches VALUES ('t1',3,1)`);

    // ---------- 1. InstaPay: POS sale 395 + non-POS receipt 100. ----------
    // Live case SHIFT-261114-0028: declaring the full 495 must approve
    // clean — before the fix the computed side was 395 (POS only) and
    // the review demanded a note for a false +100 delta.
    await drawer.openCashierShift({ openingCash: 100, branchId: 1 }, cashier3);
    const shift1 = await shiftIdOf(3);
    await pg.query(`INSERT INTO sales(id,tenant_id,account_id,table_number,order_type,status,payment_type,payment_channel,total,paid_amount,branch_id,created_by,created_at)
      VALUES (101,'t1','a1','','takeaway','posted','instapay','instapay',395,395,1,3,now())`);
    await pg.query(`INSERT INTO customer_payments(id,tenant_id,account_id,amount,payment_channel,created_by,created_at,branch_id)
      VALUES (101,'t1','a1',100,'instapay',3,now(),1)`);
    await drawer.closeCashierShift(
      shift1,
      {
        countedCash: 100,
        instapayDeclaredTotal: 495,
        instapayOperationCount: 2,
        instapayDetails: [{ amount: 395 }, { amount: 100 }],
        managerPin: 'pw-cashier-3',
      },
      cashier3,
    );
    assert.equal((await shiftRow(shift1)).status, 'pending_review', 'a cashier-opener shift must await review');
    await drawer.reviewCashierShiftClose(shift1, { decision: 'approve', note: 'مطابق' }, manager2);
    assert.equal(
      (await shiftRow(shift1)).status,
      'closed',
      'declaring the full InstaPay 495 (POS 395 + receipt 100) must approve clean with a short note',
    );

    // ---------- 2. The same figures declared POS-only must mismatch. ----------
    await drawer.openCashierShift({ openingCash: 100, branchId: 1 }, cashier3);
    const shift2 = await shiftIdOf(3);
    await pg.query(`INSERT INTO sales(id,tenant_id,account_id,table_number,order_type,status,payment_type,payment_channel,total,paid_amount,branch_id,created_by,created_at)
      VALUES (102,'t1','a1','','takeaway','posted','instapay','instapay',395,395,1,3,now())`);
    await pg.query(`INSERT INTO customer_payments(id,tenant_id,account_id,amount,payment_channel,created_by,created_at,branch_id)
      VALUES (102,'t1','a1',100,'instapay',3,now(),1)`);
    await drawer.closeCashierShift(
      shift2,
      {
        countedCash: 100,
        instapayDeclaredTotal: 395,
        instapayOperationCount: 1,
        instapayDetails: [{ amount: 395 }],
        managerPin: 'pw-cashier-3',
      },
      cashier3,
    );
    assert.equal((await shiftRow(shift2)).status, 'pending_review');
    await assert.rejects(
      drawer.reviewCashierShiftClose(shift2, { decision: 'approve', note: '' }, manager2),
      (err: unknown) => codeOf(err) === 'SHIFT_REVIEW_NOTE_REQUIRED',
      'declaring POS-only 395 against a computed 495 must demand a review note (delta -100, countDelta -1)',
    );
    await drawer.reviewCashierShiftClose(
      shift2,
      { decision: 'approve', note: 'التحصيل الخارجي 100 سجل خارج نقاط البيع' },
      manager2,
    );
    assert.equal(
      (await shiftRow(shift2)).status,
      'closed',
      'a long review note must approve the genuine -100 mismatch',
    );

    // ---------- 3. Visa: POS card sale 200 + non-POS card receipt 50. ----------
    await drawer.openCashierShift({ openingCash: 100, branchId: 1 }, cashier3);
    const shift3 = await shiftIdOf(3);
    await pg.query(`INSERT INTO sales(id,tenant_id,account_id,table_number,order_type,status,payment_type,payment_channel,total,paid_amount,branch_id,created_by,created_at)
      VALUES (103,'t1','a1','','takeaway','posted','card','card',200,200,1,3,now())`);
    await pg.query(`INSERT INTO customer_payments(id,tenant_id,account_id,amount,payment_channel,created_by,created_at,branch_id)
      VALUES (103,'t1','a1',50,'card',3,now(),1)`);
    await drawer.closeCashierShift(
      shift3,
      {
        countedCash: 100,
        cardDeclaredTotal: 250,
        cardOperationCount: 2,
        cardDetails: [{ amount: 200 }, { amount: 50 }],
        managerPin: 'pw-cashier-3',
      },
      cashier3,
    );
    await drawer.reviewCashierShiftClose(shift3, { decision: 'approve', note: 'مطابق' }, manager2);
    assert.equal(
      (await shiftRow(shift3)).status,
      'closed',
      'declaring the full card 250 (POS 200 + receipt 50) must approve clean with a short note',
    );

    // ---------- 4. Cash regression + hydrated per-channel row. ----------
    await drawer.openCashierShift({ openingCash: 100, branchId: 1 }, cashier3);
    const shift4 = await shiftIdOf(3);
    await pg.query(`INSERT INTO sales(id,tenant_id,account_id,table_number,order_type,status,payment_type,payment_channel,total,paid_amount,branch_id,created_by,created_at)
      VALUES (104,'t1','a1','','takeaway','posted','cash','cash',100,100,1,3,now())`);
    await pg.query(`INSERT INTO customer_payments(id,tenant_id,account_id,amount,payment_channel,created_by,created_at,branch_id)
      VALUES (104,'t1','a1',50,'cash',3,now(),1)`);
    assert.equal(
      await drawer.computeShiftExpectedCash(shift4, cashier3),
      250,
      'expected cash must stay opening 100 + POS cash 100 + receipt 50',
    );
    // Blind-close invariant (ad4c9b0d2): a cashier viewer must not see hydrated
    // expected/collection figures in the listing; the manager/admin review view
    // receives the full per-channel hydrated collections breakdown.
    const cashierListing = (await drawer.listCashierShifts({}, cashier3)) as {
      cashierShifts: Array<Record<string, unknown>>;
    };
    const blindedRow4 = cashierListing.cashierShifts.find((row) => String(row.id) === String(shift4));
    assert.equal(
      Number(blindedRow4?.customerCollectionsTotal || 0),
      0,
      'cashier blind-close must mask cash collections',
    );
    assert.equal(
      blindedRow4?.customerCollectionsByChannel ?? null,
      null,
      'cashier blind-close must mask per-channel collections',
    );

    const listing = (await drawer.listCashierShifts({}, manager2)) as { cashierShifts: Array<Record<string, unknown>> };
    const row4 = listing.cashierShifts.find((row) => String(row.id) === String(shift4));
    assert.equal(
      Number(row4?.customerCollectionsTotal || 0),
      50,
      'the hydrated row must still expose the cash collections total',
    );
    const byChannel4 = row4?.customerCollectionsByChannel as Record<string, number> | null;
    assert.equal(Number(byChannel4?.cash || 0), 50, 'the hydrated row must expose the cash collection per channel');
    assert.equal(Number(byChannel4?.cashCount || 0), 1, 'the hydrated row must expose the cash collection count');
    const row1 = listing.cashierShifts.find((row) => String(row.id) === String(shift1));
    const byChannel1 = row1?.customerCollectionsByChannel as Record<string, number> | null;
    assert.equal(
      Number(byChannel1?.instapay || 0),
      100,
      'the closed InstaPay shift row must expose its receipt per channel',
    );
    assert.equal(
      Number(byChannel1?.instapayCount || 0),
      1,
      'the closed InstaPay shift row must expose its receipt count',
    );
    assert.equal(Number(byChannel1?.card || 0), 0, 'a channel with no receipts must read 0, not null');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
