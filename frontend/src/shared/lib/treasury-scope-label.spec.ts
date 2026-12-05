import { describe, expect, it } from 'vitest';
import { treasuryBalanceScopeLabel, treasuryFlowScopeLabel } from './treasury-scope-label';

/* INV-VAN-SETTLED-SALES-FLAGS-TREASURY-SCOPE: a treasury figure must
 * say its source, its range and flow-vs-balance, so the home /
 * purchase-report movement, the treasury-tab movement (possibly the
 * GL fallback) and the balance-sheet cumulative balance stop reading
 * as three different answers to the same question. */
describe('treasury scope labels', () => {
  it('labels a treasury-transactions movement with range and flow nature', () => {
    expect(treasuryFlowScopeLabel('treasury_transactions', 30)).toBe(
      'حركة فترة 30 يوم من حركات الخزينة — ليست رصيدًا',
    );
  });

  it('labels the GL fallback movement with its own source', () => {
    expect(treasuryFlowScopeLabel('general_ledger', 7)).toBe('حركة فترة 7 يوم من دفتر الأستاذ — ليست رصيدًا');
  });

  it('labels a cumulative balance with its as-of date', () => {
    expect(treasuryBalanceScopeLabel('2026-12-05')).toBe(
      'رصيد تراكمي من دفتر الأستاذ حتى 2026-12-05 — ليست حركة فترة',
    );
    expect(treasuryBalanceScopeLabel()).toContain('حتى اليوم');
  });
});
