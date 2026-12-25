import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Kysely } from 'kysely';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { FiscalYearService } from '../../src/modules/accounting/services/fiscal-year.service';
import { CashFlowService } from '../../src/modules/accounting/services/cash-flow.service';
import { BalanceSheetService } from '../../src/modules/accounting/services/balance-sheet.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * Fiscal-year close and cash-flow statement bound journal_entries.entry_date
 * by the TENANT business day (INV-BUSINESS-DATE-TENANT-LOCAL), with the same
 * [start, end) instants as the P&L, balance sheet and trial balance.
 *
 * THE GAP: both used UTC midnight, so a 01:00 Cairo sale on 1 January 2027
 * (2026-12-31T23:00Z) was closed into 2026. West of UTC the closing entry,
 * dated UTC midnight of the end day, resolved to the previous local day and
 * the posting boundary refused the close.
 *
 * entry_date is TIMESTAMPTZ here, as in production. Real services and the real
 * posting boundary; only the interest accrual is stubbed.
 */

const userAuth = (tenantId: string) =>
  ({ tenantId, accountId: tenantId, role: 'admin', userId: 1, permissions: [] }) as unknown as AuthContext;

const SCHEMA = `
  SET TIME ZONE 'UTC';
  CREATE TABLE settings (tenant_id text, key text, value text);
  CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
  CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_cash_bank boolean);
  CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, name text, code text, start_date date, end_date date, status text, closing_entry_id bigint, net_profit_loss numeric, total_revenue numeric, total_expense numeric, retained_earnings_account_id bigint, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
  CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, previous_lock_date_all date, name text, start_date date, end_date date, status text, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
  CREATE TABLE accounting_settings (id bigint, tenant_id text, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint, updated_at timestamptz);
  CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date timestamptz, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz);
  CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
  CREATE TABLE accounting_installment_interest (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, recognition_date date);
  CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, resolved_at timestamptz);
  CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, status text, created_at timestamptz, total numeric, exchange_return_id bigint);
  CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, qty numeric, cost_price numeric);
  CREATE TABLE purchases (id bigserial PRIMARY KEY, tenant_id text, status text, created_at timestamptz, total numeric);
  CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, created_at timestamptz, total numeric, return_type text, exchange_return_id bigint);
  CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, qty numeric, cost_price numeric);
`;

type Db = Kysely<Database>;

/* Each tenant owns its own id range and timezone (the zone lookup is cached per tenant id). */
async function seedTenant(db: Db, tenantId: string, zone: string, base: number): Promise<void> {
  const insert = (table: string, values: unknown) =>
    db
      .insertInto(table as never)
      .values(values as never)
      .execute();
  await insert('settings', { tenant_id: tenantId, key: 'timezone', value: zone });
  await insert('settings', { tenant_id: tenantId, key: 'currency', value: 'EGP' });
  await insert('currency_exchange_rates', {
    tenant_id: tenantId,
    currency_code: 'EGP',
    exchange_rate: 1,
    is_base: true,
  });
  await insert('accounting_settings', { id: 1, tenant_id: tenantId });
  const account = (offset: number, code: string, type: string, cash = false) => ({
    id: base + offset,
    tenant_id: tenantId,
    code,
    name_ar: code,
    name_en: code,
    account_type: type,
    is_active: true,
    is_tax: false,
    is_cash_bank: cash,
  });
  await insert('accounting_accounts', [
    account(1, '1110', 'asset', true),
    account(2, '4100', 'revenue'),
    account(3, '3200', 'equity'),
    account(4, '7290', 'expense'),
  ]);
  for (const [offset, year] of [
    [6, 2026],
    [7, 2027],
  ]) {
    await insert('accounting_fiscal_years', {
      id: base + offset,
      tenant_id: tenantId,
      name: `FY${year}`,
      code: `FY${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-12-31`,
      status: 'open',
    });
  }
}

/* A cash sale: debit cash 1110, credit revenue 4100. */
async function sale(db: Db, tenantId: string, base: number, at: string, amount: number, status = 'posted') {
  const row = (await db
    .insertInto('journal_entries' as never)
    .values({
      tenant_id: tenantId,
      account_id: tenantId,
      entry_date: new Date(at),
      source_type: 'manual',
      source_id: 1,
      status,
    } as never)
    .returning('id' as never)
    .executeTakeFirstOrThrow()) as unknown as { id: number };
  const line = (accountId: number, debit: number, credit: number) => ({
    tenant_id: tenantId,
    journal_entry_id: row.id,
    account_id: accountId,
    debit,
    credit,
  });
  await db
    .insertInto('journal_entry_lines' as never)
    .values([line(base + 1, amount, 0), line(base + 2, 0, amount)] as never)
    .execute();
  return row.id;
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  await pg.exec(SCHEMA);
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const posting = new AccountingPostingService({
    ensureForScope: async () => {
      throw new Error('ensureForScope must not run for a balanced close');
    },
  } as never);
  (posting as any).recognizeInstallmentInterest = async () => {};
  const fiscal = new FiscalYearService(db, posting);
  const cashFlow = new CashFlowService(db);
  const balanceSheet = new BalanceSheetService(db);

  const revenue = async (tenantId: string, yearId: number) =>
    (await fiscal.previewFiscalYearClose(userAuth(tenantId), yearId)).totalRevenue;
  const flow = (tenantId: string, dateFrom: string, dateTo: string) =>
    cashFlow.getCashFlowStatement(userAuth(tenantId), { dateFrom, dateTo });
  const closingEntry = async (tenantId: string) =>
    (await db
      .selectFrom('journal_entries')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('source_type', '=', 'fiscal_year_closing')
      .executeTakeFirstOrThrow()) as any;

  try {
    // East of UTC (Africa/Cairo, +2 in winter).
    await seedTenant(db, 'cairo', 'Africa/Cairo', 100);
    await sale(db, 'cairo', 100, '2025-12-31T22:30:00.000Z', 1); // 00:30 on 1 Jan 2026
    await sale(db, 'cairo', 100, '2026-12-31T21:59:59.999Z', 10); // last instant of 2026
    await sale(db, 'cairo', 100, '2026-12-31T23:00:00.000Z', 100); // 01:00 on 1 Jan 2027

    assert.equal(await revenue('cairo', 106), 11, 'close 2026: first local hour in, 01:00 on 1 Jan 2027 out');
    assert.equal(await revenue('cairo', 107), 100, 'close 2027: the 01:00 Cairo sale belongs to 2027');

    const y2026 = await flow('cairo', '2026-01-01', '2026-12-31');
    assert.equal(y2026.beginningCash, 0, 'the 00:30 sale is a 2026 movement, not opening cash');
    assert.equal(y2026.netCashFlow, 11);
    assert.equal(y2026.endingCash, 11);
    const y2027 = await flow('cairo', '2027-01-01', '2027-12-31');
    assert.equal(y2027.beginningCash, 11);
    assert.equal(y2027.netCashFlow, 100);
    assert.equal(y2027.endingCash, 111);
    for (const asOfDate of ['2026-12-31', '2027-01-01']) {
      const sheet = await balanceSheet.getBalanceSheet(userAuth('cairo'), { asOfDate });
      const cash = sheet.assets.currentAssets.accounts.find((row) => row.code === '1110');
      const report = await flow('cairo', '2026-01-01', asOfDate);
      assert.equal(report.endingCash, cash?.amount, `cash flow agrees with the balance sheet at ${asOfDate}`);
    }
    await assert.rejects(() => flow('cairo', '2027-01-02', '2027-01-01'), /نهاية التقرير تسبق بدايته/);
    await assert.rejects(() => flow('cairo', '2027-02-30', '2027-12-31'), /تاريخ التقرير غير صالح/);

    // A draft in the boundary hour blocks 2027 and not 2026.
    const draftId = await sale(db, 'cairo', 100, '2026-12-31T22:30:00.000Z', 5, 'draft');
    const preview2026 = await fiscal.previewFiscalYearClose(userAuth('cairo'), 106);
    assert.equal(preview2026.unpostedEntriesCount, 0, 'a 00:30 2027 draft must not block 2026');
    assert.equal((await fiscal.previewFiscalYearClose(userAuth('cairo'), 107)).unpostedEntriesCount, 1);
    await fiscal.executeFiscalYearClose(userAuth('cairo'), 106, {});
    const cairoClose = await closingEntry('cairo');
    assert.equal(new Date(cairoClose.entry_date).toISOString(), '2026-12-31T21:59:59.999Z');
    assert.equal(await revenue('cairo', 107), 100, 'the 2026 closing entry does not leak into 2027');
    await assert.rejects(() => fiscal.executeFiscalYearClose(userAuth('cairo'), 107, {}), /مسود/);
    await db.deleteFrom('journal_entries').where('tenant_id', '=', 'cairo').where('id', '=', draftId).execute();

    // West of UTC (America/New_York, -5 in winter).
    await seedTenant(db, 'ny', 'America/New_York', 200);
    await sale(db, 'ny', 200, '2027-01-01T04:59:59.999Z', 10); // 23:59:59.999 on 31 Dec 2026
    await sale(db, 'ny', 200, '2027-01-01T05:00:00.000Z', 100); // 00:00 on 1 Jan 2027
    assert.equal(await revenue('ny', 206), 10);
    assert.equal(await revenue('ny', 207), 100);
    assert.equal((await flow('ny', '2026-01-01', '2026-12-31')).endingCash, 10);
    const nyNext = await flow('ny', '2027-01-01', '2027-12-31');
    assert.equal(nyNext.beginningCash, 10);
    assert.equal(nyNext.netCashFlow, 100);

    // The close posts (period gates accept it) and stays inside 2026.
    await fiscal.executeFiscalYearClose(userAuth('ny'), 206, {});
    const nyClose = await closingEntry('ny');
    assert.equal(new Date(nyClose.entry_date).toISOString(), '2027-01-01T04:59:59.999Z');
    assert.equal(await revenue('ny', 207), 100);
    const nySheet = await balanceSheet.getBalanceSheet(userAuth('ny'), { asOfDate: '2026-12-31' });
    assert.equal(nySheet.equity.section.accounts.find((row) => row.code === '3200')?.amount, 10);
    await fiscal.reopenFiscalYear(userAuth('ny'), 206, { reason: 'test' } as never);
    assert.equal(await revenue('ny', 206), 10, 'reopen reverses on the same day and leaves the P&L intact');
  } finally {
    await db.destroy();
  }

  console.log('fiscal-close-cash-flow-tenant-day: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
