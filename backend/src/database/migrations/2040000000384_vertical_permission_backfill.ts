import { type Migration, sql } from 'kysely';

/*
 * 0384 — backfill the maritime/contracting vertical permission
 * keys to existing tenant admins of those activities.
 *
 * The six contracting keys and six maritime keys gate every suite
 * screen and endpoint, but they were never in the shared
 * super-admin permission set and provisioning never added them, so
 * a maritime/contracting owner could be locked out of his own
 * suite. Provisioning, activity switch and SaaS-admin plan
 * mutation now grant them (union-only); this migration heals the
 * tenants that already run the vertical.
 *
 * WHAT THIS DOES:
 * - For tenants whose recorded activity_type is 'contracting',
 *   grants the six contracting keys to role admin/super_admin
 *   users of that tenant who lack any of them. Same for
 *   'maritime_freight' with the six maritime keys.
 * - Union-only and idempotent: the merged array is the distinct
 *   union of stored permissions and the vertical keys, so a
 *   re-run changes zero rows and nothing is ever removed.
 * - Cashier/rep roles gain nothing: the admin role is the
 *   boundary, exactly as the deliveryRepsAdmin backfill (0340).
 * - No catch-all swallowing: a bad permissions_json value fails
 *   the migration loudly instead of being skipped.
 * - down() removes the vertical keys from the same population.
 *   Honest limit: that also removes keys a manager assigned by
 *   hand before the backfill — a rollback is a manual operation,
 *   and re-running up re-applies the grant.
 */

const CONTRACTING_KEYS = [
  'contractingProjects',
  'contractingBoq',
  'contractingInvoices',
  'contractingSubcontractors',
  'contractingDailyLogs',
  'contractingChangeOrders',
];

const MARITIME_KEYS = [
  'maritimeJobs',
  'maritimePolicies',
  'maritimeRfqs',
  'maritimeQuotations',
  'maritimeContainers',
  'maritimeInquiries',
];

async function grant(db: any, activityType: string, keys: string[]): Promise<void> {
  const keysJson = JSON.stringify(keys);
  await sql`
    UPDATE users u
    SET permissions_json = (
      SELECT jsonb_agg(DISTINCT value)
      FROM jsonb_array_elements_text(u.permissions_json || ${keysJson}::jsonb) AS value
    )
    FROM tenants t
    WHERE t.id = u.tenant_id
      AND t.activity_type = ${activityType}
      AND u.role IN ('admin', 'super_admin')
      AND NOT (u.permissions_json @> ${keysJson}::jsonb)
  `.execute(db);
}

async function revoke(db: any, activityType: string, keys: string[]): Promise<void> {
  for (const key of keys) {
    await sql`
      UPDATE users u
      SET permissions_json = u.permissions_json - ${key}
      FROM tenants t
      WHERE t.id = u.tenant_id
        AND t.activity_type = ${activityType}
        AND u.role IN ('admin', 'super_admin')
        AND u.permissions_json @> ${JSON.stringify([key])}::jsonb
    `.execute(db);
  }
}

export async function up(db: any): Promise<void> {
  await grant(db, 'contracting', CONTRACTING_KEYS);
  await grant(db, 'maritime_freight', MARITIME_KEYS);
}

export async function down(db: any): Promise<void> {
  await revoke(db, 'contracting', CONTRACTING_KEYS);
  await revoke(db, 'maritime_freight', MARITIME_KEYS);
}

export const migration: Migration = { up, down };
