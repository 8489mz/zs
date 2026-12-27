/*
 * INV-VAN-ELECTRONIC-COLLECTION-TREASURY (2026-12-27, Emad nightly
 * alert: TREASURY_GL_RECONCILIATION=1 with no account or amount):
 * an electronic field collection debits bank GL (1120) in
 * postVanFieldCollection but wrote NO treasury_transactions row, so
 * the bank subledger sat below the GL by the collected amount and
 * the nightly guard flagged drift. The reversal credited bank GL
 * the same way, also with no treasury row.
 *
 * THE RULE: every electronic field collection posts exactly one
 * bank treasury row (+amount, real channel, chart = the bank
 * account the journal debited, request_key keyed on the payment),
 * and its reversal posts exactly one compensating row (-amount).
 * Replays dedup on the request_key — including a legacy journal
 * that predates the treasury row, which heals on replay instead of
 * double-posting. Cash collections stay custody-only: no treasury
 * row (the money is with the rep until settlement).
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

async function main() {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;
  const inTx = <T>(fn: (trx: any) => Promise<T>): Promise<T> => db.transaction().execute(fn);
  try {
    await pg.exec(`
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
        name_ar text DEFAULT '', name_en text DEFAULT '', is_active boolean DEFAULT true,
        allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false, account_group text DEFAULT '',
        is_control_account boolean DEFAULT false,is_receivable boolean DEFAULT false,is_payable boolean DEFAULT false,is_inventory boolean DEFAULT false, account_type text DEFAULT '');
      CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
        bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
        inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
        cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
        purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
        lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text,
        period_number int, start_date date, end_date date);
      CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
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
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE tenants (id text PRIMARY KEY);
      INSERT INTO tenants VALUES ('t1');
      INSERT INTO settings VALUES ('t1','currency','EGP');
      INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, default_branch_id bigint);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text);
      INSERT INTO customers VALUES (25,'t1','Customer 25');
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        txn_type text, amount numeric, note text, reference_type text, reference_id bigint,
        request_key text, return_document_id bigint, branch_id bigint, location_id bigint,
        created_by bigint, payment_channel text, chart_account_id bigint, cashier_shift_id bigint,
        created_at timestamptz DEFAULT NOW());
      CREATE UNIQUE INDEX idx_treasury_txns_drawer_request_key_uniq
        ON treasury_transactions (tenant_id, request_key) WHERE request_key IS NOT NULL;
      INSERT INTO accounting_settings VALUES
        (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
    `);
    for (const code of [1110, 1120, 1130]) {
      await pg.query('INSERT INTO accounting_accounts(id,tenant_id,code) VALUES ($1,$2,$3)', [
        code,
        't1',
        String(code),
      ]);
    }
    const treasuryRows = async () => {
      const rows = await pg.query<{
        txn_type: string;
        amount: string;
        payment_channel: string;
        chart_account_id: string;
        request_key: string;
      }>(
        `SELECT txn_type, amount, payment_channel, chart_account_id, request_key
           FROM treasury_transactions WHERE tenant_id='t1' ORDER BY id`,
      );
      return rows.rows.map((r) => ({ ...r, amount: Number(r.amount), chart_account_id: Number(r.chart_account_id) }));
    };

    // 1. Electronic collection: bank GL debit AND one bank treasury row.
    const electronic = { amount: 500, customerId: 25, branchId: null, locationId: null, paymentMethod: 'instapay' };
    const first = await inTx((trx) => posting.postVanFieldCollection(trx, 77, electronic, auth));
    assert.equal(first.posted, true);
    assert.deepEqual(await treasuryRows(), [
      {
        txn_type: 'van_field_collection',
        amount: 500,
        payment_channel: 'instapay',
        chart_account_id: 1120,
        request_key: 'van-field-collection:77',
      },
    ]);

    // 2. Replay: no second journal, no second treasury row.
    const replay = await inTx((trx) => posting.postVanFieldCollection(trx, 77, electronic, auth));
    assert.equal(replay.posted, false);
    assert.equal((await treasuryRows()).length, 1);

    // 3. Legacy heal: journal exists, treasury row missing (the Emad
    //    drift) — replay recreates exactly the missing row.
    await pg.query(`DELETE FROM treasury_transactions WHERE request_key='van-field-collection:77'`);
    const healed = await inTx((trx) => posting.postVanFieldCollection(trx, 77, electronic, auth));
    assert.equal(healed.posted, false);
    assert.equal((await treasuryRows()).length, 1);
    assert.equal((await treasuryRows())[0].amount, 500);

    // 4. Reversal: compensating treasury row, replay dedups.
    const reversal = { ...electronic, reversalReason: 'دفعة مكررة' };
    const reversed = await inTx((trx) => posting.postVanFieldCollection(trx, 77, reversal, auth));
    assert.equal(reversed.posted, true);
    const reversalReplay = await inTx((trx) => posting.postVanFieldCollection(trx, 77, reversal, auth));
    assert.equal(reversalReplay.posted, false);
    const rows = await treasuryRows();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], {
      txn_type: 'van_field_collection_reversal',
      amount: -500,
      payment_channel: 'instapay',
      chart_account_id: 1120,
      request_key: 'van-field-collection-reversal:77',
    });
    // Bank subledger nets to zero, matching the GL after reversal.
    assert.equal(
      rows.reduce((sum, r) => sum + r.amount, 0),
      0,
    );

    // 5. Cash collection: custody only, no treasury row.
    const cash = await inTx((trx) =>
      posting.postVanFieldCollection(
        trx,
        78,
        { amount: 300, customerId: 25, branchId: null, locationId: null, paymentMethod: 'cash' },
        auth,
      ),
    );
    assert.equal(cash.posted, true);
    assert.equal((await treasuryRows()).length, 2);

    console.log('van-electronic-collection-treasury: PASS');
  } finally {
    await db.destroy();
    await pg.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
