import { type Migration, sql } from 'kysely';

/*
 * 0351 — van damaged swaps: supervisor approval before any stock moves
 * (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL).
 *
 * GROUNDING (live wave-C test 2026-12-03, confirmed in code at
 * 31b7926e8): POST trips/:tripId/damaged-swap executed immediately —
 * a rep on an open trip could dispense sound van stock with no
 * invoice, no supervisor approval and no proof of damaged receipt
 * (customerId optional, no saleId/PIN/photo field exists anywhere in
 * the path); the only gate was van-stock availability. The 1-for-1
 * even swap with no customer posted a clean balanced journal, so the
 * books never flagged it. The fix splits the flow like field returns:
 * the driver endpoint now only SUBMITS a pending request (no stock
 * move, no journal, no ledger); a supervisor approves it
 * (deliveryRepsAdmin) and only the approval executes the moves +
 * journal in one transaction. The immediate-execute endpoint is NOT
 * kept alongside — the same URL becomes the submit, so no stale app
 * build can bypass the gate (same removal the returns path did).
 *
 * WHAT THIS DOES:
 * 1. ADD COLUMN status text NOT NULL DEFAULT 'pending_approval'
 *    (fail-closed default: a row inserted without a status is
 *    pending, never silently approved).
 * 2. Backfill existing rows to 'approved' — every row that exists
 *    today already executed (stock moved, journal posted), so
 *    marking them pending would be a lie.
 * 3. ADD COLUMN approved_by_user_id BIGINT (the approving supervisor;
 *    the reject path reuses it for the reviewer, like returns),
 *    approved_at TIMESTAMPTZ, rejected_reason TEXT.
 * Prospective only: no posted journal or historical swap row is
 * rewritten; the backfill only labels already-executed rows.
 */

export async function up(db: any): Promise<void> {
  await sql`ALTER TABLE van_damaged_swaps ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending_approval'`.execute(
    db,
  );
  await sql`UPDATE van_damaged_swaps SET status = 'approved' WHERE status IS NULL OR status = 'pending_approval'`.execute(
    db,
  );
  await sql`ALTER TABLE van_damaged_swaps ADD COLUMN IF NOT EXISTS approved_by_user_id BIGINT`.execute(db);
  await sql`ALTER TABLE van_damaged_swaps ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`.execute(db);
  await sql`ALTER TABLE van_damaged_swaps ADD COLUMN IF NOT EXISTS rejected_reason TEXT`.execute(db);
}

export async function down(db: any): Promise<void> {
  await sql`ALTER TABLE van_damaged_swaps DROP COLUMN IF EXISTS rejected_reason`.execute(db);
  await sql`ALTER TABLE van_damaged_swaps DROP COLUMN IF EXISTS approved_at`.execute(db);
  await sql`ALTER TABLE van_damaged_swaps DROP COLUMN IF EXISTS approved_by_user_id`.execute(db);
  await sql`ALTER TABLE van_damaged_swaps DROP COLUMN IF EXISTS status`.execute(db);
}

export const migration: Migration = { up, down };
