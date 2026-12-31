import { sql, type Kysely } from 'kysely';
import type { Database } from '../database.types';

/**
 * 0400 — Treasury Owner Drawings (3300), Vault Reconciliations, and 1125 Cash/Bank Flag Fix.
 *
 * 1. Creates `treasury_owner_drawings` (idempotent withdrawals & injections on 3300).
 * 2. Creates `treasury_reconciliations` (documented vault & channel counts with GL adjustment).
 * 3. Backfills `is_cash_bank = true` and `account_group = 'cash_bank'` on any existing `1125`
 *    account created lazily without the cash/bank flag, and seeds `1125` for tenants that
 *    already have an initialized chart of accounts (1100/1110).
 *
 * No separate CREATE INDEX statements inside Kysely's transaction (>0373 deploy-safety rule);
 * uniqueness constraints are inline on CREATE TABLE.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS treasury_owner_drawings (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT,
      direction TEXT NOT NULL CHECK (direction IN ('withdrawal', 'injection')),
      amount NUMERIC(14,3) NOT NULL CHECK (amount > 0),
      drawing_date DATE NOT NULL,
      cash_source TEXT NOT NULL CHECK (cash_source IN ('main_treasury', 'bank', 'cash_drawer')),
      source_account_id BIGINT NOT NULL,
      equity_account_id BIGINT NOT NULL,
      cashier_shift_id BIGINT,
      journal_entry_id BIGINT,
      note TEXT,
      request_key TEXT NOT NULL,
      branch_id BIGINT,
      location_id BIGINT,
      created_by BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, request_key)
    )
  `.execute(db);

  await sql`
    CREATE TABLE IF NOT EXISTS treasury_reconciliations (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT,
      chart_account_id BIGINT NOT NULL,
      book_balance NUMERIC(14,3) NOT NULL,
      counted_balance NUMERIC(14,3) NOT NULL,
      variance NUMERIC(14,3) NOT NULL,
      owner_drawing_portion NUMERIC(14,3) NOT NULL DEFAULT 0,
      variance_classification TEXT NOT NULL,
      reason TEXT NOT NULL,
      journal_entry_id BIGINT,
      request_key TEXT NOT NULL,
      created_by BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, request_key)
    )
  `.execute(db);

  // Backfill is_cash_bank=true on any lazily created 1125 account.
  await sql`
    UPDATE accounting_accounts
    SET is_cash_bank = TRUE,
        account_group = 'cash_bank',
        allow_manual_entries = TRUE,
        updated_at = NOW()
    WHERE code = '1125'
      AND account_type = 'asset'
      AND (is_cash_bank IS NOT TRUE OR account_group IS DISTINCT FROM 'cash_bank')
  `.execute(db);

  // Seed 1125 for existing initialized tenants (those that already have 1110) without overwriting custom setups.
  await sql`
    INSERT INTO accounting_accounts (
      tenant_id, account_id, code, name_ar, name_en, account_type, parent_id,
      account_group, normal_balance, is_active, is_system, allow_manual_entries,
      is_control_account, is_cash_bank, is_receivable, is_payable, is_inventory,
      is_tax, description_ar, sort_order
    )
    SELECT
      c.tenant_id,
      c.account_id,
      '1125',
      'محافظ إلكترونية وتحويلات',
      'Electronic Wallets & Transfers',
      'asset',
      (
        SELECT p.id FROM accounting_accounts p
        WHERE p.tenant_id = c.tenant_id AND p.code = '1100'
        LIMIT 1
      ),
      'cash_bank',
      'debit',
      TRUE,
      TRUE,
      TRUE,
      FALSE,
      TRUE,
      FALSE,
      FALSE,
      FALSE,
      FALSE,
      '',
      1125
    FROM accounting_accounts c
    WHERE c.code = '1110'
      AND NOT EXISTS (
        SELECT 1 FROM accounting_accounts e
        WHERE e.tenant_id = c.tenant_id AND e.code = '1125'
      )
    ON CONFLICT (tenant_id, code) DO NOTHING
  `.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`DROP TABLE IF EXISTS treasury_reconciliations`.execute(db);
  await sql`DROP TABLE IF EXISTS treasury_owner_drawings`.execute(db);
}
