import { sql, type Kysely } from 'kysely';

/**
 * 0372 — tenant reset delete bypass.
 *
 * INV-TENANT-RESET-DELETE-BYPASS: the history immutability trigger
 * (0371) also honours set_config('app.allow_tenant_reset_delete',
 * 'on', true) — transaction-local only, set inside the wipe
 * transaction at its single choke point. The lock returns the moment
 * the transaction ends; ordinary paths never set it.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION zs_block_history_delete() RETURNS trigger AS $$
    BEGIN
      IF current_setting('app.allow_demo_wipe', true) = 'on'
        OR current_setting('app.allow_tenant_purge', true) = 'on'
        OR current_setting('app.allow_tenant_reset_delete', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'history table % is immutable: DELETE refused (INV-CORE6-HISTORY-DELETE-IMMUTABILITY)', TG_TABLE_NAME
        USING ERRCODE = '23001';
    END;
    $$ LANGUAGE plpgsql
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION zs_block_history_delete() RETURNS trigger AS $$
    BEGIN
      IF current_setting('app.allow_demo_wipe', true) = 'on' OR current_setting('app.allow_tenant_purge', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'history table % is immutable: DELETE refused (INV-CORE6-HISTORY-DELETE-IMMUTABILITY)', TG_TABLE_NAME
        USING ERRCODE = '23001';
    END;
    $$ LANGUAGE plpgsql
  `.execute(db);
}
