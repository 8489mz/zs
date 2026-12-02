import { describe, it, expect } from 'vitest';
import { formatAmountInWordsEGP } from './amount-in-words';

describe('formatAmountInWordsEGP (Arabic amount in words — tafqeet)', () => {
  it('pins the two Quick Sell invoice totals (INV-INVOICE-PARITY-AMOUNT-IN-WORDS-1)', () => {
    // A4 credit invoice photo: total 4,170.
    expect(formatAmountInWordsEGP(4170)).toBe('أربعة آلاف ومائة وسبعون جنيه مصري فقط لا غير');
    // Receipt photo: total 3,686.
    expect(formatAmountInWordsEGP(3686)).toBe('ثلاثة آلاف وستمائة وستة وثمانون جنيه مصري فقط لا غير');
  });

  it('spells zero, ones, tens and hundreds', () => {
    expect(formatAmountInWordsEGP(0)).toBe('صفر جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(1)).toBe('واحد جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(2)).toBe('اثنان جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(10)).toBe('عشرة جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(11)).toBe('أحد عشر جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(12)).toBe('اثنا عشر جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(21)).toBe('واحد وعشرون جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(99)).toBe('تسعة وتسعون جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(100)).toBe('مائة جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(200)).toBe('مائتان جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(1200)).toBe('ألف ومائتان جنيه مصري فقط لا غير');
  });

  it('spells thousands, millions and their dual/plural forms', () => {
    expect(formatAmountInWordsEGP(1000)).toBe('ألف جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(2000)).toBe('ألفان جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(3000)).toBe('ثلاثة آلاف جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(10000)).toBe('عشرة آلاف جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(11000)).toBe('أحد عشر ألفاً جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(100000)).toBe('مائة ألف جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(200000)).toBe('مائتا ألف جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(1000000)).toBe('مليون جنيه مصري فقط لا غير');
    expect(formatAmountInWordsEGP(2000000)).toBe('مليونان جنيه مصري فقط لا غير');
  });

  it('spells piasters after the pounds', () => {
    expect(formatAmountInWordsEGP(4170.5)).toBe('أربعة آلاف ومائة وسبعون جنيه مصري وخمسون قرشاً فقط لا غير');
    expect(formatAmountInWordsEGP(100.25)).toBe('مائة جنيه مصري وخمسة وعشرون قرشاً فقط لا غير');
    expect(formatAmountInWordsEGP(50.01)).toBe('خمسون جنيه مصري وواحد قرشاً فقط لا غير');
  });
});
