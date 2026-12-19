import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000365: biometric ADMS full lock (Core Pack 3 Axis 5).
 *
 * - hr_biometric_devices.device_push_secret: per-device pairing secret.
 *   Push endpoints are tenant-paired (/iclock/:tenantId/cdata) and
 *   require this secret (timingSafeEqual). Existing rows get NULL here;
 *   the service mints a secret when an admin re-saves the device, and
 *   rejects pushes for secret-less devices until then (owner approved
 *   the full lock; no live device client).
 * - Serial uniqueness becomes per-tenant: UNIQUE(tenant_id,
 *   UPPER(serial_number)) replaces the global UNIQUE(serial_number).
 *   Two tenants may now register the same serial; the tenant-paired
 *   path + secret decide ownership.
 *
 * Legacy-dupe risk: the old global index was case-sensitive on the raw
 * serial, so one tenant could hold 'abc' and 'ABC' as separate rows.
 * Those collide under UPPER(). The pre-check FAILS LOUDLY naming the
 * count instead of letting index creation abort with a bare error —
 * an operator must merge/delete the duplicate device rows first.
 * No error is swallowed (AGENTS.md §13).
 */

async function tableExists(db: Kysely<unknown>, table: string): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`SELECT to_regclass(${'public.' + table}) IS NOT NULL AS ok`.execute(db);
  return Boolean(result.rows[0]?.ok);
}

export const migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    if (!(await tableExists(db, 'hr_biometric_devices'))) return;

    await sql`ALTER TABLE hr_biometric_devices ADD COLUMN IF NOT EXISTS device_push_secret TEXT`.execute(db);

    const dupes = await sql<{ cnt: string }>`
      SELECT COUNT(*)::text AS cnt FROM (
        SELECT tenant_id, UPPER(serial_number) AS sn
        FROM hr_biometric_devices
        GROUP BY tenant_id, UPPER(serial_number)
        HAVING COUNT(*) > 1
      ) d
    `.execute(db);
    const dupeCount = Number(dupes.rows[0]?.cnt || 0);
    if (dupeCount > 0) {
      throw new Error(
        `Cannot add per-tenant biometric serial uniqueness: ${dupeCount} (tenant_id, UPPER(serial_number)) ` +
          'duplicate group(s) already exist (case-variant serials for one tenant). ' +
          'Merge or delete the duplicate hr_biometric_devices rows first, then re-run migrations.',
      );
    }

    await sql`DROP INDEX IF EXISTS idx_hr_biometric_devices_serial_unique`.execute(db);
    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_biometric_devices_tenant_serial_unique
      ON hr_biometric_devices (tenant_id, UPPER(serial_number))
    `.execute(db);
  },

  async down(db: Kysely<unknown>): Promise<void> {
    if (!(await tableExists(db, 'hr_biometric_devices'))) return;
    await sql`DROP INDEX IF EXISTS idx_hr_biometric_devices_tenant_serial_unique`.execute(db);
    await sql`ALTER TABLE hr_biometric_devices DROP COLUMN IF EXISTS device_push_secret`.execute(db);
    // The old global UNIQUE(serial_number) is deliberately NOT restored:
    // after this migration, two tenants may legitimately hold the same
    // serial, and recreating the global index would fail on that data.
  },
};
