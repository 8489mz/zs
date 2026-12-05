/*
 * Count badge / KPI gate: unknown while loading (Round 10 P2-4).
 *
 * Count badges and KPI cards routinely showed 0 while their query
 * was still loading, then filled — the first paint claimed a
 * measured zero the screen had not measured yet (the van-centre
 * drivers badge rendered the empty reps list length, and the
 * damaged-swaps KPI cards rendered 0/0/0/0 above their own
 * loading list). The ERP-users tab badge had the same defect and
 * was fixed first; this module is that gate extracted as the
 * single shared implementation.
 *
 * The rule: a count renders "—" while it is unknown — the query
 * has not resolved yet, or it errored — and the settled count
 * once known, including a genuinely measured 0. Callers decide
 * what "unknown" means for their query (a first-load flag keeps
 * the previous count across refetches instead of flashing
 * unknown). Pure function, no imports; imported identically by
 * the screens and by the backend pinning specs.
 */

/** Inputs to a count badge / KPI decision. */
export interface CountBadgeInput {
  /** True while the count is not known yet (loading or errored). */
  isUnknown: boolean;
  /** The settled count; a placeholder (often 0) while unknown. */
  count: number;
}

/**
 * Resolves a count badge / KPI value: '—' while the count is
 * unknown, the settled count otherwise — including a genuinely
 * measured 0.
 */
export function resolveCountBadge(input: CountBadgeInput): number | '—' {
  if (input.isUnknown) return '—';
  return input.count;
}
