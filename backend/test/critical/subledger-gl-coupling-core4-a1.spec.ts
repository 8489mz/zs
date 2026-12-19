import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  applySupplierSubledgerEntry,
  assertSupplierPayableAvailableForDeduction,
  recordCustomerLedgerEntry,
  recordSupplierLedgerEntry,
} from '../../src/common/utils/partner-ledger-writer';
import { recordTreasuryTransaction } from '../../src/common/utils/treasury-transaction-writer';
import { PaymentAllocationService } from '../../src/modules/accounting/services/payment-allocation.service';
import { SettingsImportOpeningBalances } from '../../src/modules/settings/services/settings-import/settings-import-opening-balances';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import type { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * Core Pack 4 Axis 1 — supplier 2110 / customer 1130 subledger-GL
 * coupling. Drives the REAL writers/services on PGlite:
 * 1. partner-ledger-writer + treasury-transaction-writer reject the
 *    pool handle and accept a real transaction (trx-only).
 * 2. applySupplierSubledgerEntry is the single supplier move:
 *    balance increment + ledger row, exact balance_after, missing
 *    supplier fails closed.
 * 3. assertSupplierPayableAvailableForDeduction locks the supplier
 *    row and subtracts reserved installments from the free payable.
 * 4. A supplier advance (is_advance) is excluded from payment
 *    allocation: not listed unallocated, allocation rejects it.
 * 5. Settings-import opening balances post the coupled GL leg
 *    (1130/2110 vs 3200) in the same transaction as the subledger.
 * 6. insertPostedJournal fails closed on a 2110/1130 control line
 *    with partnerType 'none' (and accepts the named partner).
 *
 * NOT driven here: two concurrent deductions racing the supplier
 * row lock (PGlite is single-connection; FOR UPDATE under the
 * caller's transaction is the serialisation, same limitation the
 * JE-numbering spec records for its advisory lock).
 */

async function makeDb(): Promise<{ db: Kysely<Database>; pg: Awaited<ReturnType<typeof freshPGlite>> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    INSERT INTO settings VALUES ('t1', 'currency', 'EGP');
    INSERT INTO currency_exchange_rates VALUES ('t1', 'EGP', true, 1);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0,
      store_credit_balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
      entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, van_trip_id bigint,
      gps_lat numeric, gps_lng numeric, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint,
      entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint,
      created_at timestamptz DEFAULT NOW());
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text,
      amount numeric, payment_channel text DEFAULT 'cash', request_key text, note text, reference_type text,
      reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint,
      created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_payment_schedules (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      supplier_id bigint, purchase_id bigint, installment_no int, due_date text, amount numeric,
      paid_amount numeric DEFAULT 0, status text, note text, paid_at timestamptz, created_by bigint,
      updated_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE supplier_payments (id bigint PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint,
      doc_no text, amount numeric, is_advance boolean DEFAULT false, applied_amount numeric DEFAULT 0,
      note text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, partner_type text,
      partner_id bigint, payment_type text, payment_id bigint, invoice_type text, invoice_id bigint,
      allocated_amount numeric, allocation_date text, notes text, created_by bigint);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, supplier_id bigint, doc_no text, total numeric,
      paid_amount numeric DEFAULT 0, payment_type text, status text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, return_type text, invoice_id bigint,
      total numeric, refund_allocations jsonb);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text DEFAULT '',
      name_en text DEFAULT '', is_active boolean DEFAULT true, is_tax boolean DEFAULT false,
      account_group text DEFAULT '', is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false);
    CREATE TABLE accounting_settings (id bigint, tenant_id text, lock_date_all date, lock_date_non_adviser date,
      lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint);
    CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text, period_number int,
      start_date date, end_date date);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text,
      dedup_key text, entry_date timestamptz, description text, source_type text, source_id bigint, status text,
      branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz,
      updated_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint, tenant_id text,
      account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
      partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text);
    INSERT INTO customers VALUES (11, 't1', 0, 0, 0, false);
    INSERT INTO suppliers VALUES (21, 't1', 1000, NOW()), (22, 't1', 0, NOW());
    INSERT INTO accounting_accounts(id, tenant_id, code) VALUES
      (1130, 't1', '1130'), (2110, 't1', '2110'), (3200, 't1', '3200'), (6900, 't1', '6900');
  `);
  return { db, pg };
}

async function testTrxOnlyWriters(db: Kysely<Database>): Promise<void> {
  const pool = db as never;
  await assert.rejects(
    () =>
      recordSupplierLedgerEntry(pool, {
        tenantId: 't1',
        accountId: 'a1',
        supplierId: 21,
        entryType: 'purchase',
        amount: 10,
        balanceAfter: 1010,
        note: 'pool must reject',
      }),
    /PARTNER_LEDGER_TRANSACTION_REQUIRED|pool handle is rejected/,
  );
  await assert.rejects(
    () =>
      recordCustomerLedgerEntry(pool, {
        tenantId: 't1',
        accountId: 'a1',
        customerId: 11,
        entryType: 'sale_credit',
        amount: 10,
        balanceAfter: 10,
        note: 'pool must reject',
      }),
    /PARTNER_LEDGER_TRANSACTION_REQUIRED|pool handle is rejected/,
  );
  await assert.rejects(
    () =>
      recordTreasuryTransaction(pool, {
        tenantId: 't1',
        accountId: 'a1',
        txnType: 'cash_in',
        amount: 10,
        paymentChannel: 'cash',
        note: 'pool must reject',
      }),
    /TREASURY_TRANSACTION_REQUIRED|pool handle is rejected/,
  );
  const counts = await sql<{ sl: string; cl: string; tt: string }>`
    SELECT (SELECT COUNT(*) FROM supplier_ledger)::text AS sl,
           (SELECT COUNT(*) FROM customer_ledger)::text AS cl,
           (SELECT COUNT(*) FROM treasury_transactions)::text AS tt`.execute(db);
  assert.deepEqual(counts.rows[0], { sl: '0', cl: '0', tt: '0' }, 'pool rejection writes nothing');

  await db.transaction().execute(async (trx) => {
    await recordTreasuryTransaction(trx, {
      tenantId: 't1',
      accountId: 'a1',
      txnType: 'cash_in',
      amount: 10,
      paymentChannel: 'cash',
      note: 'trx accepted',
    });
  });
  const tt = await sql<{ cnt: string }>`SELECT COUNT(*)::text AS cnt FROM treasury_transactions`.execute(db);
  assert.equal(Number(tt.rows[0].cnt), 1, 'real transaction is accepted');
}

async function testApplySupplierAndAvailability(db: Kysely<Database>): Promise<void> {
  const applied = await db.transaction().execute((trx) =>
    applySupplierSubledgerEntry(trx, {
      tenantId: 't1',
      accountId: 'a1',
      supplierId: 21,
      entryType: 'purchase',
      amount: 250.125,
      note: 'bill',
      referenceType: 'purchase',
      referenceId: 5,
      moneyDigits: 3,
    }),
  );
  assert.equal(applied.balanceAfter, 1250.125);
  const row = await sql<{ balance: string; amount: string; balance_after: string }>`
    SELECT s.balance::text AS balance, l.amount::text AS amount, l.balance_after::text AS balance_after
    FROM suppliers s JOIN supplier_ledger l ON l.supplier_id = s.id WHERE s.id = 21`.execute(db);
  assert.equal(row.rows[0].balance, '1250.125');
  assert.equal(row.rows[0].balance_after, '1250.125', 'balance_after is the exact stored balance');

  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        applySupplierSubledgerEntry(trx, {
          tenantId: 't1',
          accountId: 'a1',
          supplierId: 999,
          entryType: 'purchase',
          amount: 1,
          note: 'missing supplier',
        }),
      ),
    /SUPPLIER_NOT_IN_TENANT|does not belong/,
  );

  // Reserved installments: balance 1250.125, active schedule owes
  // 400 (500 - 100 paid); a cancelled schedule reserves nothing.
  await sql`
    INSERT INTO supplier_payment_schedules(tenant_id, account_id, supplier_id, purchase_id, installment_no,
      due_date, amount, paid_amount, status)
    VALUES ('t1', 'a1', 21, 5, 1, '2027-01-01', 500, 100, 'partial'),
           ('t1', 'a1', 21, 5, 2, '2027-02-01', 900, 0, 'cancelled')`.execute(db);
  const ok = await db.transaction().execute((trx) =>
    assertSupplierPayableAvailableForDeduction(trx, {
      tenantId: 't1',
      supplierId: 21,
      amount: 850.125,
      moneyDigits: 3,
    }),
  );
  assert.deepEqual(ok, { balance: 1250.125, reservedInstallments: 400, available: 850.125 });
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        assertSupplierPayableAvailableForDeduction(trx, {
          tenantId: 't1',
          supplierId: 21,
          amount: 850.126,
          moneyDigits: 3,
        }),
      ),
    /SUPPLIER_PAYMENT_SCHEDULE_RESERVED|محجوز في أقساط/,
  );
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        assertSupplierPayableAvailableForDeduction(trx, {
          tenantId: 't1',
          supplierId: 21,
          amount: 2000,
          moneyDigits: 3,
        }),
      ),
    /SUPPLIER_PAYABLE_INSUFFICIENT|يتجاوز مستحقات المورد/,
  );
}

async function testAdvanceExcludedFromAllocation(db: Kysely<Database>): Promise<void> {
  await sql`
    INSERT INTO supplier_payments(id, tenant_id, account_id, supplier_id, doc_no, amount, is_advance, applied_amount, note)
    VALUES (31, 't1', 'a1', 21, 'SP-ADV', 300, true, 0, 'advance'),
           (32, 't1', 'a1', 21, 'SP-PAY', 200, false, 0, 'payment')`.execute(db);
  await sql`
    INSERT INTO purchases(id, tenant_id, supplier_id, doc_no, total, paid_amount, payment_type, status)
    VALUES (41, 't1', 21, 'PUR-41', 1000, 0, 'credit', 'posted')`.execute(db);
  const svc = new PaymentAllocationService(db);
  const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;
  const unallocated = await svc.getUnallocatedPayments('supplier', 21, auth);
  assert.deepEqual(
    unallocated.map((p) => p.id),
    [32],
    'advance is never listed as unallocated',
  );
  await assert.rejects(
    () =>
      svc.allocatePayment(
        {
          partnerType: 'supplier',
          partnerId: 21,
          paymentType: 'supplier_payment',
          paymentId: 31,
          allocations: [{ invoiceId: 41, amount: 100 }],
        },
        auth,
      ),
    /الدفعة المقدمة للمورد/,
  );
  const allocs = await sql<{ cnt: string }>`SELECT COUNT(*)::text AS cnt FROM payment_allocations`.execute(db);
  assert.equal(Number(allocs.rows[0].cnt), 0, 'rejected advance allocation writes nothing');
}

async function testSettingsOpeningCoupled(db: Kysely<Database>): Promise<void> {
  const journals: Array<{ sourceType: string; lines: Array<Record<string, unknown>> }> = [];
  const balances = new SettingsImportOpeningBalances(
    {
      scope: () => ({ tenantId: 't1', accountId: 'a1' }),
      tenantFields: () => ({ tenant_id: 't1', account_id: 'a1' }),
    },
    {
      ensureTenantFoundationForScope: async () => {},
      postDomainJournal: async (_db, params) => {
        journals.push({ sourceType: params.sourceType, lines: params.lines as never });
        return journals.length;
      },
    },
  );
  const actor = {
    tenantId: 't1',
    accountId: 'a1',
    role: 'admin',
    userId: 1,
    permissions: [],
  } as unknown as AuthContext;
  await db.transaction().execute(async (trx) => {
    await balances.addCustomerOpeningBalance(trx, 11, 700, actor);
    await balances.addSupplierOpeningBalance(trx, 22, 900, actor);
  });
  assert.equal(journals.length, 2);
  const cust = journals.find((j) => j.sourceType === 'customer_opening_balance')!;
  assert.deepEqual(
    cust.lines.map((l) => [l.accountId, l.debit, l.credit, l.partnerType, l.partnerId]),
    [
      [1130, 700, 0, 'customer', 11],
      [3200, 0, 700, 'none', null],
    ],
    'customer opening couples Dr 1130 (customer) / Cr 3200',
  );
  const supp = journals.find((j) => j.sourceType === 'supplier_opening_balance')!;
  assert.deepEqual(
    supp.lines.map((l) => [l.accountId, l.debit, l.credit, l.partnerType, l.partnerId]),
    [
      [3200, 900, 0, 'none', null],
      [2110, 0, 900, 'supplier', 22],
    ],
    'supplier opening couples Dr 3200 / Cr 2110 (supplier)',
  );
  const rows = await sql<{ cb: string; sb: string; cl: string; sl: string }>`
    SELECT (SELECT balance::text FROM customers WHERE id = 11) AS cb,
           (SELECT balance::text FROM suppliers WHERE id = 22) AS sb,
           (SELECT balance_after::text FROM customer_ledger WHERE customer_id = 11) AS cl,
           (SELECT balance_after::text FROM supplier_ledger WHERE supplier_id = 22) AS sl`.execute(db);
  assert.deepEqual(Object.fromEntries(Object.entries(rows.rows[0]).map(([k, v]) => [k, Number(v)])), {
    cb: 700,
    sb: 900,
    cl: 700,
    sl: 900,
  });
}

async function testControlAccountPartnerRequired(db: Kysely<Database>): Promise<void> {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const lines = (partnerType: 'none' | 'supplier', partnerId: number | null) => [
    {
      accountId: 2110,
      description: 'AP',
      debit: 100,
      credit: 0,
      partnerType,
      partnerId,
      branchId: null,
      locationId: null,
    },
    {
      accountId: 6900,
      description: 'expense',
      debit: 0,
      credit: 100,
      partnerType: 'none' as const,
      partnerId: null,
      branchId: null,
      locationId: null,
    },
  ];
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        posting.postDomainJournal(trx, {
          sourceType: 'core4_control_probe',
          sourceId: 1,
          tenantId: 't1',
          accountId: 'a1',
          entryDate: new Date('2026-12-19T12:00:00Z'),
          description: 'partner-less AP',
          createdBy: 1,
          lines: lines('none', null),
        }),
      ),
    /CONTROL_ACCOUNT_PARTNER_REQUIRED|Control account 2110/,
  );
  const entryId = await db.transaction().execute((trx) =>
    posting.postDomainJournal(trx, {
      sourceType: 'core4_control_probe',
      sourceId: 2,
      tenantId: 't1',
      accountId: 'a1',
      entryDate: new Date('2026-12-19T12:00:00Z'),
      description: 'named AP',
      createdBy: 1,
      lines: lines('supplier', 21),
    }),
  );
  assert.ok(entryId > 0, 'named supplier on 2110 posts');
}

async function main(): Promise<void> {
  const { db } = await makeDb();
  try {
    await testTrxOnlyWriters(db);
    await testApplySupplierAndAvailability(db);
    await testAdvanceExcludedFromAllocation(db);
    await testSettingsOpeningCoupled(db);
    await testControlAccountPartnerRequired(db);
  } finally {
    await db.destroy();
  }
  console.log('subledger-gl-coupling-core4-a1.spec: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
