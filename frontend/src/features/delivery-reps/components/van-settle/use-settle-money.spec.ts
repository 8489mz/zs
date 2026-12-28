import { describe, expect, it } from 'vitest';
import { expectedSettleCash } from './use-settle-money';

// INV-VAN-SETTLE-EXPECTED-NET: expected remit is collected minus the
// expenses already paid out of custody cash.
describe('expectedSettleCash (INV-VAN-SETTLE-EXPECTED-NET)', () => {
  it('collected 1000, expenses 100, counted 900 is a match', () => {
    const expected = expectedSettleCash({
      cashCollected: 1000,
      totalTripExpenses: 100,
      netExpectedCash: 1000,
    });
    expect(expected).toBe(900);
    expect(900 - expected).toBe(0);
  });

  it('collected 1000.20, expenses 100, counted 900.20 is a match (rounding)', () => {
    const expected = expectedSettleCash({
      cashCollected: 1000.2,
      totalTripExpenses: 100,
      netExpectedCash: 1000.2,
    });
    expect(expected).toBe(900.2);
    expect(Math.round((900.2 - expected) * 100) / 100).toBe(0);
  });

  it('server expectedCashToRemit is already net and wins', () => {
    expect(
      expectedSettleCash({
        expectedCashToRemit: 900,
        cashCollected: 1000,
        totalTripExpenses: 100,
        netExpectedCash: 0,
      }),
    ).toBe(900);
  });

  it('no collected figure falls back to locally computed net', () => {
    expect(
      expectedSettleCash({ totalTripExpenses: 100, netExpectedCash: 450 }),
    ).toBe(450);
  });

  it('expenses above collected never go negative', () => {
    expect(
      expectedSettleCash({
        cashCollected: 50,
        totalTripExpenses: 100,
        netExpectedCash: 0,
      }),
    ).toBe(0);
  });
});
