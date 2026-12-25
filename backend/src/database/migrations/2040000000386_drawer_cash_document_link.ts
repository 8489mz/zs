import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000386: explicit drawer link for document cash
 * (INV-DRAWER-DOCUMENT-CASH-LINK).
 *
 * Cash purchases, maintenance receipts/refunds, pharmacy receipts and
 * used-device payouts moved GL cash 1110 without any link to a cashier
 * shift, so expected_cash never saw them and the close posted a false
 * variance on top of the document's own journal.
 *
 * - treasury_transactions.cashier_shift_id: the shift whose drawer the
 *   cash physically entered or left. The row keeps its own document
 *   reference (reference_type / reference_id), so document lookups
 *   (cancel, refund, reconciliation) are unchanged.
 * - purchases.cash_source / trade_in_transactions.cash_source:
 *   'cash_drawer' (1110, linked) | 'main_treasury' (1111, never linked)
 *   | NULL (legacy or no open shift: 1110, unlinked — as before).
 *
 * Additive and idempotent. Legacy rows stay NULL: inventing a shift for
 * them would restate closed shifts. Forward history is never rewritten.
 */

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT (to_regclass(${`public.${table}`}) IS NOT NULL) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

const SOURCE_TABLES = ['purchases', 'trade_in_transactions'] as const;

export async function up(db: Kysely<any>): Promise<void> {
  if (await tableExists(db, 'treasury_transactions')) {
    await sql`ALTER TABLE treasury_transactions ADD COLUMN IF NOT EXISTS cashier_shift_id BIGINT`.execute(db);
    // No index here: the deploy-safety gate forbids non-concurrent index
    // builds on live tables, and CREATE INDEX CONCURRENTLY cannot run
    // inside the migrator's transaction (0136/0356 precedent). The column
    // starts all-NULL and shift reads use the to_jsonb predicate
    // (shift-drawer-sql.util), which a plain column index would not serve
    // anyway; a future index needs a non-transactional path.
  }
  for (const table of SOURCE_TABLES) {
    if (!(await tableExists(db, table))) continue;
    await sql`ALTER TABLE ${sql.table(table)} ADD COLUMN IF NOT EXISTS cash_source VARCHAR(32)`.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const table of SOURCE_TABLES) {
    if (!(await tableExists(db, table))) continue;
    await sql`ALTER TABLE ${sql.table(table)} DROP COLUMN IF EXISTS cash_source`.execute(db);
  }
  if (await tableExists(db, 'treasury_transactions')) {
    await sql`DROP INDEX IF EXISTS idx_treasury_transactions_tenant_cashier_shift`.execute(db);
    await sql`ALTER TABLE treasury_transactions DROP COLUMN IF EXISTS cashier_shift_id`.execute(db);
  }
}

export const migration = { up, down };
