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
  // No separate secondary index here: deploy-safety forbids non-concurrent
  // index builds (>0373) inside Kysely's transaction (0386/0398 precedent).
  // The table is bounded to active short-lived OTPs.
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`DROP TABLE IF EXISTS van_discount_approval_otps`.execute(db);
}
