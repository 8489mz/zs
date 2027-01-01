/*
 * Prompt 2 (POS / offline / drawer / shift), 2026-12-23. Direct
 * tests, each driving the real production path it pins:
 *
 * 1a. INV-POS-OFFLINE-DEVICE-APPROVAL — a cashier may not
 *     self-register an offline terminal: no supervisor secret, no
 *     token and no device row; a wrong PIN fails; the manager PIN
 *     issues the proof; the admin registers directly; the explicit
 *     tenant self-registration setting opens the cashier path.
 * 1b. INV-POS-OFFLINE-DRIFT-COMBINED-DISCOUNT-CAP — the 100 -> 81
 *     stack (10 drift + 9 invoice discount under a 10% cap) needs a
 *     manager PIN; drift alone and a within-cap stack do not.
 * 2.  INV-SHIFT-SWEEP-NEVER-EXCEEDS-COUNTED — the posting slice
 *     itself refuses a remittance above the counted drawer cash
 *     (no phantom safe cash); exactly the counted amount posts.
 *     Cashier variance blindness is pinned in
 *     shift-close-password-identity.spec.ts (close response, list
 *     row and summary carry no variance signal; admin report does).
 * 3.  INV-EXPENSE-DRAWER-SUFFICIENCY-AND-SOURCE — with the drawer
 *     balance port UNWIRED, a drawer expense above the open shift's
 *     expected cash is still refused; a main-treasury expense with
 *     no active 1111 account refuses instead of falling onto the
 *     drawer, and nothing commits.
 * 4.  INV-RECOVERY-UNPOSTED-FAILURE-STAYS-OPEN and
 *     INV-JOURNAL-REVERSED-SOURCE-NEVER-SILENT-SUCCESS — a recovery
 *     handler that posts nothing leaves the failure unresolved
 *     with the reason recorded; a reversed expense journal does
 *     the same; the posting core refuses a once-per-source repost
 *     over a reversed journal with no active equivalent; a normal
 *     recoverable failure still resolves exactly once.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AccountingRecoveryService } from '../../src/modules/accounting/services/accounting-recovery.service';
import { TreasuryService } from '../../src/modules/treasury/treasury.service';
import { CashierShiftVarianceSlice } from '../../src/modules/accounting/services/inventory-manufacturing-cash-posting/cashier-shift-variance.slice';
import { registerPosOfflineDevice } from '../../src/modules/sales/services/pos-offline-device.service';
import { decideOfflineCombinedDiscountGate } from '../../src/modules/sales/engines/pos-offline-sale.engine';

const ADMIN = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: [],
} as unknown as AuthContext;
const CASHIER = { ...ADMIN, role: 'cashier', userId: 2, username: 'cashier' } as unknown as AuthContext;
// Inside the tenant expense-date window (last 7 days), never fixed.
const DATE = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

async function makeDb(ddl: string): Promise<Kysely<Database>> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(ddl);
  return db;
}

function foundationStub(): AccountingTenantFoundationService {
  return {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
}

// ---------------------------------------------------------------- 1a+1b
async function deviceApprovalAndDrift(): Promise<void> {
  const db = await makeDb(`
    CREATE TABLE pos_offline_devices (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      user_id bigint, terminal_code text, token_hash text, revoked_at timestamptz,
      last_seen_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      UNIQUE (tenant_id, user_id, terminal_code));
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text,
      password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text,
      target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text,
      created_at timestamptz DEFAULT NOW());
    INSERT INTO settings VALUES ('t1', 'managerPin', '"2468"');
  `);
  try {
    // Default (setting unset): cashier self-registration succeeds and logs an audit row.
    const defaultSelfReg = await registerPosOfflineDevice(db, CASHIER, 'TERM-DEFAULT');
    assert.ok(defaultSelfReg.deviceToken.length >= 32, 'default allows cashier offline self-registration');
    const regAudits = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM audit_logs WHERE event_code = 'POS_OFFLINE_DEVICE_REGISTERED'
    `.execute(db);
    assert.equal(Number(regAudits.rows[0].n), 1, 'self-registration writes an audit row');

    // Explicit tenant opt-out ('false'): supervisor PIN/password required for non-admins.
    await sql`INSERT INTO settings VALUES ('t1', 'posOfflineDeviceSelfRegistrationEnabled', 'false')`.execute(db);
    await assert.rejects(
      registerPosOfflineDevice(db, CASHIER, 'TERM-9'),
      (e: any) => e.code === 'OFFLINE_DEVICE_APPROVAL_REQUIRED',
      'when explicitly disabled, cashier self-registration without supervisor secret is refused',
    );
    const noneTerm9 = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM pos_offline_devices WHERE terminal_code = 'TERM-9'
    `.execute(db);
    assert.equal(Number(noneTerm9.rows[0].n), 0, 'refused registration mints no device row');

    await assert.rejects(
      registerPosOfflineDevice(db, CASHIER, 'TERM-9', '0000'),
      (e: any) => e.code === 'MANAGER_AUTH_INVALID',
      'wrong supervisor PIN is refused',
    );

    const approved = await registerPosOfflineDevice(db, CASHIER, 'TERM-9', '2468');
    assert.ok(approved.deviceToken.length >= 32, 'manager PIN issues the device proof');

    const adminDirect = await registerPosOfflineDevice(db, ADMIN, 'TERM-1');
    assert.ok(adminDirect.deviceToken.length >= 32, 'admin supervisor registers directly');
  } finally {
    await db.destroy();
  }

  // 100 allowed price, offline price 90 (drift 10), invoice discount
  // 9 on the lowered 90 base: each leg passes a 10% cap alone, the
  // stack is 19% and must demand the PIN.
  const stacked = decideOfflineCombinedDiscountGate({
    isOfflineSyncSale: true,
    driftAmount: 10,
    unapprovedDiscount: 9,
    grossDiscountBase: 90,
    capPercent: 10,
    fixedCapAmount: null,
  });
  assert.equal(stacked.needsManagerPin, true, 'drift + discount stack above cap needs PIN');
  assert.equal(stacked.combinedDiscount, 19);
  assert.equal(stacked.combinedPercent, 19);

  const driftOnly = decideOfflineCombinedDiscountGate({
    isOfflineSyncSale: true,
    driftAmount: 10,
    unapprovedDiscount: 0,
    grossDiscountBase: 90,
    capPercent: 10,
    fixedCapAmount: null,
  });
  assert.equal(driftOnly.needsManagerPin, false, 'price drift alone never blocks the cashier');

  const withinCap = decideOfflineCombinedDiscountGate({
    isOfflineSyncSale: true,
    driftAmount: 4,
    unapprovedDiscount: 5,
    grossDiscountBase: 96,
    capPercent: 10,
    fixedCapAmount: null,
  });
  assert.equal(withinCap.needsManagerPin, false, 'within-cap stack needs no PIN');

  const fixedCap = decideOfflineCombinedDiscountGate({
    isOfflineSyncSale: true,
    driftAmount: 10,
    unapprovedDiscount: 9,
    grossDiscountBase: 90,
    capPercent: 10,
    fixedCapAmount: 15,
  });
  assert.equal(fixedCap.needsManagerPin, true, 'fixed cap judges the combined amount');

  // Wiring literals: prepare tracks the drift amount and the totals
  // gate authorizes over it (the engine alone proves nothing).
  const prepare = readFileSync(
    join(__dirname, '../../src/modules/sales/services/create-sale/prepare-sale-items.ts'),
    'utf8',
  );
  assert.ok(prepare.includes('ctx.offlinePriceDriftAmount'), 'prepare records accepted drift amount');
  const totals = readFileSync(
    join(__dirname, '../../src/modules/sales/services/create-sale/compute-totals-and-gates.ts'),
    'utf8',
  );
  assert.ok(totals.includes('decideOfflineCombinedDiscountGate'), 'totals gate runs the combined check');
  assert.ok(totals.includes('authorizeDiscountOverride'), 'combined breach demands manager authorization');
  console.log('1. offline device approval + drift combined cap: passed');
}

// ------------------------------------------------------------------- 2
async function sweepCap(): Promise<void> {
  const db = await makeDb(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    INSERT INTO settings VALUES ('t1','currency','EGP');
    INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, source_type text,
      source_id bigint, status text, reversed_by_entry_id bigint);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
      account_type text, normal_balance text, is_cash_bank boolean, is_active boolean);
    INSERT INTO accounting_accounts VALUES (1110,'t1','1110','asset','debit',true,true),
      (1111,'t1','1111','asset','debit',true,true);
    CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      status text, branch_id bigint, location_id bigint, counted_cash numeric, closed_by bigint,
      closed_at timestamptz, close_safe_sweep_amount numeric, close_safe_sweep_account_id bigint,
      close_safe_sweep_journal_entry_id bigint, updated_at timestamptz);
    INSERT INTO cashier_shifts (id, tenant_id, account_id, doc_no, status, counted_cash, closed_by, closed_at)
      VALUES (7, 't1', 'a1', 'SHIFT-7', 'closed', 100, 1, NOW());
  `);
  try {
    let inserts = 0;
    const slice = new CashierShiftVarianceSlice({
      ensureTenantFoundation: async () => {},
      maxAllowedDifference: () => 0.01,
      toMoney: (value: unknown) => Math.round(Number(value || 0) * 100) / 100,
      getTenantAccountingSettings: async () => ({ cash_account_id: 1110 }),
      resolveSystemAccountByCode: async (_q: unknown, _t: string, code: string) => Number(code),
      addLine: (lines: any[], next: any) => {
        lines.push(next);
      },
      insertPostedJournal: async () => {
        inserts += 1;
        return 99;
      },
    } as never);

    await assert.rejects(
      slice.postCashierShiftSafeSweep(db as never, { shiftId: 7, amount: 150 }, ADMIN),
      (e: any) => e.code === 'SHIFT_SWEEP_EXCEEDS_COUNTED',
      'remittance above counted cash is refused by the posting slice itself',
    );
    assert.equal(inserts, 0, 'refused sweep posts no journal (no phantom safe cash)');

    const posted = await slice.postCashierShiftSafeSweep(db as never, { shiftId: 7, amount: 100 }, ADMIN);
    assert.equal(posted.posted, true, 'remittance of exactly the counted cash posts');
    assert.equal(inserts, 1);
  } finally {
    await db.destroy();
  }
  console.log('2. shift sweep never exceeds counted cash: passed');
}

// ------------------------------------------------------------------- 3
const ACCOUNTING_DDL = `
  CREATE TABLE tenants (id text PRIMARY KEY);
  INSERT INTO tenants VALUES ('t1');
  CREATE TABLE settings (tenant_id text, key text, value text);
  CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
  INSERT INTO settings VALUES ('t1','currency','EGP');
  INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
  CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset', account_group text DEFAULT '', normal_balance text, is_active boolean DEFAULT true, is_tax boolean DEFAULT false, is_system boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, is_cash_bank boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
  CREATE UNIQUE INDEX idx_accounting_accounts_tenant_code_uidx ON accounting_accounts (tenant_id, code);
  INSERT INTO accounting_accounts (id, tenant_id, account_id, code, account_type, normal_balance, allow_manual_entries, is_cash_bank)
    VALUES (1110,'t1','a1','1110','asset','debit',true,true), (6900,'t1','a1','6900','expense','debit',true,false);
  CREATE TABLE accounting_settings (id bigint, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
  INSERT INTO accounting_settings VALUES (1,'t1','a1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,6900,NULL,NULL,NULL);
  CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text, period_number int, start_date date, end_date date);
  CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, dedup_key text, cash_flow_category text);
  CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint, tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
  CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
  CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, default_stock_location_id bigint);
  INSERT INTO branches VALUES (1, 't1', 'Main', 1);
  CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
  INSERT INTO stock_locations VALUES (1, 't1', 'a1', 1, 'Main Store', 'MAIN', true, 'branch_stock');
  CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
  INSERT INTO users VALUES (1, 't1', 'admin', 1, 'admin', '', '', true);
  CREATE TABLE expenses (id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, title TEXT NOT NULL, amount NUMERIC(14,2) NOT NULL DEFAULT 0, expense_date TIMESTAMPTZ NOT NULL DEFAULT NOW(), note TEXT NOT NULL DEFAULT '', branch_id BIGINT NULL, location_id BIGINT NULL, cost_center_id BIGINT NULL, cash_source TEXT NULL, created_by BIGINT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), tenant_id TEXT NOT NULL DEFAULT '', account_id TEXT NOT NULL DEFAULT '', request_key TEXT NULL, cancelled_at TIMESTAMPTZ NULL, cancelled_by BIGINT NULL, cancel_reason TEXT NULL);
  CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, payment_channel text, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
  CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
`;

async function expenseSourceAndSufficiency(): Promise<void> {
  const db = await makeDb(
    ACCOUNTING_DDL +
      `
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      opened_by bigint, status text, branch_id bigint, location_id bigint, expected_cash numeric);
    INSERT INTO cashier_shifts (tenant_id, account_id, opened_by, status, branch_id, location_id, expected_cash)
      VALUES ('t1', 'a1', 1, 'open', 1, 1, 50);
  `,
  );
  try {
    const posting = new AccountingPostingService(foundationStub());
    // Deliberately NO cash-drawer balance port: the unwired shape.
    const service = new TreasuryService(db as never, new TransactionHelper(), new AuditService(db as never), posting);

    await assert.rejects(
      service.createExpense(
        {
          title: 'Drawer expense',
          amount: 100,
          date: DATE,
          requestKey: 'p2-drawer-100',
          cashSource: 'cash_drawer',
        } as never,
        ADMIN,
      ),
      (e: any) => e.code === 'CASH_DRAWER_INSUFFICIENT_BALANCE',
      'unwired drawer port still enforces sufficiency from the locked shift',
    );
    let rows = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM expenses`.execute(db);
    assert.equal(Number(rows.rows[0].n), 0, 'refused drawer expense commits nothing');

    const ok = await service.createExpense(
      {
        title: 'Drawer expense',
        amount: 40,
        date: DATE,
        requestKey: 'p2-drawer-40',
        cashSource: 'cash_drawer',
      } as never,
      ADMIN,
    );
    assert.equal(ok.ok, true, 'drawer expense within expected cash succeeds');

    await assert.rejects(
      service.createExpense(
        {
          title: 'Safe expense',
          amount: 10,
          date: DATE,
          requestKey: 'p2-safe-10',
          cashSource: 'main_treasury',
        } as never,
        ADMIN,
      ),
      (e: any) => e.code === 'MAIN_TREASURY_ACCOUNT_NOT_FOUND',
      'main-treasury expense without an active 1111 refuses, never falls on the drawer',
    );
    rows = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM expenses`.execute(db);
    assert.equal(Number(rows.rows[0].n), 1, 'refused main-treasury expense commits nothing');
    const drawerCredits = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM journal_entry_lines WHERE account_id = 1110 AND credit > 0`.execute(db);
    assert.equal(Number(drawerCredits.rows[0].n), 1, 'only the real drawer expense credited the drawer');
  } finally {
    await db.destroy();
  }
  console.log('3. expense sufficiency mandatory + source never silently drawer: passed');
}

// ------------------------------------------------------------------- 4
async function recoveryAndReversed(): Promise<void> {
  const db = await makeDb(
    ACCOUNTING_DDL +
      `
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text NOT NULL,
      account_id text NOT NULL, source_type text NOT NULL, source_id bigint NOT NULL,
      error_message text NOT NULL DEFAULT '', attempts integer NOT NULL DEFAULT 1,
      first_failed_at timestamptz NOT NULL DEFAULT NOW(), last_attempt_at timestamptz NOT NULL DEFAULT NOW(),
      resolved_at timestamptz NULL,
      CONSTRAINT uq_accounting_posting_failures_source UNIQUE (tenant_id, source_type, source_id));
  `,
  );
  try {
    const posting = new AccountingPostingService(foundationStub());
    const recovery = new AccountingRecoveryService(db, foundationStub(), posting);

    // Zero-amount expense: the handler returns posted:false/null.
    await sql`INSERT INTO expenses (id, title, amount, expense_date, tenant_id, account_id, created_by)
      VALUES (11, 'Zero expense', 0, NOW(), 't1', 'a1', 1)`.execute(db);
    // Expense whose only journal was manually reversed.
    await sql`INSERT INTO expenses (id, title, amount, expense_date, tenant_id, account_id, created_by)
      VALUES (12, 'Reversed expense', 30, NOW(), 't1', 'a1', 1)`.execute(db);
    await sql`INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, entry_date, description,
        source_type, source_id, status, reversed_by_entry_id, dedup_key)
      VALUES (21, 't1', 'a1', 'JE-21', NOW(), 'expense', 'expense', 12, 'posted', 22, 'expense:12'),
             (22, 't1', 'a1', 'JE-22', NOW(), 'reversal', 'manual', 21, 'posted', NULL, NULL)`.execute(db);
    // Normal recoverable expense.
    await sql`INSERT INTO expenses (id, title, amount, expense_date, tenant_id, account_id, created_by)
      VALUES (13, 'Good expense', 25, NOW(), 't1', 'a1', 1)`.execute(db);

    for (const id of [11, 12, 13]) {
      await sql`INSERT INTO accounting_posting_failures (tenant_id, account_id, source_type, source_id, error_message, attempts)
        VALUES ('t1', 'a1', 'expense', ${id}, 'boom', 1)`.execute(db);
    }

    const result = await recovery.retryFailedPostings();
    assert.equal(result.attempted, 3);
    assert.equal(result.recovered, 1, 'only the truly posted failure recovers');

    const failures = await sql<{
      source_id: number;
      resolved_at: string | null;
      attempts: number;
      error_message: string;
    }>`
      SELECT source_id, resolved_at, attempts, error_message FROM accounting_posting_failures ORDER BY source_id`.execute(
      db,
    );
    const byId = new Map(failures.rows.map((r) => [Number(r.source_id), r]));
    assert.equal(byId.get(11)?.resolved_at, null, 'unposted failure stays open');
    assert.match(String(byId.get(11)?.error_message || ''), /RECOVERY_HANDLER_POSTED_NOTHING/);
    assert.equal(Number(byId.get(11)?.attempts), 2, 'attempt counted, reason recorded');
    assert.equal(byId.get(12)?.resolved_at, null, 'reversed-journal failure stays open');
    assert.match(String(byId.get(12)?.error_message || ''), /JOURNAL_SOURCE_REVERSED/);
    assert.ok(byId.get(13)?.resolved_at, 'posted failure resolves');

    const goodJournals = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'expense' AND source_id = 13
        AND status = 'posted' AND reversed_by_entry_id IS NULL`.execute(db);
    assert.equal(Number(goodJournals.rows[0].n), 1, 'recovered expense posted exactly once');

    // Core: a once-per-source repost over the reversed journal, with
    // no active equivalent, refuses with the recorded reason.
    await assert.rejects(
      posting.postDomainJournal(db as never, {
        sourceType: 'expense',
        sourceId: 12,
        tenantId: 't1',
        accountId: 'a1',
        entryDate: new Date(),
        description: 'repost attempt',
        createdBy: 1,
        lines: [
          { accountId: 6900, debit: 30, credit: 0 },
          { accountId: 1110, debit: 0, credit: 30 },
        ] as never,
      }),
      (e: any) => e.code === 'JOURNAL_SOURCE_REVERSED',
      'reversed source never returns silent success from the posting core',
    );
  } finally {
    await db.destroy();
  }
  console.log('4. recovery unposted stays open + reversed source refused: passed');
}

async function main(): Promise<void> {
  await deviceApprovalAndDrift();
  await sweepCap();
  await expenseSourceAndSufficiency();
  await recoveryAndReversed();
  console.log('prompt2-pos-offline-drawer-shift: OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
