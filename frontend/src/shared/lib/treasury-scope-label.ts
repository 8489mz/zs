/* INV-VAN-SETTLED-SALES-FLAGS-TREASURY-SCOPE: every treasury figure
 * states its source, its range and whether it is a period flow or a
 * balance. The same net appeared as 4,520 on the home page and the
 * purchase report (trailing-30-day / selected-range treasury
 * movement), 2,120 on the treasury tab (a different selected range
 * or the GL fallback source) and 3,660 on the balance sheet (a
 * cumulative GL cash/bank balance) with no card saying which was
 * which, so the figures read as contradictions. */
export type TreasuryFigureSource = 'treasury_transactions' | 'general_ledger';

export function treasuryFlowScopeLabel(source: TreasuryFigureSource, rangeDays?: number): string {
  const sourceLabel = source === 'treasury_transactions' ? 'من حركات الخزينة' : 'من دفتر الأستاذ';
  const rangeLabel = rangeDays && Number.isFinite(rangeDays) && rangeDays > 0 ? `فترة ${rangeDays} يوم` : 'الفترة المحددة';
  return `حركة ${rangeLabel} ${sourceLabel} — ليست رصيدًا`;
}

export function treasuryBalanceScopeLabel(asOfDate?: string): string {
  return asOfDate
    ? `رصيد تراكمي من دفتر الأستاذ حتى ${asOfDate} — ليست حركة فترة`
    : 'رصيد تراكمي من دفتر الأستاذ حتى اليوم — ليست حركة فترة';
}
