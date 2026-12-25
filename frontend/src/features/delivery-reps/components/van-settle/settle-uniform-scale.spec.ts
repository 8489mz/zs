import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// INV-VAN-SETTLE-UNIFORM-SCALE: the اليومية/settlement screen uses one
// compact type scale (10/10.5/11/11.5/12/12.5/13 + 14 net cash only) —
// no clamp() font sizes, no 9.5/13.5/15 outliers, amounts nowrap.
const dir = join(__dirname);
const files = [
  join(dir, '..', 'VanSettleTab.tsx'),
  ...readdirSync(dir)
    .filter((f) => f.endsWith('.tsx'))
    .map((f) => join(dir, f)),
];
const allowed = new Set(['10px', '10.5px', '11px', '11.5px', '12px', '12.5px', '13px', '14px', '0.9em']);

describe('van settle uniform scale (INV-VAN-SETTLE-UNIFORM-SCALE)', () => {
  it('every fontSize on the settle screen is on the uniform scale', () => {
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/fontSize: '([^']+)'/g)) {
        expect(allowed.has(m[1]), `${file}: ${m[1]}`).toBe(true);
      }
    }
  });

  it('per-day cash rows are tidy: fixed-width input, one-line labels', () => {
    const src = readFileSync(join(dir, 'cash-counting.tsx'), 'utf8');
    expect(src).toContain("flex: '0 0 104px'");
    expect(src).toContain("height: '36px'");
  });

  it('count rows: compact stepper/input/badge widths', () => {
    const src = readFileSync(join(dir, 'stock-audit.tsx'), 'utf8');
    // Blind-count compact row: 44px count input (was 54px pre-blind).
    expect(src).toContain("flex: '0 0 44px'");
    expect(src).toContain("width: '44px'");
    expect(src).not.toContain("flex: '0 0 54px'");
    expect(src).not.toContain("width: '64px'");
  });
});
