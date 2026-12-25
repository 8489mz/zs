import { describe, it, expect } from 'vitest';
import { roundMoney, vanDebtBadge, VAN_DEBT_BADGE_COLORS } from './van-money.utils';

/*
 * FE4: numeric proof for the shared van money rounder.
 *
 * The expected values below were verified against the live `toFixed(2)`
 * semantics with node before this spec was written — they pin the exact
 * behaviour, including the float-representation asymmetries (1.005 -> 1.00
 * but 10.005 -> 10.01), so a future change of rounding semantics (e.g. an
 * alignment with the backend `Math.round` half-up rounder) must update
 * these pins deliberately instead of silently changing money values.
 *
 * Runs in CI only (frontend Vitest never runs on the dev VM).
 */
describe('van money rounding (FE4)', () => {
  it('rounds plain amounts to two decimals', () => {
    expect(roundMoney(19.99 * 3)).toBe(59.97);
    expect(roundMoney(1234.5678)).toBe(1234.57);
    expect(roundMoney(2.5)).toBe(2.5);
    expect(roundMoney(0)).toBe(0);
  });

  it('pins the toFixed(2) float-boundary behaviour', () => {
    expect(roundMoney(1.005)).toBe(1);
    expect(roundMoney(10.005)).toBe(10.01);
    expect(roundMoney(2.675)).toBe(2.67);
    expect(roundMoney(1.015)).toBe(1.01);
    expect(roundMoney(100.125)).toBe(100.13);
    expect(roundMoney(0.005)).toBe(0.01);
    expect(roundMoney(-2.675)).toBe(-2.67);
    expect(roundMoney(-1.005)).toBe(-1);
  });

  it('absorbs binary float dust the way the inline sites did', () => {
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
    expect(roundMoney(59.97 - 49.98)).toBe(9.99);
  });

  it('reproduces the pre-sales offer chain exactly', () => {
    expect(roundMoney(100 * (1 - 5 / 100))).toBe(95);
    const gross = roundMoney(3 * 19.99);
    expect(gross).toBe(59.97);
    expect(roundMoney(gross - gross * 0.05)).toBe(56.97);
  });

  it('passes NaN through exactly like the inline sites did', () => {
    expect(Number.isNaN(roundMoney(NaN))).toBe(true);
  });
});

describe('vanDebtBadge (INV-VAN-CUSTOMER-DEBT-BADGE-SIGN)', () => {
  it('owing is red with a minus, no label needed', () => {
    expect(vanDebtBadge(350)).toEqual({ text: '-350', tone: 'owing' });
    expect(VAN_DEBT_BADGE_COLORS.owing).toBe('#b91c1c');
  });
  it('settled is green zero with no minus', () => {
    expect(vanDebtBadge(0)).toEqual({ text: '0', tone: 'settled' });
    expect(vanDebtBadge(0, 2)).toEqual({ text: '0.00', tone: 'settled' });
    expect(VAN_DEBT_BADGE_COLORS.settled).toBe('#15803d');
  });
  it('in-credit is blue with a plus, never reads as settled', () => {
    expect(vanDebtBadge(-50)).toEqual({ text: '+50', tone: 'credit' });
  });
it('tone follows the rounded display value, never -0/+0', () => {
    expect(vanDebtBadge(0.4)).toEqual({ text: '0', tone: 'settled' });
    expect(vanDebtBadge(-0.4)).toEqual({ text: '0', tone: 'settled' });
    expect(vanDebtBadge(0.004, 2)).toEqual({ text: '0.00', tone: 'settled' });
    expect(vanDebtBadge(0.6)).toEqual({ text: '-1', tone: 'owing' });
  });
  it('non-finite balances never render NaN/Infinity', () => {
    expect(vanDebtBadge(Number.NaN)).toEqual({ text: '0', tone: 'settled' });
    expect(vanDebtBadge(Number.POSITIVE_INFINITY, 2)).toEqual({
      text: '0.00',
      tone: 'settled',
    });
  });
});
