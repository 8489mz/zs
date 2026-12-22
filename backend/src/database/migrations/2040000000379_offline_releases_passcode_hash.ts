import { sql, type Kysely } from 'kysely';

/**
 * 0379 — Offline releases salted scrypt passcode verification columns.
 *
 * Enables online OTA updates to verify customer-entered activation passcodes
 * against a public-safe scrypt-v1 hash + random salt published in
 * manifest-latest.json, without ever publishing plaintext passcodes on GitHub
 * and without blocking customers when offline_releases.passcode is NULL locally.
 * Legacy rows keep verifying against stored plaintext passcodes seamlessly.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE offline_releases ADD COLUMN IF NOT EXISTS passcode_hash TEXT`.execute(db);
  await sql`ALTER TABLE offline_releases ADD COLUMN IF NOT EXISTS passcode_salt TEXT`.execute(db);
  await sql`ALTER TABLE offline_releases ADD COLUMN IF NOT EXISTS passcode_algo TEXT`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE offline_releases DROP COLUMN IF EXISTS passcode_algo`.execute(db);
  await sql`ALTER TABLE offline_releases DROP COLUMN IF EXISTS passcode_salt`.execute(db);
  await sql`ALTER TABLE offline_releases DROP COLUMN IF EXISTS passcode_hash`.execute(db);
}
