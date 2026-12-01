import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000350: end-of-shift safe sweep tracking on cashier_shifts
 * (INV-SHIFT-CLOSE-SAFE-SWEEP).
 *
 * Records the optional cash sweep posted from the POS drawer (1110) into the
 * Safe / Main Treasury (1111 or another chosen cash/bank account) when closing
 * or approving a shift close, without altering the shift's expected_cash or
 * variance audit trail. Inter-shift handover checks subtract
 * close_safe_sweep_amount from counted_cash to know the exact retained float
 * left inside the drawer for the next shift.
 */

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE cashier_shifts
      ADD COLUMN IF NOT EXISTS close_safe_sweep_amount NUMERIC(18, 3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS close_safe_sweep_account_id BIGINT NULL,
      ADD COLUMN IF NOT EXISTS close_safe_sweep_journal_entry_id BIGINT NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE cashier_shifts
      DROP COLUMN IF EXISTS close_safe_sweep_journal_entry_id,
      DROP COLUMN IF EXISTS close_safe_sweep_account_id,
      DROP COLUMN IF EXISTS close_safe_sweep_amount
  `.execute(db);
}

export const migration = { up, down };
