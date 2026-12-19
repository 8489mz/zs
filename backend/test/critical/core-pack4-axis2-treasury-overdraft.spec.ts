import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  canonicalLockIds,
  lockAccountingAccountsAsc,
  lockCashierShiftsAsc,
  lockSupplierPaymentsAsc,
  lockSuppliersAsc,
} from '../../src/common/utils/canonical-lock-order';
import { assertCashBankSufficientUnderLock } from '../../src/common/utils/cash-bank-overdraft.util';
import { assertCashDrawerSufficientUnderLock } from '../../src/common/utils/cash-drawer-payout.util';
import { recordTreasuryTransaction } from '../../src/common/utils/treasury-transaction-writer';
import { up as migration0368Up } from '../../src/database/migrations/2040000000368_core_pack4_treasury_overdraft_chart';

/*
 * Core Pack 4 Axis 2 — treasury overdraft guard, canonical lock order,
 * treasury chart identity, and migration 0368.
 *
 * Drives production code on PGlite: the ascending lock helpers, the
 * journal-posting overdraft assert (block / warn-only / bank facility /
 * physical-cash limit ignored / exempt source), the drawer payout
 * assert under the shift lock, the treasury writer's mandatory
 * paymentChannel + chart resolution, and migration 0368 (backfill,
 * NOT VALID checks on new writes only, guard default TRUE for new
 * tenants and FALSE for existing ones).
 */

async function makeDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE accounting_accounts (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      code text NOT NULL,
      is_active boolean NOT NULL DEFAULT TRUE,
      is_tax boolean NOT NULL DEFAULT FALSE,
      account_group text NOT NULL DEFAULT 'assets',
      is_cash_bank boolean NOT NULL DEFAULT FALSE,
      overdraft_limit numeric NOT NULL DEFAULT 0
    );
    CREATE TABLE accounting_settings (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      cash_account_id bigint,
      bank_account_id bigint,
      enforce_treasury_overdraft_guard boolean NOT NULL DEFAULT TRUE
    );
    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      status text NOT NULL DEFAULT 'posted',
      source_type text,
      source_id bigint,
      reversal_of_entry_id bigint
    );
    CREATE TABLE journal_entry_lines (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      journal_entry_id bigint NOT NULL,
      account_id bigint NOT NULL,
      debit numeric NOT NULL DEFAULT 0,
      credit numeric NOT NULL DEFAULT 0
    );
    CREATE TABLE treasury_transactions (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      txn_type text NOT NULL,
      amount numeric NOT NULL,
      payment_channel text,
      chart_account_id bigint,
      request_key text,
      note text NOT NULL DEFAULT '',
      reference_type text,
      reference_id bigint,
      return_document_id bigint,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE suppliers (id bigserial PRIMARY KEY, tenant_id text NOT NULL, balance numeric NOT NULL DEFAULT 0);
    CREATE TABLE supplier_payments (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, supplier_id bigint,
      amount numeric NOT NULL, is_advance boolean NOT NULL DEFAULT FALSE,
      applied_amount numeric NOT NULL DEFAULT 0
    );
    CREATE TABLE cashier_shifts (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL DEFAULT 'open',
      expected_cash numeric NOT NULL DEFAULT 0
    );
  `);
  return db;
}

async function seedTenant(
  db: Kysely<Database>,
  tenantId: string,
  enforce: boolean,
): Promise<{ cashId: number; safeId: number; bankId: number }> {
  const accounts = await sql<{ id: string; code: string }>`
    INSERT INTO accounting_accounts (tenant_id, code, is_cash_bank, overdraft_limit) VALUES
      (${tenantId}, '1110', TRUE, 999),
      (${tenantId}, '1111', TRUE, 0),
      (${tenantId}, '1120', TRUE, 50),
      (${tenantId}, '5110', FALSE, 0)
    RETURNING id::text AS id, code
  `.execute(db);
  const byCode = new Map(accounts.rows.map((r) => [r.code, Number(r.id)]));
  await sql`
    INSERT INTO accounting_settings (tenant_id, cash_account_id, bank_account_id, enforce_treasury_overdraft_guard)
    VALUES (${tenantId}, ${byCode.get('1110')}, ${byCode.get('1120')}, ${enforce})
  `.execute(db);
  return { cashId: byCode.get('1110')!, safeId: byCode.get('1111')!, bankId: byCode.get('1120')! };
}

async function seedGlBalance(db: Kysely<Database>, tenantId: string, accountId: number, amount: number): Promise<void> {
  const entry = await sql<{ id: string }>`
    INSERT INTO journal_entries (tenant_id, status, source_type) VALUES (${tenantId}, 'posted', 'opening_balance')
    RETURNING id::text AS id
  `.execute(db);
  await sql`
    INSERT INTO journal_entry_lines (tenant_id, journal_entry_id, account_id, debit, credit)
    VALUES (${tenantId}, ${Number(entry.rows[0].id)}, ${accountId}, ${amount}, 0)
  `.execute(db);
}

async function main(): Promise<void> {
  const db = await makeDb();
  const warnings: string[] = [];
  const logger = { warn: (m: string) => warnings.push(m) };

  // --- canonical lock ids: dedupe + ascending, junk dropped
  assert.deepEqual(canonicalLockIds([9, 3, 3, 7, 0, -1, Number.NaN]), [3, 7, 9]);

  // --- enforcing tenant: cash 100, bank 100 with 50 facility
  const t1 = await seedTenant(db, 't1', true);
  await seedGlBalance(db, 't1', t1.cashId, 100);
  await seedGlBalance(db, 't1', t1.bankId, 100);

  await db.transaction().execute(async (trx) => {
    // Accounts lock ascending in one query regardless of input order.
    const locked = await lockAccountingAccountsAsc(trx as any, 't1', [t1.bankId, t1.cashId, t1.cashId]);
    assert.deepEqual(
      locked.map((a) => a.id),
      [t1.cashId, t1.bankId].sort((a, b) => a - b),
    );
    assert.equal(locked.find((a) => a.id === t1.bankId)?.overdraft_limit, 50);

    const credit = (accountId: number, amount: number) => [{ accountId, debit: 0, credit: amount }];
    const base = {
      tenantId: 't1',
      lockedAccounts: locked,
      bookDigits: 2,
      sourceType: 'expense',
      sourceId: 1,
      exemptSource: false,
      logger,
    };

    // Cash credit beyond balance blocks (stored 999 limit ignored for 111x).
    await assert.rejects(
      () => assertCashBankSufficientUnderLock(trx, { ...base, lines: credit(t1.cashId, 150) }),
      /TREASURY_OVERDRAFT_GUARD|لا يكفي/,
    );
    // Cash credit exactly to zero passes.
    await assertCashBankSufficientUnderLock(trx, { ...base, lines: credit(t1.cashId, 100) });
    // Bank credit into the facility passes; beyond it blocks.
    await assertCashBankSufficientUnderLock(trx, { ...base, lines: credit(t1.bankId, 140) });
    await assert.rejects(
      () => assertCashBankSufficientUnderLock(trx, { ...base, lines: credit(t1.bankId, 160) }),
      /TREASURY_OVERDRAFT_GUARD|لا يكفي/,
    );
    // Netting: debit + credit on the same account nets before the check.
    await assertCashBankSufficientUnderLock(trx, {
      ...base,
      lines: [
        { accountId: t1.cashId, debit: 80, credit: 0 },
        { accountId: t1.cashId, debit: 0, credit: 150 },
      ],
    });
    // Exempt source posts but logs.
    const before = warnings.length;
    await assertCashBankSufficientUnderLock(trx, { ...base, exemptSource: true, lines: credit(t1.cashId, 150) });
    assert.equal(warnings.length, before + 1);
  });

  // --- warn-only tenant (existing-tenant migration default): posts + logs
  const t2 = await seedTenant(db, 't2', false);
  await seedGlBalance(db, 't2', t2.cashId, 10);
  await db.transaction().execute(async (trx) => {
    const locked = await lockAccountingAccountsAsc(trx as any, 't2', [t2.cashId]);
    const before = warnings.length;
    await assertCashBankSufficientUnderLock(trx, {
      tenantId: 't2',
      lockedAccounts: locked,
      bookDigits: 2,
      sourceType: 'expense',
      sourceId: 2,
      exemptSource: false,
      logger,
      lines: [{ accountId: t2.cashId, debit: 0, credit: 500 }],
    });
    assert.equal(warnings.length, before + 1);
    assert.match(warnings[warnings.length - 1], /warn-only/);
  });

  // --- supplier / payment / shift locks return ascending
  await sql`INSERT INTO suppliers (id, tenant_id) VALUES (30, 't1'), (10, 't1'), (20, 't1')`.execute(db);
  await sql`INSERT INTO supplier_payments (id, tenant_id, supplier_id, amount) VALUES (7, 't1', 10, 5), (3, 't1', 10, 5)`.execute(
    db,
  );
  await sql`INSERT INTO cashier_shifts (id, tenant_id, status, expected_cash) VALUES (5, 't1', 'open', 40), (2, 't1', 'open', 60)`.execute(
    db,
  );
  await db.transaction().execute(async (trx) => {
    const suppliers = await lockSuppliersAsc(trx as any, 't1', [30, 10, 20]);
    assert.deepEqual(
      suppliers.map((r) => Number(r.id)),
      [10, 20, 30],
    );
    const payments = await lockSupplierPaymentsAsc(trx as any, 't1', [7, 3]);
    assert.deepEqual(
      payments.map((r) => Number(r.id)),
      [3, 7],
    );
    const shifts = await lockCashierShiftsAsc(trx as any, 't1', [5, 2]);
    assert.deepEqual(
      shifts.map((r) => Number(r.id)),
      [2, 5],
    );

    // Drawer payout assert under the shift lock: stored expected 40.
    await assertCashDrawerSufficientUnderLock(trx as any, { tenantId: 't1', shiftId: 5, amount: 40, digits: 2 });
    await assert.rejects(
      () => assertCashDrawerSufficientUnderLock(trx as any, { tenantId: 't1', shiftId: 5, amount: 41, digits: 2 }),
      /DRAWER|درج|غير كافية/,
    );
    // Live computation wins over the stored figure.
    await assertCashDrawerSufficientUnderLock(trx as any, {
      tenantId: 't1',
      shiftId: 5,
      amount: 90,
      digits: 2,
      computeExpectedCash: async () => 100,
    });
  });

  // --- treasury writer: channel mandatory, chart resolved/stored
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        recordTreasuryTransaction(trx, {
          tenantId: 't1',
          accountId: 't1',
          txnType: 'expense',
          amount: -5,
          paymentChannel: undefined as any,
        }),
      ),
    /INVALID_TREASURY_PAYMENT_CHANNEL|paymentChannel/,
  );
  await db.transaction().execute(async (trx) => {
    await recordTreasuryTransaction(trx, {
      tenantId: 't1',
      accountId: 't1',
      txnType: 'expense',
      amount: -5,
      paymentChannel: 'cash',
    });
    await recordTreasuryTransaction(trx, {
      tenantId: 't1',
      accountId: 't1',
      txnType: 'supplier_payment',
      amount: -7,
      paymentChannel: 'bank_transfer',
    });
    await recordTreasuryTransaction(trx, {
      tenantId: 't1',
      accountId: 't1',
      txnType: 'safe_drop',
      amount: -9,
      paymentChannel: 'cash',
      chartAccountId: t1.safeId,
    });
  });
  const rows = await sql<{ txn_type: string; payment_channel: string; chart_account_id: string }>`
    SELECT txn_type, payment_channel, chart_account_id::text AS chart_account_id
    FROM treasury_transactions WHERE tenant_id = 't1' ORDER BY id ASC
  `.execute(db);
  assert.deepEqual(
    rows.rows.map((r) => [r.txn_type, r.payment_channel, Number(r.chart_account_id)]),
    [
      ['expense', 'cash', t1.cashId],
      ['supplier_payment', 'bank_transfer', t1.bankId],
      ['safe_drop', 'cash', t1.safeId],
    ],
  );
  // No chart account for the tenant: fail closed, never a NULL chart row.
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        recordTreasuryTransaction(trx, {
          tenantId: 'ghost',
          accountId: 'ghost',
          txnType: 'expense',
          amount: -5,
          paymentChannel: 'cash',
        }),
      ),
    /TREASURY_CHART_ACCOUNT_REQUIRED/,
  );

  // --- migration 0368 on a pre-migration schema
  const pg2 = await freshPGlite();
  const db2 = new Kysely<any>({ dialect: new PGliteDialect(pg2) });
  await pg2.exec(`
    CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text NOT NULL, code text NOT NULL);
    CREATE TABLE accounting_settings (id bigserial PRIMARY KEY, tenant_id text NOT NULL, cash_account_id bigint, bank_account_id bigint);
    CREATE TABLE treasury_transactions (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      txn_type text NOT NULL, amount numeric NOT NULL, payment_channel text, note text NOT NULL DEFAULT ''
    );
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text NOT NULL, amount numeric NOT NULL);
    INSERT INTO accounting_accounts (id, tenant_id, code) VALUES (1, 'old', '1110'), (2, 'old', '1120');
    INSERT INTO accounting_settings (tenant_id, cash_account_id, bank_account_id) VALUES ('old', 1, 2);
    INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, amount, payment_channel) VALUES
      ('old', 'old', 'expense', -5, 'cash'),
      ('old', 'old', 'supplier_payment', -7, 'bank'),
      ('old', 'old', 'legacy', -3, NULL);
    INSERT INTO supplier_payments (tenant_id, amount) VALUES ('old', -100);
  `);
  await migration0368Up(db2);
  const backfilled = await sql<{ txn_type: string; chart_account_id: string | null }>`
    SELECT txn_type, chart_account_id::text AS chart_account_id FROM treasury_transactions ORDER BY id ASC
  `.execute(db2);
  assert.deepEqual(
    backfilled.rows.map((r) => [r.txn_type, r.chart_account_id === null ? null : Number(r.chart_account_id)]),
    [
      ['expense', 1],
      ['supplier_payment', 2],
      ['legacy', null],
    ],
  );
  // Existing tenant warn-only; a tenant created after defaults to enforcing.
  await sql`INSERT INTO accounting_settings (tenant_id) VALUES ('new-tenant')`.execute(db2);
  const guards = await sql<{ tenant_id: string; enforce: boolean }>`
    SELECT tenant_id, enforce_treasury_overdraft_guard AS enforce FROM accounting_settings ORDER BY id ASC
  `.execute(db2);
  assert.deepEqual(
    guards.rows.map((r) => [r.tenant_id, r.enforce]),
    [
      ['old', false],
      ['new-tenant', true],
    ],
  );
  // NOT VALID checks bite on NEW writes only (legacy rows above survive).
  await assert.rejects(
    () => sql`INSERT INTO supplier_payments (tenant_id, amount) VALUES ('old', -1)`.execute(db2),
    /chk_supplier_payments_amount_positive/,
  );
  await assert.rejects(
    () =>
      sql`INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, amount, payment_channel) VALUES ('old', 'old', 'expense', -1, 'cash')`.execute(
        db2,
      ),
    /chk_treasury_transactions_chart_account_present/,
  );
  await assert.rejects(
    () =>
      sql`INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, amount, chart_account_id) VALUES ('old', 'old', 'expense', -1, 1)`.execute(
        db2,
      ),
    /chk_treasury_transactions_payment_channel_present/,
  );
  // Re-running up() is idempotent and never flips an opted-in tenant.
  await sql`UPDATE accounting_settings SET enforce_treasury_overdraft_guard = TRUE WHERE tenant_id = 'old'`.execute(
    db2,
  );
  await migration0368Up(db2);
  const after = await sql<{ enforce: boolean }>`
    SELECT enforce_treasury_overdraft_guard AS enforce FROM accounting_settings WHERE tenant_id = 'old'
  `.execute(db2);
  assert.equal(after.rows[0].enforce, true);

  console.log('core-pack4-axis2-treasury-overdraft: OK');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
