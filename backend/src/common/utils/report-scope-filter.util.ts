import { sql } from '../../database/kysely';
import { isBranchRestricted, reportBranchPredicate, type ReportBranchScope } from './report-branch-scope.util';

export type ReportScopeFilterQuery = ReportBranchScope & {
  branchId?: number | string | null;
  locationId?: number | string | null;
  userId?: number | string | null;
};

/** Branch (with the enforced scope), location and user filters of one report query. */
export function applyReportScopeFilter<T extends object>(
  queryBuilder: T,
  query: ReportScopeFilterQuery,
  tableAlias?: string,
): T {
  let qb: any = queryBuilder;
  const branchCol = tableAlias ? `${tableAlias}.branch_id` : 'branch_id';
  const locCol = tableAlias ? `${tableAlias}.location_id` : 'location_id';
  const userCol = tableAlias ? `${tableAlias}.created_by` : 'created_by';

  if (Number(query.branchId || 0) > 0 || isBranchRestricted(query)) {
    qb = qb.where(reportBranchPredicate(query, branchCol));
  }
  if (query.locationId != null) {
    const locIdNum = Number(query.locationId);
    if (Number.isFinite(locIdNum) && locIdNum > 0) {
      qb = qb.where(sql.ref(locCol), '=', locIdNum);
    }
  }
  const targetUserId = query.userId ?? (query as Record<string, unknown>).createdBy;
  if (targetUserId != null) {
    const userIdNum = Number(targetUserId);
    if (Number.isFinite(userIdNum) && userIdNum > 0) {
      qb = qb.where(sql.ref(userCol), '=', userIdNum);
    }
  }
  return qb;
}
