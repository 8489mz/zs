import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000368: Core Pack 4 Axis 2 — treasury subledger
 * identity + overdraft guard settings.
 *
 * - treasury_transactions.chart_account_id: the exact GL cash/bank
 *   account each treasury row mirrors. Backfilled only where the
 *   stored payment_channel determines it (cash -> tenant cash account
 *   / 1110; bank/card/wallet/instapay/bank_transfer -> tenant bank
 *   account / 1120). Legacy rows with a NULL channel stay NULL —
 *   inventing a channel for them would falsify attribution.
 * - NOT VALID checks (enforced on every NEW write, legacy rows are
 *   never rewritten): chart_account_id IS NOT NULL,
 *   payment_channel IS NOT NULL, supplier_payments.amount > 0
 *   (foreign transfers used to store a negative amount; the writer
 *   now stores the positive magnitude).
 * - accounting_settings.enforce_treasury_overdraft_guard: DEFAULT
 *   TRUE for tenants created after this migration; every tenant that
 *   already exists at migration time is set FALSE (warn/log only) so
 *   no live screen closes on day one. Re-running up() never flips a
 *   tenant that later opted in.
 * - accounting_accounts.overdraft_limit: bank facility limit, default
 *   0. Cash/safe accounts ignore it in the journal guard.
 *
 * Idempotent, PGlite-safe: every object is probed before it is added
 * and tables a partial database does not have yet are skipped.
 */

const CHECKS: Array<{ table: string; constraint: string; definition: string }> = [
  {
    table: 'treasury_transactions',
    constraint: 'chk_treasury_transactions_chart_account_present',
    definition: 'CHECK (chart_account_id IS NOT NULL) NOT VALID',
  },
  {
    table: 'treasury_transactions',
    constraint: 'chk_treasury_transactions_payment_channel_present',
    definition: 'CHECK (payment_channel IS NOT NULL) NOT VALID',
  },
  {
    table: 'supplier_payments',
    constraint: 'chk_supplier_payments_amount_positive',
    definition: 'CHECK (amount > 0) NOT VALID',
  },
];

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT (to_regclass(${`public.${table}`}) IS NOT NULL) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

async function columnExists(db: Kysely<any>, table: string, column: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
    ) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

async function constraintExists(db: Kysely<any>, table: string, constraint: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = ${constraint} AND conrelid = to_regclass(${`public.${table}`})
    ) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

export async function up(db: Kysely<any>): Promise<void> {
  if (await tableExists(db, 'treasury_transactions')) {
    await sql`ALTER TABLE treasury_transactions ADD COLUMN IF NOT EXISTS chart_account_id BIGINT`.execute(db);
    await sql`
      CREATE INDEX IF NOT EXISTS idx_treasury_transactions_tenant_chart
      ON treasury_transactions (tenant_id, chart_account_id)
    `.execute(db);
    // Deterministic backfill from the stored channel only.
    if (
      (await tableExists(db, 'accounting_accounts')) &&
      (await columnExists(db, 'treasury_transactions', 'payment_channel'))
    ) {
      const hasSettings = await tableExists(db, 'accounting_settings');
      await sql`
        UPDATE treasury_transactions tt
        SET chart_account_id = resolved.id
        FROM (
          SELECT tt2.id AS txn_id,
                 COALESCE(
                   CASE WHEN tt2.payment_channel = 'cash'
                        THEN ${hasSettings ? sql`(SELECT s.cash_account_id FROM accounting_settings s WHERE s.tenant_id = tt2.tenant_id ORDER BY s.id ASC LIMIT 1)` : sql`NULL::bigint`}
                        ELSE ${hasSettings ? sql`(SELECT s.bank_account_id FROM accounting_settings s WHERE s.tenant_id = tt2.tenant_id ORDER BY s.id ASC LIMIT 1)` : sql`NULL::bigint`}
                   END,
                   (SELECT a.id FROM accounting_accounts a
                    WHERE a.tenant_id = tt2.tenant_id
                      AND a.code = CASE WHEN tt2.payment_channel = 'cash' THEN '1110' ELSE '1120' END
                    ORDER BY a.id ASC LIMIT 1)
                 ) AS id
          FROM treasury_transactions tt2
          WHERE tt2.chart_account_id IS NULL AND tt2.payment_channel IS NOT NULL
        ) resolved
        WHERE tt.id = resolved.txn_id AND resolved.id IS NOT NULL
      `.execute(db);
    }
  }

  if (await tableExists(db, 'accounting_settings')) {
    const guardExisted = await columnExists(db, 'accounting_settings', 'enforce_treasury_overdraft_guard');
    await sql`
      ALTER TABLE accounting_settings
      ADD COLUMN IF NOT EXISTS enforce_treasury_overdraft_guard BOOLEAN NOT NULL DEFAULT TRUE
    `.execute(db);
    if (!guardExisted) {
      // Existing tenants warn/log only; new tenants get the DEFAULT TRUE.
      await sql`UPDATE accounting_settings SET enforce_treasury_overdraft_guard = FALSE`.execute(db);
    }
  }

  if (await tableExists(db, 'accounting_accounts')) {
    await sql`
      ALTER TABLE accounting_accounts
      ADD COLUMN IF NOT EXISTS overdraft_limit NUMERIC(18, 3) NOT NULL DEFAULT 0
    `.execute(db);
    if (!(await constraintExists(db, 'accounting_accounts', 'chk_accounting_accounts_overdraft_limit_nonnegative'))) {
      await sql`
        ALTER TABLE accounting_accounts
        ADD CONSTRAINT chk_accounting_accounts_overdraft_limit_nonnegative CHECK (overdraft_limit >= 0)
      `.execute(db);
    }
  }

  for (const check of CHECKS) {
    if (!(await tableExists(db, check.table))) continue;
    if (check.table === 'treasury_transactions' && check.constraint.includes('chart')) {
      if (!(await columnExists(db, check.table, 'chart_account_id'))) continue;
    }
    if (check.table === 'treasury_transactions' && check.constraint.includes('payment_channel')) {
      if (!(await columnExists(db, check.table, 'payment_channel'))) continue;
    }
    if (check.table === 'supplier_payments' && !(await columnExists(db, check.table, 'amount'))) continue;
    if (await constraintExists(db, check.table, check.constraint)) continue;
    await sql`
      ALTER TABLE ${sql.table(check.table)}
      ADD CONSTRAINT ${sql.ref(check.constraint)} ${sql.raw(check.definition)}
    `.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const check of CHECKS) {
    if (!(await tableExists(db, check.table))) continue;
    await sql`ALTER TABLE ${sql.table(check.table)} DROP CONSTRAINT IF EXISTS ${sql.ref(check.constraint)}`.execute(db);
  }
  if (await tableExists(db, 'accounting_accounts')) {
    await sql`
      ALTER TABLE accounting_accounts
      DROP CONSTRAINT IF EXISTS chk_accounting_accounts_overdraft_limit_nonnegative
    `.execute(db);
    await sql`ALTER TABLE accounting_accounts DROP COLUMN IF EXISTS overdraft_limit`.execute(db);
  }
  if (await tableExists(db, 'accounting_settings')) {
    await sql`ALTER TABLE accounting_settings DROP COLUMN IF EXISTS enforce_treasury_overdraft_guard`.execute(db);
  }
  if (await tableExists(db, 'treasury_transactions')) {
    await sql`DROP INDEX IF EXISTS idx_treasury_transactions_tenant_chart`.execute(db);
    await sql`ALTER TABLE treasury_transactions DROP COLUMN IF EXISTS chart_account_id`.execute(db);
  }
}

export const migration = { up, down };
