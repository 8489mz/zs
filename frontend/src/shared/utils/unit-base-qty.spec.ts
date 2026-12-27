import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exactBaseQty, roundBaseQty, strictBaseQty } from './unit-base-qty';

type Case = {
  name: string;
  qty: number;
  multiplier: number;
  exact: number;
  round3: number;
  round4: number;
  strict: number | null;
};

// The same table the backend function runs (unit-math-single-source.spec.ts).
const { cases } = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../backend/test/fixtures/unit-base-qty-cases.json'), 'utf8'),
) as { cases: Case[] };

describe('unit base quantity parity with the server', () => {
  it.each(cases)('$name', ({ qty, multiplier, exact, round3, round4, strict }) => {
    expect(exactBaseQty(qty, multiplier)).toBe(exact);
    expect(roundBaseQty(qty, multiplier)).toBe(round3);
    expect(roundBaseQty(qty, multiplier, 4)).toBe(round4);
    const rejection = new Error('rejected');
    const run = () => strictBaseQty(qty, multiplier, () => rejection);
    if (strict === null) expect(run).toThrow(rejection);
    else expect(run()).toBe(strict);
  });
});
