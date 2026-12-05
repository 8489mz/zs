/*
 * ERP-users tab badge gate (Round 9 P2 #9).
 *
 * The tab badge showed 0 before the users query had resolved. The
 * server count query is correct — an unfiltered COUNT over all
 * tenant users — but the summary defaults every count to 0 while the
 * query data is still undefined, and the badge sits outside the
 * loading/error feedback that covers the list below it, so the first
 * paint (and any failed load) claimed the tenant had no users at all.
 *
 * This module is the single source for the badge value: the badge
 * renders "—" while the count is unknown — no resolved data yet, or
 * the query errored — and the settled count once the query resolves.
 * Across refetches the query keeps its previous data, so the badge
 * keeps showing the previous count instead of flashing unknown; a
 * genuinely measured 0 still shows as 0. The unknown decision
 * itself lives in the shared count-badge gate (Round 10 P2-4
 * extracted it for the van-admin badges/KPIs); this module only
 * maps the users query state onto it.
 */

import { resolveCountBadge } from '../../../../shared/utils/count-badge';

/** Inputs to the ERP-users tab badge decision. */
export interface UsersTabBadgeInput {
  /** True once the users page query has resolved at least once. */
  hasResolvedData: boolean;
  /** True when the users page query is in error. */
  isError: boolean;
  /** The summary total from the server; 0 before the first resolve. */
  totalItems: number;
}

/**
 * Resolves the ERP-users tab badge: '—' while the count is unknown
 * (never resolved, or the query errored), the settled count
 * otherwise — including a genuinely measured 0.
 */
export function resolveUsersTabBadge(input: UsersTabBadgeInput): number | '—' {
  return resolveCountBadge({ isUnknown: !input.hasResolvedData || input.isError, count: input.totalItems });
}
