import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000358: Owner Digest & Anti-Fraud Alerts via Telegram (Cloud SaaS exclusive).
 *
 * Creates 3 tenant-scoped tables:
 * 1. owner_alert_settings   - per-tenant toggles, soft alert thresholds, shift velocity limits,
 *                             and silent-monitoring preset state/revert snapshot.
 * 2. owner_alert_recipients - linked Telegram owner accounts + short-lived SHA-256 link tokens.
 * 3. owner_alert_outbox     - transactional outbox (fan-out 1 row per active recipient) with
 *                             dedupe_key, retry backoff, and partial index for O(1) polling.
 */

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS owner_alert_settings (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      silent_monitoring_preset_active BOOLEAN NOT NULL DEFAULT FALSE,
      previous_gates_snapshot JSONB NULL,
      alert_on_sale_cancel BOOLEAN NOT NULL DEFAULT TRUE,
      alert_on_return BOOLEAN NOT NULL DEFAULT TRUE,
      return_alert_threshold NUMERIC(14, 3) NOT NULL DEFAULT 200,
      alert_on_manual_discount BOOLEAN NOT NULL DEFAULT TRUE,
      manual_discount_alert_pct NUMERIC(6, 2) NOT NULL DEFAULT 10,
      alert_on_below_cost BOOLEAN NOT NULL DEFAULT TRUE,
      alert_on_negative_stock BOOLEAN NOT NULL DEFAULT TRUE,
      negative_stock_alert_cost NUMERIC(14, 3) NOT NULL DEFAULT 0,
      alert_on_shift_shortage BOOLEAN NOT NULL DEFAULT TRUE,
      shift_shortage_alert_threshold NUMERIC(14, 3) NOT NULL DEFAULT 10,
      alert_on_shift_close_digest BOOLEAN NOT NULL DEFAULT TRUE,
      alert_on_velocity BOOLEAN NOT NULL DEFAULT TRUE,
      velocity_max_cancels_per_shift INTEGER NOT NULL DEFAULT 3,
      velocity_max_returns_per_shift INTEGER NOT NULL DEFAULT 3,
      velocity_max_discounts_per_shift INTEGER NOT NULL DEFAULT 5,
      velocity_max_price_edits_per_shift INTEGER NOT NULL DEFAULT 3,
      updated_by INTEGER NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_owner_alert_settings_tenant UNIQUE (tenant_id)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS owner_alert_recipients (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT 'هاتف المالك',
      status TEXT NOT NULL DEFAULT 'pending_link',
      telegram_chat_id TEXT NULL,
      telegram_username TEXT NULL,
      telegram_first_name TEXT NULL,
      link_token_hash TEXT NULL,
      link_expires_at TIMESTAMPTZ NULL,
      linked_at TIMESTAMPTZ NULL,
      created_by INTEGER NULL,
      revoked_by INTEGER NULL,
      revoked_at TIMESTAMPTZ NULL,
      last_error TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_recipients_tenant_status
      ON owner_alert_recipients (tenant_id, status)
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_alert_recipients_link_token_hash
      ON owner_alert_recipients (link_token_hash)
      WHERE link_token_hash IS NOT NULL
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_alert_recipients_active_chat
      ON owner_alert_recipients (tenant_id, telegram_chat_id)
      WHERE status = 'active' AND telegram_chat_id IS NOT NULL
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS owner_alert_outbox (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      recipient_id INTEGER NULL REFERENCES owner_alert_recipients(id) ON DELETE SET NULL,
      telegram_chat_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warning',
      dedupe_key TEXT NOT NULL,
      message_html TEXT NOT NULL,
      payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT NULL,
      sent_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_owner_alert_outbox_tenant_dedupe UNIQUE (tenant_id, dedupe_key)
    )
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_outbox_pending
      ON owner_alert_outbox (next_attempt_at, id)
      WHERE status = 'pending'
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_outbox_tenant_created
      ON owner_alert_outbox (tenant_id, created_at DESC)
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_outbox_recipient
      ON owner_alert_outbox (recipient_id)
      WHERE recipient_id IS NOT NULL
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_outbox_retention
      ON owner_alert_outbox (created_at)
      WHERE status IN ('sent', 'dead_letter', 'failed_permanent')
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS owner_alert_outbox`.execute(db);
  await sql`DROP TABLE IF EXISTS owner_alert_recipients`.execute(db);
  await sql`DROP TABLE IF EXISTS owner_alert_settings`.execute(db);
}

export const migration = { up, down };
