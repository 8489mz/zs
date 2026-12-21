import { sql, type Kysely } from 'kysely';

/**
 * 0373 — tenant archive retention.
 *
 * INV-SAAS-TENANT-ACTION-SAFETY: deleting a tenant from the UI is an
 * archive, not an immediate purge. The tenant is suspended, a .zsbak
 * snapshot is stored, and purge is refused until archive_purge_after.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE tenants
      ADD COLUMN IF NOT EXISTS archived_at timestamptz,
      ADD COLUMN IF NOT EXISTS archive_purge_after timestamptz,
      ADD COLUMN IF NOT EXISTS archive_backup_file text
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS tenants_archive_purge_after_idx
      ON tenants (archive_purge_after)
      WHERE archived_at IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS tenants_archive_purge_after_idx`.execute(db);
  await sql`
    ALTER TABLE tenants
      DROP COLUMN IF EXISTS archive_backup_file,
      DROP COLUMN IF EXISTS archive_purge_after,
      DROP COLUMN IF EXISTS archived_at
  `.execute(db);
}
