import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000347: owner attribution for idempotency
 * reservations (INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP).
 *
 * The reset-failed endpoint deleted a failed offline operation row
 * — including its stored error — with no record of who reset it,
 * and it was guarded only by @AllowAuthenticated(). The row scope
 * (tenant_id, account_id) does not distinguish cashiers: account_id
 * is the tenant-level account shared by every user in the tenant,
 * so any authenticated user in the tenant could silently wipe any
 * failed operation in the tenant by key.
 *
 * This migration adds the owner column the reset ownership check
 * reads. reserveOperation stamps it from the interceptor's auth
 * context (HTTP path); service-level reservations that carry no
 * user stay NULL. A NULL owner is fail-closed at reset time: only
 * a manager/admin may reset an unattributed row — the row itself
 * survives as evidence until then, and every reset writes a
 * pos_audit_events row in the same transaction as the delete.
 *
 * NULLS: the new column is BIGINT NULL and every existing row
 * holds NULL. No backfill is possible — the row never recorded
 * who reserved it — so legacy rows are unattributed by design
 * and resettable by a manager only (one manager reset unblocks a
 * pre-deploy stuck sale; after that every new row carries an
 * owner). No index: the reset lookup is by idempotency key, and
 * no query filters on this column alone.
 *
 * FAILS LOUDLY ON PURPOSE: up is idempotent (ADD COLUMN IF NOT
 * EXISTS) and down drops the column; there is no data to
 * reconcile, so no pre/post count assertion applies.
 */

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE ${sql.table('operation_executions')} ADD COLUMN IF NOT EXISTS created_by_user_id BIGINT`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE ${sql.table('operation_executions')} DROP COLUMN IF EXISTS created_by_user_id`.execute(db);
}

export const migration = { up, down };
