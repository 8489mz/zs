import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000349: explicit cash source separation for cash payouts
 * (INV-DRAWER-NO-NEGATIVE-OUTFLOW).
 *
 * Adds nullable `cash_source` ('cash_drawer' | 'main_treasury' | NULL) to
 * `supplier_payments`, `supplier_payment_schedule_logs`, and `expenses`.
 *
 * - NULL (legacy rows) and 'cash_drawer' continue attributing cash payouts
 *   to the opener's active cashier shift drawer so historical shift
 *   reconciliations remain byte-identical.
 * - 'main_treasury' records that cash left the main treasury / safe (1111)
 *   rather than the active POS cashier drawer, keeping the shift drawer
 *   balance accurate and strictly preventing negative drawer balances.
 */

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE ${sql.table('supplier_payments')} ADD COLUMN IF NOT EXISTS cash_source VARCHAR(32)`.execute(db);
  await sql`ALTER TABLE ${sql.table('supplier_payment_schedule_logs')} ADD COLUMN IF NOT EXISTS cash_source VARCHAR(32)`.execute(
    db,
  );
  await sql`ALTER TABLE ${sql.table('expenses')} ADD COLUMN IF NOT EXISTS cash_source VARCHAR(32)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE ${sql.table('expenses')} DROP COLUMN IF EXISTS cash_source`.execute(db);
  await sql`ALTER TABLE ${sql.table('supplier_payment_schedule_logs')} DROP COLUMN IF EXISTS cash_source`.execute(db);
  await sql`ALTER TABLE ${sql.table('supplier_payments')} DROP COLUMN IF EXISTS cash_source`.execute(db);
}

export const migration = { up, down };
