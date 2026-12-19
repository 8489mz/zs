import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000367: fiscal-year archive instead of delete
 * (Core Pack 3 Axis 5).
 *
 * DELETE /fiscal-years/:id used to hard-delete the year row (periods
 * cascade away with it). It now archives: status = 'archived', the
 * year and its periods stay for history/audit, list views exclude
 * archived years, and a replacement year may reuse the date range.
 *
 * Schema changes:
 * - status CHECK (open|closed|archived) added NOT VALID, then
 *   VALIDATEd (AGENTS.md §13 deferred-constraint pattern). Any legacy
 *   status outside the set fails validation loudly.
 * - the overlap EXCLUDE constraint (migration 0111) is rebuilt with
 *   WHERE (status <> 'archived') so an archived year no longer blocks
 *   its replacement. Rebuilding an exclusion constraint revalidates
 *   existing non-archived rows; overlaps among them (impossible while
 *   0111 was in force) would fail loudly.
 */

async function tableExists(db: Kysely<unknown>, table: string): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`SELECT to_regclass(${'public.' + table}) IS NOT NULL AS ok`.execute(db);
  return Boolean(result.rows[0]?.ok);
}

export const migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    if (!(await tableExists(db, 'accounting_fiscal_years'))) return;

    await sql`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_accounting_fiscal_years_status') THEN
          ALTER TABLE accounting_fiscal_years
            ADD CONSTRAINT chk_accounting_fiscal_years_status
            CHECK (status IN ('open', 'closed', 'archived')) NOT VALID;
        END IF;
      END $$;
    `.execute(db);
    await sql`ALTER TABLE accounting_fiscal_years VALIDATE CONSTRAINT chk_accounting_fiscal_years_status`.execute(db);

    await sql`CREATE EXTENSION IF NOT EXISTS btree_gist`.execute(db);
    await sql`ALTER TABLE accounting_fiscal_years DROP CONSTRAINT IF EXISTS accounting_fiscal_years_no_overlap`.execute(
      db,
    );
    await sql`
      ALTER TABLE accounting_fiscal_years
        ADD CONSTRAINT accounting_fiscal_years_no_overlap
        EXCLUDE USING gist (
          tenant_id WITH =,
          daterange(start_date, end_date, '[]') WITH &&
        ) WHERE (status <> 'archived')
    `.execute(db);
  },

  async down(db: Kysely<unknown>): Promise<void> {
    if (!(await tableExists(db, 'accounting_fiscal_years'))) return;
    await sql`ALTER TABLE accounting_fiscal_years DROP CONSTRAINT IF EXISTS chk_accounting_fiscal_years_status`.execute(
      db,
    );
    await sql`ALTER TABLE accounting_fiscal_years DROP CONSTRAINT IF EXISTS accounting_fiscal_years_no_overlap`.execute(
      db,
    );
    // Restoring the unconditional exclusion fails loudly if an archived
    // year now overlaps a live one — that data must be resolved first;
    // the failure is deliberate, never swallowed.
    await sql`
      ALTER TABLE accounting_fiscal_years
        ADD CONSTRAINT accounting_fiscal_years_no_overlap
        EXCLUDE USING gist (
          tenant_id WITH =,
          daterange(start_date, end_date, '[]') WITH &&
        )
    `.execute(db);
  },
};
