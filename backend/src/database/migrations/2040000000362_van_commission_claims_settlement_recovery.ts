import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000362: van commission claims, payroll van-shortage
 * recovery bucket, and the damaged-swap sale link (Package 2, slice C:
 * P0-18, P1-33..35, plus the swap sale_id another slice references).
 *
 * 1. van_rep_commission_claims — the DB-stable claim row behind rep
 *    commission payouts. Before this migration a payout existed only
 *    as an expenses row tagged [REP_COMM:{rep}:{month}] in free text,
 *    and settleRepCommission resolved the month from the wrong field,
 *    so a requested old month stayed payable forever and nothing in
 *    the database serialised two concurrent payouts of the same
 *    month. One row per (tenant_id, rep_id, commission_month) with a
 *    UNIQUE index is the serialisation point: the settle transaction
 *    locks the claim row and conditionally increments paid_amount
 *    only while paid + amount <= earned, so paying the same month
 *    beyond what was earned is impossible even concurrently. Partial
 *    payouts stay legal (paid_amount accumulates up to earned).
 *    History is backfilled from the legacy expense tags (cancelled
 *    expenses excluded, matching the paid-map reader), aggregated per
 *    (tenant, rep, month); earned_amount is floored at the backfilled
 *    paid total because historical earned is not recorded anywhere —
 *    the next settle overwrites it with the freshly computed earned
 *    for the requested month.
 *
 *    FAILS LOUDLY ON PURPOSE (0361 pattern): on a fresh table the
 *    backfilled paid total must equal the tagged-expenses total per
 *    tenant exactly; on a re-run (table already present, claims may
 *    legitimately exceed the tags after a later expense cancellation)
 *    every tagged group must still be covered by a claim whose
 *    paid_amount is at least the tagged aggregate. Either mismatch
 *    raises with the counts instead of silently losing paid history.
 *    up() is idempotent (IF NOT EXISTS throughout, backfill inserts
 *    only missing claims via ON CONFLICT DO NOTHING, so a re-run
 *    never double-counts).
 *
 * 2. hr_payroll_run_items.van_shortage_deduction_amount — the payroll
 *    bucket for a van shortage pushed to payroll. It must NOT ride
 *    loan_deduction_amount: settlePayrollLoanDeductions applies that
 *    column against real employee loan installments, so a van
 *    shortage stored there would pay down the rep's loans. Its own
 *    column lets the accrual credit rep custody 1160 (closing the
 *    Dr 1160 booked at trip settlement) without reducing salary
 *    expense 6200 and without touching loan balances.
 *
 * 3. van_damaged_swaps.sale_id + (tenant_id, sale_id) index — links a
 *    damaged swap to the invoice it replaces goods from. Plain
 *    nullable column + index, deliberately NO foreign key: legacy
 *    swap rows predate the link and a validated FK would crash the
 *    migration on any historical orphan; the writer validates the
 *    sale against the tenant in code. NULL for every existing row.
 *
 * down() drops only what this migration added.
 */

const CLAIMS_TABLE = 'van_rep_commission_claims';
const CLAIMS_UNIQUE_INDEX = 'uq_van_rep_commission_claims_tenant_rep_month';
const SWAP_SALE_INDEX = 'idx_van_damaged_swaps_tenant_sale';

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
      WHERE table_name = ${table} AND column_name = ${column}
    ) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

export async function up(db: Kysely<any>): Promise<void> {
  const claimsExisted = await tableExists(db, CLAIMS_TABLE);

  await sql`
    CREATE TABLE IF NOT EXISTS van_rep_commission_claims (
      id BIGSERIAL PRIMARY KEY,
      tenant_id VARCHAR(64) NOT NULL,
      account_id VARCHAR(64),
      rep_id BIGINT NOT NULL,
      commission_month TEXT NOT NULL
        CHECK (commission_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      earned_amount NUMERIC(14, 3) NOT NULL DEFAULT 0,
      paid_amount NUMERIC(14, 3) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref(CLAIMS_UNIQUE_INDEX)}
    ON van_rep_commission_claims (tenant_id, rep_id, commission_month)
  `.execute(db);

  // Backfill paid history from the legacy [REP_COMM:rep:month]
  // expense tags. Cancelled expenses are excluded exactly like the
  // paid-map reader excludes them; the cancelled_at column itself is
  // probed so a database that predates migration 0322 still migrates.
  if (await tableExists(db, 'expenses')) {
    const hasCancelledAt = await columnExists(db, 'expenses', 'cancelled_at');
    const cancelledPredicate = hasCancelledAt ? sql`AND cancelled_at IS NULL` : sql``;
    const taggedCte = sql`
      WITH tagged AS (
        SELECT
          tenant_id,
          (substring(note FROM '\\[REP_COMM:([0-9]+):[0-9]{4}-[0-9]{2}\\]'))::bigint AS rep_id,
          substring(note FROM '\\[REP_COMM:[0-9]+:([0-9]{4}-[0-9]{2})\\]') AS commission_month,
          amount,
          account_id
        FROM expenses
        WHERE note LIKE '%[REP_COMM:%'
          AND amount > 0
          ${cancelledPredicate}
      ),
      grouped AS (
        SELECT tenant_id, rep_id, commission_month,
               SUM(amount) AS paid_total, MIN(account_id) AS account_id
        FROM tagged
        WHERE rep_id IS NOT NULL AND commission_month IS NOT NULL
        GROUP BY tenant_id, rep_id, commission_month
      )
    `;

    // Snapshot the tagged totals per tenant BEFORE inserting, so the
    // reconciliation below compares the backfill against the source
    // it came from, never against itself.
    const taggedTotals = await sql<{ tenant_id: string; total: string }>`
      ${taggedCte}
      SELECT tenant_id, SUM(paid_total)::text AS total FROM grouped GROUP BY tenant_id
    `.execute(db);

    await sql`
      ${taggedCte}
      INSERT INTO van_rep_commission_claims
        (tenant_id, account_id, rep_id, commission_month, earned_amount, paid_amount)
      SELECT tenant_id, account_id, rep_id, commission_month, paid_total, paid_total
      FROM grouped
      ON CONFLICT (tenant_id, rep_id, commission_month) DO NOTHING
    `.execute(db);

    if (!claimsExisted) {
      // Fresh table: the backfill must reproduce the tagged paid
      // history to the fils, per tenant.
      for (const row of taggedTotals.rows) {
        const claimTotal = await sql<{ total: string }>`
          SELECT COALESCE(SUM(paid_amount), 0)::text AS total
          FROM van_rep_commission_claims
          WHERE tenant_id = ${row.tenant_id}
        `.execute(db);
        if (Number(claimTotal.rows[0]?.total ?? 0) !== Number(row.total)) {
          throw new Error(
            `van commission claims backfill refused: tenant ${row.tenant_id} tagged commission expenses total ${row.total} but backfilled claims total ${claimTotal.rows[0]?.total ?? '0'}; resolve the mismatch first, never silently drop paid commission history`,
          );
        }
      }
    } else {
      // Re-run: claims may exceed the tags (a payout expense
      // cancelled after the claim was written), but no tagged group
      // may be missing or under-covered.
      const uncovered = await sql<{ n: string }>`
        ${taggedCte}
        SELECT COUNT(*)::text AS n
        FROM grouped g
        LEFT JOIN van_rep_commission_claims c
          ON c.tenant_id = g.tenant_id
         AND c.rep_id = g.rep_id
         AND c.commission_month = g.commission_month
        WHERE c.id IS NULL OR c.paid_amount < g.paid_total - 0.001
      `.execute(db);
      const count = Number(uncovered.rows[0]?.n ?? 0);
      if (count > 0) {
        throw new Error(
          `van commission claims backfill refused: ${count} tagged commission group(s) have no covering claim row; resolve duplicates first, never silently drop paid commission history`,
        );
      }
    }
  }

  // Payroll van-shortage recovery bucket (see header). Guarded on
  // the table existing so a partial database still migrates; the HR
  // foundation migration predates this one in the real chain.
  if (await tableExists(db, 'hr_payroll_run_items')) {
    await sql`
      ALTER TABLE hr_payroll_run_items
      ADD COLUMN IF NOT EXISTS van_shortage_deduction_amount NUMERIC(14, 3) NOT NULL DEFAULT 0
    `.execute(db);
  }

  // Damaged-swap invoice link: plain column + index, no FK (see
  // header — legacy orphans must not crash the migration).
  if (await tableExists(db, 'van_damaged_swaps')) {
    await sql`ALTER TABLE van_damaged_swaps ADD COLUMN IF NOT EXISTS sale_id BIGINT`.execute(db);
    await sql`
      CREATE INDEX IF NOT EXISTS ${sql.ref(SWAP_SALE_INDEX)}
      ON van_damaged_swaps (tenant_id, sale_id)
    `.execute(db);
  }

  // Post-check: the claim serialisation index must exist.
  const indexFound = await sql<{ n: string }>`
    SELECT COUNT(*)::text AS n FROM pg_indexes WHERE indexname = ${CLAIMS_UNIQUE_INDEX}
  `.execute(db);
  if (Number(indexFound.rows[0]?.n ?? 0) !== 1) {
    throw new Error(
      `van commission claims migration incomplete: the unique index ${CLAIMS_UNIQUE_INDEX} does not exist after creation`,
    );
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS ${sql.ref(SWAP_SALE_INDEX)}`.execute(db);
  if (await tableExists(db, 'van_damaged_swaps')) {
    await sql`ALTER TABLE van_damaged_swaps DROP COLUMN IF EXISTS sale_id`.execute(db);
  }
  if (await tableExists(db, 'hr_payroll_run_items')) {
    await sql`ALTER TABLE hr_payroll_run_items DROP COLUMN IF EXISTS van_shortage_deduction_amount`.execute(db);
  }
  await sql`DROP TABLE IF EXISTS van_rep_commission_claims`.execute(db);
}

export const migration = { up, down };
