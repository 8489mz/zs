import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000359: Owner Radar Phase 2 (Cloud SaaS exclusive).
 *
 * owner_alert_settings  -> tenant-wide notification toggles that were missing (invoice edit,
 *                          variance-only shift digest), scheduled reports (daily digest, morning
 *                          brief, weekly pulse) and smart operational alerts (late shift open,
 *                          zero-sale gap). Time-of-day values are tenant-local `HH:MM` strings
 *                          interpreted in the tenant's existing `timezone` setting (no new tz column).
 * owner_alert_recipients -> `notification_prefs` JSONB (per-recipient overrides of the tenant
 *                          defaults) and `is_query_default` (which tenant a multi-tenant Telegram
 *                          chat queries by default; boolean on purpose so no tenant id is ever
 *                          copied between tenants by the transfer engine).
 *
 * Every column is additive with a safe default, so the migration is idempotent and online.
 */

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE owner_alert_settings
      ADD COLUMN IF NOT EXISTS alert_on_sale_edit BOOLEAN NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS shift_digest_variance_only BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS daily_digest_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS daily_digest_time TEXT NOT NULL DEFAULT '23:30',
      ADD COLUMN IF NOT EXISTS morning_brief_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS morning_brief_time TEXT NOT NULL DEFAULT '09:30',
      ADD COLUMN IF NOT EXISTS weekly_pulse_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS weekly_pulse_day SMALLINT NOT NULL DEFAULT 5,
      ADD COLUMN IF NOT EXISTS weekly_pulse_time TEXT NOT NULL DEFAULT '22:00',
      ADD COLUMN IF NOT EXISTS late_shift_open_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS expected_open_time TEXT NOT NULL DEFAULT '09:00',
      ADD COLUMN IF NOT EXISTS late_open_grace_minutes INTEGER NOT NULL DEFAULT 15,
      ADD COLUMN IF NOT EXISTS working_days TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6',
      ADD COLUMN IF NOT EXISTS work_hours_end TEXT NOT NULL DEFAULT '23:59',
      ADD COLUMN IF NOT EXISTS zero_sale_gap_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS zero_sale_gap_minutes INTEGER NOT NULL DEFAULT 150
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_recipients
      ADD COLUMN IF NOT EXISTS notification_prefs JSONB NULL,
      ADD COLUMN IF NOT EXISTS is_query_default BOOLEAN NOT NULL DEFAULT FALSE
  `.execute(db);

  // Telegram webhook resolves a chat across tenants on every button press.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_recipients_chat_active
      ON owner_alert_recipients (telegram_chat_id)
      WHERE status = 'active' AND telegram_chat_id IS NOT NULL
  `.execute(db);

  // Scheduler picks tenants with at least one scheduled feature switched on.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_settings_scheduled
      ON owner_alert_settings (tenant_id)
      WHERE enabled = TRUE AND (
        daily_digest_enabled OR morning_brief_enabled OR weekly_pulse_enabled
        OR late_shift_open_enabled OR zero_sale_gap_enabled
      )
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_owner_alert_settings_scheduled`.execute(db);
  await sql`DROP INDEX IF EXISTS idx_owner_alert_recipients_chat_active`.execute(db);
  await sql`
    ALTER TABLE owner_alert_recipients
      DROP COLUMN IF EXISTS is_query_default,
      DROP COLUMN IF EXISTS notification_prefs
  `.execute(db);
  await sql`
    ALTER TABLE owner_alert_settings
      DROP COLUMN IF EXISTS zero_sale_gap_minutes,
      DROP COLUMN IF EXISTS zero_sale_gap_enabled,
      DROP COLUMN IF EXISTS work_hours_end,
      DROP COLUMN IF EXISTS working_days,
      DROP COLUMN IF EXISTS late_open_grace_minutes,
      DROP COLUMN IF EXISTS expected_open_time,
      DROP COLUMN IF EXISTS late_shift_open_enabled,
      DROP COLUMN IF EXISTS weekly_pulse_time,
      DROP COLUMN IF EXISTS weekly_pulse_day,
      DROP COLUMN IF EXISTS weekly_pulse_enabled,
      DROP COLUMN IF EXISTS morning_brief_time,
      DROP COLUMN IF EXISTS morning_brief_enabled,
      DROP COLUMN IF EXISTS daily_digest_time,
      DROP COLUMN IF EXISTS daily_digest_enabled,
      DROP COLUMN IF EXISTS shift_digest_variance_only,
      DROP COLUMN IF EXISTS alert_on_sale_edit
  `.execute(db);
}

export const migration = { up, down };
