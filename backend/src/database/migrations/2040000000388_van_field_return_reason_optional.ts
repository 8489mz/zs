import { sql, type Kysely } from 'kysely';

/**
 * 0388 — field-return reason optional (owner order 2026-12-26).
 *
 * The reversals plan keeps the reason MANDATORY for money reversals
 * (invoice cancel, payment reversal) but OPTIONAL for a field
 * return: the goods physically come back and the supervisor still
 * approves. van_field_returns.return_reason becomes nullable; the
 * value check stays for any reason that IS supplied. Idempotent.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE van_field_returns ALTER COLUMN return_reason DROP NOT NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`UPDATE van_field_returns SET return_reason = 'customer_request' WHERE return_reason IS NULL`.execute(db);
  await sql`ALTER TABLE van_field_returns ALTER COLUMN return_reason SET NOT NULL`.execute(db);
}

export const migration = { up, down };
