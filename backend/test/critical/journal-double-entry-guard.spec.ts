/*
 * Double-entry guard: every place that inserts journal lines refuses an
 * unbalanced entry before writing anything, at the tenant's book digits.
 *
 * The writers are the posting core (postDomainJournal), the manual
 * journal, the draft journal and the manual reversal. Which files may
 * insert journal lines at all is pinned by
 * supplier-treasury-journal-single-owner.spec.ts.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingService } from '../../src/modules/accounting/accounting.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;

const SCHEMA = `
  CREATE TABLE settings (tenant_id text, key text, value text);
  CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
  CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, allow_manual_entries boolean, is_control_account boolean, is_receivable boolean, is_payable boolean, is_inventory boolean);
  CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, updated_at timestamptz);
  CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
  CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, cash_flow_category text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, updated_at timestamptz);
  CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
  CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text);
  CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0, is_active boolean, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
  CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0, is_active boolean);
  CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, stock_qty numeric, cost_price numeric, is_active boolean);
  INSERT INTO settings VALUES ('t1', 'currency', '"EGP"');
  INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('t1', 'EGP', 1, true);
  INSERT INTO accounting_settings (id, tenant_id) VALUES (1, 't1');
  INSERT INTO accounting_accounts VALUES
    (10, 't1', '1110', 'a', 'Cash', 'asset', true, false, NULL, true, false, false, false, false),
    (20, 't1', '9001', 'b', 'Revenue', 'revenue', true, false, NULL, true, false, false, false, false),
    (70, 't1', '7290', 'c', 'Rounding', 'expense', true, false, NULL, true, false, false, false, false);
`;

/** Two minor units apart: beyond the one-unit rounding band. */
const UNBALANCED = [
  { accountId: 10, debit: 100.02, credit: 0 },
  { accountId: 20, debit: 0, credit: 100 },
];

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  await pg.exec(SCHEMA);
  const foundation: any = { ensureForAuth: async () => undefined, ensureForScope: async () => undefined };
  const posting = new AccountingPostingService(foundation);
  const service = new AccountingService(db as any, foundation, posting as any);
  const count = async (table: string) =>
    Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)}`.execute(db)).rows[0].n);
  const refuses = async (label: string, work: () => Promise<unknown>, rows: number) => {
    await assert.rejects(work, label);
    assert.equal(await count('journal_entry_lines'), rows, `${label}: no line may be written`);
  };

  await refuses(
    'posting core',
    () =>
      db.transaction().execute((trx) =>
        posting.postDomainJournal(
          trx as any,
          {
            sourceType: 'manual',
            sourceId: 1,
            tenantId: 't1',
            accountId: 'a1',
            entryDate: new Date(),
            description: 'unbalanced',
            createdBy: 1,
            lines: UNBALANCED.map((line) => ({ ...line, description: 'x', partnerType: 'none', partnerId: null })),
          } as any,
        ),
      ),
    0,
  );
  await refuses(
    'manual journal',
    () =>
      service.createManualJournalEntry(
        { entryDate: '2026-10-01', description: 'm', cashFlowCategory: 'operating', lines: UNBALANCED } as any,
        auth,
      ),
    0,
  );
  await refuses(
    'draft journal',
    () =>
      service.createDraftJournalEntry(
        // the draft path tolerates up to five units of rounding dust
        { description: 'd', lines: [UNBALANCED[0], { accountId: 20, debit: 0, credit: 99 }] } as any,
        auth,
      ),
    0,
  );
  assert.equal(await count('journal_entries'), 0, 'refused entries leave no header');

  // A stored entry that does not balance must not be mirrored.
  await pg.exec(`
    INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description, source_type, status)
      VALUES (900, 't1', 'a1', 'JE-00000900', '2026-10-01', 'legacy', 'manual', 'posted');
    INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, debit, credit, partner_type)
      VALUES ('t1', 900, 10, 100.02, 0, 'none'), ('t1', 900, 20, 0, 100, 'none');
  `);
  await refuses('manual reversal', () => service.reverseJournalEntry(900, 'why', auth), 2);
  assert.equal(await count('journal_entries'), 1, 'no reversal header');

  // Control: the same stored entry, balanced, reverses.
  await pg.exec(`UPDATE journal_entry_lines SET debit = 100 WHERE journal_entry_id = 900 AND debit > 0`);
  await service.reverseJournalEntry(900, 'why', auth);
  assert.equal(await count('journal_entry_lines'), 4);

  await db.destroy();
  console.log('journal double-entry guard passed');
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
