import { sql } from '../../database/kysely';
import { DRAWER_LINKED_REFERENCE_TYPES } from './drawer-cash-link.util';

/*
 * Shared SQL fragments of a shift's drawer arithmetic. The live
 * computation (cash-drawer) and the integrity report (accounting)
 * restate the same formula, so both take these two rules from here.
 * Every argument is either a bound value or a column reference
 * (sql`cs.id`), so the fragments work in both query shapes.
 */

export interface LaterShiftExclusion {
  tenantId: unknown;
  openerId: unknown;
  shiftId: unknown;
  /** The row's created_at / branch_id / location_id column references. */
  rowAt: unknown;
  rowBranchId: unknown;
  rowLocationId: unknown;
}

/**
 * INV-SHIFT-WINDOW-LATEST-OPENED: a moment belongs to the LATEST-OPENED
 * shift (highest id) of the same opener whose window covers it. A
 * rejected close review reopens shift S (closed_at = null), and without
 * this rule S would swallow the rows of a later, already closed shift.
 * Asymmetric on purpose: when S closes again over the later window the
 * later shift still owns its rows. Branch/location must match the
 * later shift too, or a row it can never count would be lost to both.
 * Time-window components only; shift-linked rows never use it.
 */
export function notInLaterShiftWindow(p: LaterShiftExclusion) {
  return sql<boolean>`not exists (
    select 1 from cashier_shifts later
    where later.tenant_id = ${p.tenantId} and later.opened_by = ${p.openerId} and later.id > ${p.shiftId}
      and ${p.rowAt} >= later.created_at
      and (later.closed_at is null or ${p.rowAt} <= later.closed_at)
      and (later.branch_id is null or ${p.rowBranchId} is null or later.branch_id = ${p.rowBranchId})
      and (later.location_id is null or ${p.rowLocationId} is null or later.location_id = ${p.rowLocationId})
  )`;
}

/**
 * INV-DRAWER-DOCUMENT-CASH-LINK: the treasury rows (alias `tt`) that
 * moved a shift's drawer — the shift-referenced rows plus the document
 * rows linked by cashier_shift_id. One OR predicate, so a row counts
 * once. to_jsonb keeps minimal schemas without the column working; it
 * cannot use an index, so the scan is bounded by the shift's opening
 * first (a link needs an open shift; the margin covers a transaction
 * that began just before the shift opened).
 */
export function shiftDrawerTreasuryRows(shiftId: unknown) {
  return sql<boolean>`(
    (tt.reference_type = 'cashier_shift' and tt.reference_id = ${shiftId})
    or (
      tt.reference_type in (${sql.join([...DRAWER_LINKED_REFERENCE_TYPES])})
      and tt.created_at >= (
        select linked.created_at - interval '1 hour' from cashier_shifts linked
        where linked.tenant_id = tt.tenant_id and linked.id = ${shiftId}
      )
      and nullif(to_jsonb(tt)->>'cashier_shift_id', '')::bigint = ${shiftId}
    )
  )`;
}
