import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { freshPGlite } from '../helpers/pglite-clone';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { SettingsImportOpeningBalances } from '../../src/modules/settings/services/settings-import/settings-import-opening-balances';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const tenantId = 'fresh-trial-tenant';
const accountId = `${tenantId}:main`;

const actor: AuthContext = {
  userId: 1,
  username: 'owner',
  role: 'admin',
  permissions: ['settings', 'canManageSettings'],
  sessionId: 'sess-fresh',
  tenantId,
  accountId,
};

async function run(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE accounting_accounts (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text,
      code text NOT NULL,
      name_ar text,
      name_en text,
      account_type text,
      parent_id bigint,
      account_group text,
      normal_balance text,
      is_active boolean DEFAULT true,
      is_system boolean DEFAULT true,
      allow_manual_entries boolean DEFAULT true,
      is_control_account boolean DEFAULT false,
      is_cash_bank boolean DEFAULT false,
      is_receivable boolean DEFAULT false,
      is_payable boolean DEFAULT false,
      is_inventory boolean DEFAULT false,
      is_tax boolean DEFAULT false,
      description_ar text,
      sort_order int,
      UNIQUE (tenant_id, code)
    );
    CREATE TABLE accounting_settings (
      tenant_id text NOT NULL,
      account_id text,
      id bigint NOT NULL,
      lock_date_all date,
      lock_date_non_adviser date,
      lock_date_tax date,
      cash_account_id bigint,
      bank_account_id bigint,
      customer_receivable_account_id bigint,
      supplier_payable_account_id bigint,
      inventory_account_id bigint,
      sales_revenue_account_id bigint,
      service_revenue_account_id bigint,
      sales_discount_account_id bigint,
      sales_return_account_id bigint,
      cogs_account_id bigint,
      purchase_account_id bigint,
      expenses_account_id bigint,
      inventory_variance_account_id bigint,
      damaged_inventory_account_id bigint,
      purchase_tax_account_id bigint,
      sales_tax_account_id bigint,
      withholding_tax_payable_account_id bigint,
      withholding_tax_receivable_account_id bigint,
      payroll_expense_account_id bigint,
      payroll_payable_account_id bigint,
      employee_advances_account_id bigint,
      other_income_account_id bigint,
      cash_over_account_id bigint,
      cash_short_account_id bigint,
      rounding_account_id bigint,
      grni_account_id bigint,
      ppv_account_id bigint,
      opening_capital_account_id bigint,
      retained_earnings_account_id bigint,
      owner_drawings_account_id bigint,
      manufacturing_overhead_account_id bigint,
      updated_at timestamptz,
      PRIMARY KEY (tenant_id, id)
    );
    CREATE TABLE accounting_fiscal_periods (
      id bigserial PRIMARY KEY,
      tenant_id text,
      fiscal_year_id bigint,
      name text,
      period_number int,
      start_date date,
      end_date date,
      status text
    );
    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      entry_no text,
      dedup_key text,
      entry_date date,
      description text,
      source_type text,
      source_id bigint,
      status text,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      posted_by bigint,
      posted_at timestamptz,
      reversal_of_entry_id bigint,
      reversed_by_entry_id bigint,
      updated_at timestamptz,
      cash_flow_category text
    );
    CREATE TABLE journal_entry_lines (
      id bigserial PRIMARY KEY,
      tenant_id text,
      journal_entry_id bigint,
      account_id bigint,
      cost_center_id bigint,
      description text,
      debit numeric,
      credit numeric,
      partner_type text,
      partner_id bigint,
      branch_id bigint,
      location_id bigint
    );
    CREATE TABLE branches (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      name text,
      code text,
      is_active boolean DEFAULT true
    );
    CREATE TABLE stock_locations (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      branch_id bigint,
      name text,
      code text,
      location_type text,
      is_active boolean DEFAULT true
    );
  `);

  const foundation = new AccountingTenantFoundationService();
  const posting = new AccountingPostingService(foundation);
  const balances = new SettingsImportOpeningBalances(
    {
      scope: (a) => ({ tenantId: String(a.tenantId), accountId: String(a.accountId) }),
      tenantFields: (a) => ({ tenant_id: String(a.tenantId), account_id: String(a.accountId) }),
    },
    posting,
  );

  // Fresh tenant starts with 0 accounting accounts
  const beforeAccounts = await db
    .selectFrom('accounting_accounts')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .execute();
  assert.equal(beforeAccounts.length, 0);

  // Importing opening stock on a brand-new tenant must auto-seed chart of accounts and post Dr 1140 / Cr 3100
  await db.transaction().execute(async (trx) => {
    await balances.postImportedOpeningStock(trx as any, {
      productId: 101,
      signedQty: 10,
      unitCost: 25,
      locationId: null,
      branchId: null,
      sourceType: 'catalog_opening_stock',
      sourceId: 101,
      actor,
    });
  });

  const seededAccounts = await db
    .selectFrom('accounting_accounts')
    .select('code')
    .where('tenant_id', '=', tenantId)
    .execute();
  assert.ok(
    seededAccounts.some((a) => a.code === '1140'),
    '1140 must be seeded automatically',
  );
  assert.ok(
    seededAccounts.some((a) => a.code === '3100'),
    '3100 must be seeded automatically',
  );

  const journals = await db.selectFrom('journal_entries').selectAll().where('tenant_id', '=', tenantId).execute();
  assert.equal(journals.length, 1, 'One opening-stock journal entry must post');
  const lines = await db
    .selectFrom('journal_entry_lines')
    .selectAll()
    .where('journal_entry_id', '=', Number(journals[0].id))
    .execute();
  assert.equal(lines.length, 2);
  assert.equal(Number(lines[0].debit) + Number(lines[1].debit), 250);
  assert.equal(Number(lines[0].credit) + Number(lines[1].credit), 250);

  await pg.close();
  console.log('settings-import-fresh-tenant-chart.spec: ok');
}

void run();
