import { sql, type Kysely } from 'kysely';

/**
 * 0393 — INV-EMPLOYEE-PIN-SESSION-INVALIDATION.
 *
 * Employee portal / mobile-punch tokens are stateless (30 days).
 * setEmployeePin changed the PIN but every token issued under the
 * old PIN stayed valid until expiry, and the change wrote no audit
 * row. hr_employees gains pin_version: every PIN write bumps it,
 * tokens carry the version they were issued under (pinVer claim,
 * the driver-portal M14 pattern), and verification refuses a token
 * whose version is older than the stored one. Existing rows start
 * at 0, matching pre-fix tokens with no claim, so nobody is logged
 * out by the migration itself — the first PIN change after it
 * invalidates old sessions.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE hr_employees
      ADD COLUMN IF NOT EXISTS pin_version integer NOT NULL DEFAULT 0
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE hr_employees DROP COLUMN IF EXISTS pin_version
  `.execute(db);
}
