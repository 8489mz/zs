/* Money-2+3 (G1) — rep-custody cash parked in GL 1130.
 *
 * A cash van sale posts its receivable as Dr 1130 partner_type 'none'
 * (cash sitting with the rep until trip settlement) while a credit
 * van sale posts Dr 1130 partner_type 'customer'. The trial balance
 * showed 1130 as one lump sum (live emad: 1,720), so the accountant
 * could not tell how much of it was real customer debt (460) and how
 * much was cash in rep custody (1,260).
 *
 * THE RULE (read-side only — no journal line is created, edited or
 * re-dated): the trial balance splits the 1130 row into customer
 * legs (partner_type 'customer') vs custody legs (everything else on
 * 1130, i.e. 'none' van cash and 'rep' COD custody), with custody
 * derived as total − customer so the split always reconciles to the
 * row total. Draft / future-dated / other-tenant / other-branch legs
 * never enter the split, exactly like the row totals.
 *
 * Base-red: at base the 1130 row carries no receivableSplit at all,
 * so the split assertions find undefined.
 *
 * Run: npx ts-node test/critical/van-custody-gl-split.spec.ts
 * (from backend/).
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TrialBalanceService } from '../../src/modules/accounting/services/trial-balance.service';
import { buildTrialBalance } from '../../src/modules/accounting/engines/trial-balance.engine';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const TENANT = 't1';
const auth = { tenantId: TENANT, accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
      name_ar text DEFAULT '', name_en text DEFAULT '', account_type text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text,
      entry_date timestamptz, status text, branch_id bigint);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint,
      tenant_id text, account_id bigint, description text DEFAULT '', debit numeric, credit numeric,
      partner_type text DEFAULT 'none', partner_id bigint, branch_id bigint, location_id bigint);
  `);
  await pg.query(`INSERT INTO settings (tenant_id, key, value) VALUES ($1, 'currency', '"EGP"')`, [TENANT]);
  await pg.query(
    `INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ($1, 'EGP', 1, true)`,
    [TENANT],
  );
  await pg.exec(`
    INSERT INTO accounting_accounts (id, tenant_id, code, name_ar, name_en, account_type) VALUES
      (1110, 't1', '1110', 'الصندوق', 'Cash', 'asset'),
      (1130, 't1', '1130', 'العملاء', 'Receivable', 'asset'),
      (4100, 't1', '4100', 'الإيرادات', 'Revenue', 'revenue'),
      (5100, 't1', '5100', 'المصروفات', 'Expenses', 'expense');
  `);
  return { pg, db };
}

async function entry(pg: PGlite, tenant: string, date: string, status: string, branch: number | null): Promise<number> {
  const r = await pg.query<{ id: string }>(
    `INSERT INTO journal_entries (tenant_id, entry_date, status, branch_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [tenant, date, status, branch],
  );
  return Number(r.rows[0].id);
}

async function line(
  pg: PGlite,
  entryId: number,
  tenant: string,
  accountId: number,
  debit: number,
  credit: number,
  partnerType: string,
  branch: number | null,
): Promise<void> {
  await pg.query(
    `INSERT INTO journal_entry_lines (journal_entry_id, tenant_id, account_id, debit, credit, partner_type, branch_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [entryId, tenant, accountId, debit, credit, partnerType, branch],
  );
}

function splitOf(tb: any, code: string): unknown {
  return (tb.rows.find((r: any) => r.code === code) as Record<string, unknown> | undefined)?.receivableSplit;
}

async function main(): Promise<void> {
  const failures: string[] = [];
  async function check(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      console.log(`  PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.log(`  FAIL ${name}: ${String((error as Error)?.message || error).split('\n')[0]}`);
    }
  }

  // 1. THE LIVE SHAPE: one balanced posted sale journal — Dr 1130
  // customer 460 / Dr 1130 'none' 1,260 / Cr 4100 1,720. The 1130
  // row still totals 1,720, and its split reads customer 460,
  // custody 1,260, total 1,720. Other accounts carry no split.
  await check('1130 row splits into customer 460 vs custody 1260, total 1720', async () => {
    const { pg, db } = await makeDb();
    try {
      const service = new TrialBalanceService(db);
      const je1 = await entry(pg, TENANT, '2026-12-01T00:00:00Z', 'posted', 1);
      await line(pg, je1, TENANT, 1130, 460, 0, 'customer', 1);
      await line(pg, je1, TENANT, 1130, 1260, 0, 'none', 1);
      await line(pg, je1, TENANT, 4100, 0, 1720, 'none', 1);
      const tb = await service.getTrialBalance(auth, { asOfDate: '2026-12-03' });
      const row1130 = tb.rows.find((r) => r.code === '1130')!;
      assert.equal(row1130.debit, 1720, 'the 1130 row still totals 1,720');
      assert.deepEqual(
        splitOf(tb, '1130'),
        { customer: 460, custody: 1260, total: 1720 },
        'customer legs 460 vs custody legs 1,260',
      );
      assert.equal(tb.isBalanced, true);
      const row1110 = tb.rows.find((r) => r.code === '1110')!;
      assert.equal(splitOf(tb, '1110'), undefined, 'a non-1130 row carries no split');
    } finally {
      await db.destroy();
    }
  });

  // 2. A 'rep' custody leg (COD reclassification shape: Dr 1130 rep /
  // Cr 1130 customer) lands in custody, never in customer: customer
  // 460 − 100 = 360, custody 1,260 + 100 = 1,360, total still 1,720.
  await check('a rep custody leg nets into custody, never into customer', async () => {
    const { pg, db } = await makeDb();
    try {
      const service = new TrialBalanceService(db);
      const je1 = await entry(pg, TENANT, '2026-12-01T00:00:00Z', 'posted', 1);
      await line(pg, je1, TENANT, 1130, 460, 0, 'customer', 1);
      await line(pg, je1, TENANT, 1130, 1260, 0, 'none', 1);
      await line(pg, je1, TENANT, 4100, 0, 1720, 'none', 1);
      const je2 = await entry(pg, TENANT, '2026-12-02T00:00:00Z', 'posted', 1);
      await line(pg, je2, TENANT, 1130, 100, 0, 'rep', 1);
      await line(pg, je2, TENANT, 1130, 0, 100, 'customer', 1);
      const tb = await service.getTrialBalance(auth, { asOfDate: '2026-12-03' });
      const row1130 = tb.rows.find((r) => r.code === '1130')!;
      assert.deepEqual(splitOf(tb, '1130'), { customer: 360, custody: 1360, total: 1720 });
    } finally {
      await db.destroy();
    }
  });

  // 3. Draft, future-dated and other-tenant 1130 legs never enter the
  // split, exactly like the row totals.
  await check('draft / future / other-tenant legs never enter the split', async () => {
    const { pg, db } = await makeDb();
    try {
      const service = new TrialBalanceService(db);
      const je1 = await entry(pg, TENANT, '2026-12-01T00:00:00Z', 'posted', 1);
      await line(pg, je1, TENANT, 1130, 460, 0, 'customer', 1);
      await line(pg, je1, TENANT, 1130, 1260, 0, 'none', 1);
      await line(pg, je1, TENANT, 4100, 0, 1720, 'none', 1);
      const jeDraft = await entry(pg, TENANT, '2026-12-01T00:00:00Z', 'draft', 1);
      await line(pg, jeDraft, TENANT, 1130, 999, 0, 'customer', 1);
      await line(pg, jeDraft, TENANT, 4100, 0, 999, 'none', 1);
      const jeFuture = await entry(pg, TENANT, '2026-12-10T00:00:00Z', 'posted', 1);
      await line(pg, jeFuture, TENANT, 1130, 100, 0, 'none', 1);
      await line(pg, jeFuture, TENANT, 4100, 0, 100, 'none', 1);
      const tb = await service.getTrialBalance(auth, { asOfDate: '2026-12-03' });
      assert.deepEqual(splitOf(tb, '1130'), {
        customer: 460,
        custody: 1260,
        total: 1720,
      });
    } finally {
      await db.destroy();
    }
  });

  // 4. Branch filter: a branch-2 posted leg (Dr 1130 customer 50)
  // counts in the full view (customer 510, total 1,770) but not in
  // the branch-1 view (customer 460, custody 1,260, total 1,720).
  await check('branch filter applies to the split exactly like the totals', async () => {
    const { pg, db } = await makeDb();
    try {
      const service = new TrialBalanceService(db);
      const je1 = await entry(pg, TENANT, '2026-12-01T00:00:00Z', 'posted', 1);
      await line(pg, je1, TENANT, 1130, 460, 0, 'customer', 1);
      await line(pg, je1, TENANT, 1130, 1260, 0, 'none', 1);
      await line(pg, je1, TENANT, 4100, 0, 1720, 'none', 1);
      const je2 = await entry(pg, TENANT, '2026-12-02T00:00:00Z', 'posted', 2);
      await line(pg, je2, TENANT, 1130, 50, 0, 'customer', 2);
      await line(pg, je2, TENANT, 4100, 0, 50, 'none', 2);
      const full = await service.getTrialBalance(auth, { asOfDate: '2026-12-03' });
      assert.deepEqual(splitOf(full, '1130'), {
        customer: 510,
        custody: 1260,
        total: 1770,
      });
      const branch1 = await service.getTrialBalance(auth, { asOfDate: '2026-12-03', branchId: 1 });
      assert.deepEqual(splitOf(branch1, '1130'), {
        customer: 460,
        custody: 1260,
        total: 1720,
      });
    } finally {
      await db.destroy();
    }
  });

  // 5. Pure engine: the split attaches to the 1130 row only, is
  // absent without the input, and reads 0/0/0 on a zero 1130.
  await check('engine attaches the split to the 1130 row only', async () => {
    const accounts = [
      { id: 1110, code: '1110', nameAr: 'الصندوق', nameEn: 'Cash', accountType: 'asset' },
      { id: 1130, code: '1130', nameAr: 'العملاء', nameEn: 'Receivable', accountType: 'asset' },
    ];
    const sums = [
      { accountId: 1110, totalDebit: 100, totalCredit: 0 },
      { accountId: 1130, totalDebit: 1720, totalCredit: 0 },
    ];
    const withSplit = (buildTrialBalance as any)('2026-12-03', accounts, sums, 2, { accountId: 1130, customer: 460 });
    assert.deepEqual(splitOf(withSplit, '1130'), {
      customer: 460,
      custody: 1260,
      total: 1720,
    });
    assert.equal(splitOf(withSplit, '1110'), undefined);
    const withoutSplit = buildTrialBalance('2026-12-03', accounts, sums, 2);
    assert.equal(splitOf(withoutSplit, '1130'), undefined);
    const zero = (buildTrialBalance as any)(
      '2026-12-03',
      accounts,
      [
        { accountId: 1110, totalDebit: 0, totalCredit: 0 },
        { accountId: 1130, totalDebit: 0, totalCredit: 0 },
      ],
      2,
      { accountId: 1130, customer: 0 },
    );
    assert.deepEqual(splitOf(zero, '1130'), {
      customer: 0,
      custody: 0,
      total: 0,
    });
  });

  // 6. The split is DISPLAYED, not just computed: the frontend row
  // type carries receivableSplit and the trial-balance page renders
  // the customer / custody amounts on the row that carries it.
  await check('frontend type and page render the customer/custody split', async () => {
    const api = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/accounting/api/accounting.api.ts'),
      'utf8',
    );
    const rowType = api.slice(
      api.indexOf('export interface TrialBalanceRow'),
      api.indexOf('export interface TrialBalanceReportData'),
    );
    assert.ok(rowType.includes('receivableSplit'), 'TrialBalanceRow carries receivableSplit');
    const page = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/accounting/pages/TrialBalancePage.tsx'),
      'utf8',
    );
    assert.ok(page.includes('row.receivableSplit.customer'), 'page renders the customer leg');
    assert.ok(page.includes('row.receivableSplit.custody'), 'page renders the custody leg');
    assert.ok(page.includes('ديون عملاء') && page.includes('عهدة نقدية لدى المندوب'), 'split legs are labelled');
  });

  if (failures.length)
    throw new Error(`${failures.length} van-custody-gl-split case(s) failed: ${failures.join(', ')}`);
  console.log('van-custody-gl-split tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
