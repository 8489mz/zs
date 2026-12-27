import { sql, type Kysely } from 'kysely';

/**
 * 0392 — INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION.
 *
 * Counter POS overpayment retained on the customer account needs its
 * frozen split on the sale row: the full customer-balance snapshot
 * (jsonb, read verbatim on reprint) plus the three amounts posting /
 * cancellation query directly (account excess, prior-debt applied,
 * store credit granted). sale_payments gains the per-leg excess so
 * amount (retained) = applied_amount (invoice) + account_excess_amount.
 * Additive only; historical rows keep NULL/0 and read as before.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE sales
      ADD COLUMN IF NOT EXISTS customer_balance_snapshot jsonb,
      ADD COLUMN IF NOT EXISTS account_excess_amount numeric(14,3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS prior_balance_applied_amount numeric(14,3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS store_credit_granted_amount numeric(14,3) NOT NULL DEFAULT 0
  `.execute(db);
  await sql`
    ALTER TABLE sale_payments
      ADD COLUMN IF NOT EXISTS account_excess_amount numeric(14,3) NOT NULL DEFAULT 0
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE sale_payments DROP COLUMN IF EXISTS account_excess_amount
  `.execute(db);
  await sql`
    ALTER TABLE sales
      DROP COLUMN IF EXISTS store_credit_granted_amount,
      DROP COLUMN IF EXISTS prior_balance_applied_amount,
      DROP COLUMN IF EXISTS account_excess_amount,
      DROP COLUMN IF EXISTS customer_balance_snapshot
  `.execute(db);
}
