import { sql, type Kysely } from 'kysely';

/**
 * 0380 — final closure batch 1/2 schema.
 *
 * S3: pos_offline_devices registers a POS terminal to one tenant+user
 * with a server-issued token stored only as a SHA-256 hash; revoked_at
 * kills the proof without deleting the audit row.
 * S2: price_lists.created_by/updated_by stamp who authored a list so
 * the POS floor can refuse to let a seller lower their own floor.
 * I1: stock_movements.approved_by persists the manager approval that
 * settles cumulative bin-audit variance.
 * All columns nullable: legacy rows keep working (a null price-list
 * creator is "not own"; a null movement approver is unapproved).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS pos_offline_devices (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      user_id BIGINT NOT NULL,
      terminal_code TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      revoked_at TIMESTAMPTZ NULL,
      last_seen_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT pos_offline_devices_tenant_user_terminal_uq
        UNIQUE (tenant_id, user_id, terminal_code)
    )
  `.execute(db);
  // The unique constraint above also serves tenant lookups (tenant_id
  // leads it), so no separate index build is needed on the new table.
  // If the table pre-exists without the constraint (partial local
  // run), add it idempotently instead of building an index.
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'pos_offline_devices_tenant_user_terminal_uq'
      ) THEN
        ALTER TABLE pos_offline_devices
          ADD CONSTRAINT pos_offline_devices_tenant_user_terminal_uq
          UNIQUE (tenant_id, user_id, terminal_code);
      END IF;
    END $$
  `.execute(db);
  await sql`ALTER TABLE price_lists ADD COLUMN IF NOT EXISTS created_by BIGINT NULL`.execute(db);
  await sql`ALTER TABLE price_lists ADD COLUMN IF NOT EXISTS updated_by BIGINT NULL`.execute(db);
  await sql`ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS approved_by BIGINT NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE stock_movements DROP COLUMN IF EXISTS approved_by`.execute(db);
  await sql`ALTER TABLE price_lists DROP COLUMN IF EXISTS updated_by`.execute(db);
  await sql`ALTER TABLE price_lists DROP COLUMN IF EXISTS created_by`.execute(db);
  await sql`DROP TABLE IF EXISTS pos_offline_devices`.execute(db);
}
