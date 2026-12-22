/*
 * Maritime customer ledger on invoice (INV-MARITIME-CUSTOMER-LEDGER-ON-INVOICE,
 * single-write form — Axis B).
 *
 * THE BUG: issueJobSalesInvoice posted Dr 1130 through
 * postDomainJournal, whose central partner-subledger sync already
 * moves customers.balance and writes a customer_ledger row for
 * source_type 'maritime_job' — and then the slice ALSO ran a manual
 * maintain step doing the same balance increment and a second
 * ledger row. Every invoice double-counted the subledger against
 * one GL entry, so settleJobFromCustomerBalance's
 * |GL partner sum - customers.balance| <= 0.01 guard could never
 * hold after a maritime invoice. The old spec stubbed
 * postDomainJournal, so the double write was invisible to it.
 *
 * THE RULE NOW: one journal, written once. The invoice line carries
 * the customer partner metadata and the partnerSubledger narration
 * (entry_type 'sale_credit' for the overdue FIFO, reference
 * maritime_job); the central sync is the only subledger writer.
 * A job with no linked customer fails closed before posting (a
 * partner-less receivable line has no subledger owner — the
 * central sync already refused it, just with a generic message
 * after the journal insert). A linked customer that does not
 * exist in the tenant is rejected by journal partner validation
 * and posts nothing. No credit-limit/block gating is added.
 *
 * WHAT THIS PINS, driving the REAL issueJobSalesInvoice with the
 * REAL AccountingPostingService (no posting stub) on PGlite
 * (KWD base, USD live 48.5):
 * - an invoice of 100.125 USD posts ONE journal (4856.063),
 *   customers.balance becomes 4856.063 (not double), and exactly
 *   ONE customer_ledger row exists (sale_credit / maritime_job,
 *   same amount and balance_after);
 * - a second invoice accumulates: balance, ledger sum and GL
 *   partner sum stay exactly equal;
 * - a job with no customer is rejected and posts no journal;
 * - a job whose linked customer does not exist is rejected,
 *   posts no journal, and leaves the job totals untouched;
 * - source pin: the invoicing slice contains no manual customer
 *   balance/ledger write; the expense-voucher path writes no
 *   customer ledger.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { MaritimeFreightService } from '../../src/modules/maritime-freight/maritime-freight.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;
  const fakeFoundation: any = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  };
  const posting = new AccountingPostingService(fakeFoundation);
  const service = new MaritimeFreightService(db, {} as never, {} as never, posting);

  async function customerBalance(): Promise<number> {
    const row = (await (db as any)
      .selectFrom('customers')
      .select('balance')
      .where('id', '=', 4)
      .executeTakeFirstOrThrow()) as any;
    return Number(row.balance);
  }

  async function ledgerRows(): Promise<
    Array<{ amount: number; balance_after: number; entry_type: string; reference_type: string; reference_id: number }>
  > {
    const rows = (await (db.selectFrom('customer_ledger' as never).selectAll() as any).execute()) as any[];
    rows.sort((a, b) => Number(a.id) - Number(b.id));
    return rows.map((r) => ({
      amount: Number(r.amount),
      balance_after: Number(r.balance_after),
      entry_type: String(r.entry_type),
      reference_type: String(r.reference_type),
      reference_id: Number(r.reference_id),
    }));
  }

  async function glPartnerSum(): Promise<number> {
    const rows = (await (db as any)
      .selectFrom('journal_entry_lines')
      .selectAll()
      .where('partner_type', '=', 'customer')
      .where('partner_id', '=', 4)
      .execute()) as any[];
    return rows.reduce((sum, r) => sum + Number(r.debit || 0) - Number(r.credit || 0), 0);
  }

  async function journalCount(): Promise<number> {
    const rows = (await (db as any).selectFrom('journal_entries').selectAll().execute()) as any[];
    return rows.length;
  }

  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE currency_exchange_rate_history (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, effective_from timestamptz);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, allow_manual_entries boolean, is_control_account boolean, is_receivable boolean, is_payable boolean, is_inventory boolean);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, updated_at timestamptz);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
      CREATE TABLE cost_centers (id bigserial PRIMARY KEY, tenant_id text, code text, name text, dimension text, is_active boolean, description text);
      CREATE TABLE maritime_jobs (id bigint PRIMARY KEY, tenant_id text, job_number text, customer_name text, customer_id bigint, status text, cost_center_id text, client_invoiced_total numeric, client_paid_total numeric, carrier_cost_total numeric, other_costs_total numeric, net_profit numeric, payment_status text, paid_at timestamptz, updated_at timestamptz);
      CREATE TABLE maritime_job_charges (id bigserial PRIMARY KEY, tenant_id text, job_id text, sell_amount numeric);
      CREATE TABLE maritime_quotations (id bigint PRIMARY KEY, tenant_id text, final_total_local numeric);
      CREATE TABLE maritime_invoice_idempotency (id bigserial PRIMARY KEY, tenant_id text, request_key text, job_id bigint, journal_entry_id bigint, amount numeric);
      CREATE TABLE maritime_credit_allocations (id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, job_id bigint, amount numeric);
      INSERT INTO maritime_job_charges (tenant_id, job_id, sell_amount) VALUES ('t1','1',20000),('t1','2',20000),('t1','3',20000);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, cash_flow_category text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, updated_at timestamptz);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric, updated_at timestamptz, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, van_trip_id bigint, gps_lat numeric, gps_lng numeric, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE maritime_containers (id bigserial PRIMARY KEY, tenant_id text, job_id text);
      CREATE TABLE maritime_job_milestones (id bigserial PRIMARY KEY, tenant_id text, job_id text, occurred_at timestamptz);
      CREATE TABLE maritime_cargo_insurances (id bigserial PRIMARY KEY, tenant_id text, job_id text);
      CREATE TABLE maritime_warehouse_receipts (id bigserial PRIMARY KEY, tenant_id text, job_id text);
      CREATE TABLE maritime_inland_trucking_trips (id bigserial PRIMARY KEY, tenant_id text, job_id text);
      INSERT INTO settings VALUES ('t1','currency','"KWD"');
      INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('t1','KWD',1,true),('t1','USD',48.5,false);
      INSERT INTO currency_exchange_rate_history (tenant_id, currency_code, exchange_rate, effective_from) VALUES ('t1','USD',48.5,'2020-01-01T00:00:00Z');
      INSERT INTO accounting_accounts (id, tenant_id, code, is_active, is_receivable, is_payable) VALUES
        (10,'t1','1130',true,true,false),(20,'t1','4200',true,false,false),
        (30,'t1','6400',true,false,false),(40,'t1','2110',true,false,true);
      INSERT INTO accounting_settings (id, tenant_id) VALUES (1,'t1');
      INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (4,'t1','a1','Acme',0);
      INSERT INTO maritime_jobs (id, tenant_id, job_number, customer_name, customer_id, status, client_invoiced_total, client_paid_total, carrier_cost_total, other_costs_total, net_profit) VALUES
        (1,'t1','JOB-1','Acme',4,'open',0,0,0,0,0),
        (2,'t1','JOB-2','Nobody',NULL,'open',0,0,0,0,0),
        (3,'t1','JOB-3','Ghost',999,'open',0,0,0,0,0);
    `);

    // 1. First invoice: ONE journal, balance and ONE ledger row agree.
    const first = await service.issueJobSalesInvoice(auth, '1', {
      requestKey: 'p7-maritime-customer-ledger-1',
      amount: 100.125,
      currency: 'USD',
    });
    assert.equal(await journalCount(), 1, 'exactly one GL entry');
    assert.equal(await customerBalance(), 4856.063, 'balance moved once, not double');
    assert.deepEqual(await ledgerRows(), [
      {
        amount: 4856.063,
        balance_after: 4856.063,
        entry_type: 'sale_credit',
        reference_type: 'maritime_job',
        reference_id: 1,
      },
    ]);
    assert.equal(await glPartnerSum(), 4856.063);
    assert.equal(Number((first.job as { client_invoiced_total: number }).client_invoiced_total), 4856.063);

    // 2. Second invoice accumulates; GL, ledger and balance stay equal.
    await service.issueJobSalesInvoice(auth, '1', {
      requestKey: 'p7-maritime-customer-ledger-2',
      amount: 100.125,
      currency: 'USD',
    });
    assert.equal(await journalCount(), 2);
    assert.equal(await customerBalance(), 9712.126);
    const rows2 = await ledgerRows();
    assert.equal(rows2.length, 2, 'one ledger row per invoice');
    assert.equal(rows2[1].balance_after, 9712.126);
    assert.equal(
      rows2.reduce((sum, r) => sum + r.amount, 0),
      await customerBalance(),
    );
    assert.equal(await glPartnerSum(), await customerBalance());

    // 3. No linked customer: fails closed, posts nothing.
    await assert.rejects(
      service.issueJobSalesInvoice(auth, '2', {
        requestKey: 'p7-maritime-customer-ledger-3',
        amount: 50,
        currency: 'USD',
      }),
      /غير مرتبطة بعميل/,
    );
    assert.equal(await journalCount(), 2);
    assert.equal((await ledgerRows()).length, 2);
    assert.equal(await customerBalance(), 9712.126);

    // 4. Linked customer that does not exist: rejected, no journal
    //    survives, job totals untouched.
    await assert.rejects(
      service.issueJobSalesInvoice(auth, '3', {
        requestKey: 'p7-maritime-customer-ledger-4',
        amount: 50,
        currency: 'USD',
      }),
    );
    assert.equal(await journalCount(), 2);
    const ghost = (await (db as any)
      .selectFrom('maritime_jobs')
      .selectAll()
      .where('id', '=', 3)
      .executeTakeFirstOrThrow()) as any;
    assert.equal(Number(ghost.client_invoiced_total), 0);
    assert.equal((await ledgerRows()).length, 2);

    // 5. Source pin: no manual subledger write in the slice; the
    //    invoice carries partner metadata + narration for the
    //    central sync; the expense-voucher path writes no customer
    //    ledger (supplier subledger undecided).
    const source = readFileSync(
      resolve(__dirname, '../../src/modules/maritime-freight/maritime-freight-invoicing.service.ts'),
      'utf8',
    );
    assert.ok(!source.includes('maintainCustomerLedgerForInvoice(trx'), 'manual maintain step must stay removed');
    assert.ok(!source.includes("updateTable('customers')"), 'no manual customers.balance write in the slice');
    assert.ok(!source.includes('recordCustomerLedgerEntry'), 'no manual customer_ledger write in the slice');
    const invoiceStart = source.indexOf('async issueJobSalesInvoice(');
    const expenseStart = source.indexOf('async recordJobExpenseVoucher(');
    const settleStart = source.indexOf('async settleJobFromCustomerBalance(');
    assert.ok(invoiceStart > 0 && expenseStart > invoiceStart && settleStart > expenseStart);
    const invoiceBody = source.slice(invoiceStart, expenseStart);
    assert.ok(invoiceBody.includes('partnerSubledger'), 'invoice must pass central-sync narration metadata');
    assert.ok(invoiceBody.includes("partnerType: 'customer'"), 'invoice line must carry customer partner metadata');
    const expenseBody = source.slice(expenseStart, settleStart);
    assert.ok(!expenseBody.includes('customer_ledger'));

    console.log('maritime customer ledger on invoice checks passed');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
