import { sql, type Kysely } from 'kysely';
import type { Database } from '../database.types';

/**
 * 0399 — INV-VAN-DISCOUNT-APPROVAL-OTP.
 *
 * One-time 6-digit supervisor approval codes (OTP) for exceptional
 * van discounts above the rep's cap or below item cost floor.
 * Stored strictly as a bcrypt hash (never plaintext), short-lived
 * (5–60 min), optionally bound to one rep, and atomically consumed
 * inside the field-sale transaction so a code works for exactly ONE
 * invoice and records the approving supervisor + resulting invoice.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS van_discount_approval_otps (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT,
      scope TEXT NOT NULL DEFAULT 'van_discount',
      code_hash TEXT NOT NULL,
      code_hint TEXT NOT NULL,
      rep_id BIGINT,
      reason TEXT,
      created_by_user_id BIGINT NOT NULL,
      created_by_name TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      consumed_sale_id BIGINT,
      consumed_doc_no TEXT,
      consumed_rep_id BIGINT,
      revoked_at TIMESTAMPTZ,
      revoked_by_user_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_discount_otps_active
      ON van_discount_approval_otps (tenant_id, expires_at DESC)
      WHERE consumed_at IS NULL AND revoked_at IS NULL
  `.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_van_discount_otps_active`.execute(db);
  await sql`DROP TABLE IF EXISTS van_discount_approval_otps`.execute(db);
}
