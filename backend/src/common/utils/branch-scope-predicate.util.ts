import { sql } from '../../database/kysely';
import type { RawBuilder } from 'kysely';

/**
 * Van Package 4 slice B (P1-43..45): branch NULL is an explicit
 * CENTRAL scope, not "visible to everyone".
 *
 * The old predicates treated a NULL branch_id as public: any
 * branch-restricted user who held at least one branch also saw every
 * central (branch-less) location, stock row, count session, transfer
 * and bin — and a restricted user with NO branches fell through
 * several lists as "unrestricted" and saw everything.
 *
 * The shared rule, applied by inventory-scope and every list that
 * filters by branch (count, transfer, bins, locations, stocks,
 * overview, reordering):
 * - Unrestricted roles (owner/admin/super_admin) see everything.
 * - A restricted user with no branches sees NOTHING (no branches =
 *   no data, never all data).
 * - A restricted user sees his own branches; central (NULL) rows
 *   only when he holds the existing central-stock permission
 *   'canManageBranchStock' (or '*'). That key is already the
 *   branch-stock write gate and is in the cashier default, so daily
 *   cashier work on the central warehouse keeps working while a
 *   branch-only user without it stops leaking central stock.
 *
 * Shift/money NULL semantics are deliberately NOT bundled here.
 */

export interface BranchScopeActor {
  role?: string | null;
  permissions?: string[] | null;
}

export function isUnrestrictedBranchActor(actor: BranchScopeActor | null | undefined): boolean {
  return ['owner', 'admin', 'super_admin'].includes(String(actor?.role || ''));
}

export function canAccessCentralBranchScope(actor: BranchScopeActor | null | undefined): boolean {
  if (!actor) return false;
  if (isUnrestrictedBranchActor(actor)) return true;
  const perms = Array.isArray(actor.permissions) ? actor.permissions : [];
  return perms.includes('*') || perms.includes('canManageBranchStock');
}

/**
 * Pure row predicate: may this actor, holding `scopeIds` branches,
 * see a row whose branch is `branchId` (null = central)?
 */
export function branchRowVisible(
  actor: BranchScopeActor | null | undefined,
  scopeIds: number[],
  branchId: number | string | null | undefined,
): boolean {
  if (isUnrestrictedBranchActor(actor)) return true;
  if (!scopeIds.length) return false;
  if (branchId === null || branchId === undefined || branchId === '') {
    return canAccessCentralBranchScope(actor);
  }
  return scopeIds.includes(Number(branchId));
}

/**
 * SQL form of branchRowVisible for one branch column expression
 * (e.g. 'l.branch_id'). Returns a predicate that is `false` for a
 * zero-branch restricted user, so callers can always AND it in.
 */
export function branchScopeSqlPredicate(
  actor: BranchScopeActor | null | undefined,
  scopeIds: number[],
  columnExpr: string,
): RawBuilder<boolean> {
  if (isUnrestrictedBranchActor(actor)) return sql<boolean>`true`;
  if (!scopeIds.length) return sql<boolean>`false`;
  const column = sql.raw(columnExpr);
  if (canAccessCentralBranchScope(actor)) {
    return sql<boolean>`(${column} IS NULL OR ${column} = ANY(${scopeIds}))`;
  }
  return sql<boolean>`(${column} = ANY(${scopeIds}))`;
}
