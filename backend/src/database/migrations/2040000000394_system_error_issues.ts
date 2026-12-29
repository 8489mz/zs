import { sql, type Kysely } from 'kysely';

/**
 * 0394 — Silent System Error Telemetry (Online + Electron Offline).
 *
 * Stores deduplicated system error fingerprints (one row per unique fingerprint,
 * never one row per raw event) so Telegram stays noise-free while keeping a
 * 90-day searchable memory of occurrences, affected tenants/installs, and
 * pending retry state when Telegram is temporarily unreachable.
 *
 * `system_error_receipts` deduplicates Electron offline queue replays by eventId.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS system_error_issues (
      id BIGSERIAL PRIMARY KEY,
      fingerprint VARCHAR(160) NOT NULL UNIQUE,
      source VARCHAR(48) NOT NULL,
      channel_label VARCHAR(120) NOT NULL,
      category VARCHAR(64) NOT NULL,
      severity VARCHAR(24) NOT NULL DEFAULT 'error',
      status VARCHAR(24) NOT NULL DEFAULT 'open',
      title VARCHAR(260) NOT NULL,
      error_code VARCHAR(80),
      sample_message TEXT NOT NULL,
      sample_stack TEXT,
      sample_context_json JSONB,
      route VARCHAR(240),
      first_build_id VARCHAR(100),
      last_build_id VARCHAR(100),
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      affected_tenants_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      affected_tenants_count INTEGER NOT NULL DEFAULT 0,
      last_tenant_id VARCHAR(120),
      last_tenant_name VARCHAR(200),
      last_activity_type VARCHAR(80),
      last_user_summary VARCHAR(200),
      last_request_id VARCHAR(120),
      last_notified_at TIMESTAMPTZ,
      last_escalated_at TIMESTAMPTZ,
      suppressed_since_notify INTEGER NOT NULL DEFAULT 0,
      pending_notify BOOLEAN NOT NULL DEFAULT FALSE,
      notify_attempts INTEGER NOT NULL DEFAULT 0,
      last_notify_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_system_error_issues_status_last_seen
      ON system_error_issues (status, last_seen_at DESC)
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_system_error_issues_pending_notify
      ON system_error_issues (last_seen_at ASC)
      WHERE pending_notify = TRUE
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_system_error_issues_suppressed
      ON system_error_issues (last_seen_at DESC)
      WHERE suppressed_since_notify > 0
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_system_error_issues_last_seen
      ON system_error_issues (last_seen_at)
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS system_error_receipts (
      event_id VARCHAR(80) PRIMARY KEY,
      machine_id VARCHAR(80) NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `.execute(db);

  await sql`
    CREATE INDEX IF NOT EXISTS idx_system_error_receipts_received_at
      ON system_error_receipts (received_at)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS system_error_receipts`.execute(db);
  await sql`DROP TABLE IF EXISTS system_error_issues`.execute(db);
}
