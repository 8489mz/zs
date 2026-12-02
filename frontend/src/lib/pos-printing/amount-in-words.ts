// INV-INVOICE-PARITY-AMOUNT-IN-WORDS-1: Arabic amount in words (tafqeet)
// for the A4 sales invoice — the Quick Sell A4 prints the total in words
// ("أربعة آلاف ومائة وسبعون جنيه مصري فقط لا غير" for 4,170). Pure
// function, Egyptian pounds only: other currencies have no words line
// (the caller skips it) rather than an invented wording.

const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'];
const TENS = ['', 'عشرة', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];

function spellUnder100(n: number): string {
  if (n <= 0) return '';
  if (n <= 9) return ONES[n];
  if (n === 10) return TENS[1];
  if (n === 11) return 'أحد عشر';
  if (n === 12) return 'اثنا عشر';
  if (n <= 19) return `${ONES[n - 10]} عشر`;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  if (ones === 0) return TENS[tens];
  return `${ONES[ones]} و${TENS[tens]}`;
}

function spellUnder1000(n: number): string {
  if (n <= 0) return '';
  if (n < 100) return spellUnder100(n);
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const hundredsWord = HUNDREDS[hundreds];
  if (rest === 0) return hundredsWord;
  return `${hundredsWord} و${spellUnder100(rest)}`;
}

// Group forms: [one, two, 3–10 plural, 11–99, 100–999].
const GROUP_FORMS: Array<[string, string, string, string, string]> = [
  ['ألف', 'ألفان', 'آلاف', 'ألفاً', 'ألف'],
  ['مليون', 'مليونان', 'ملايين', 'مليوناً', 'مليون'],
  ['مليار', 'ملياران', 'مليارات', 'ملياراً', 'مليار'],
];

function spellGroup(value: number, forms: [string, string, string, string, string]): string {
  if (value === 1) return forms[0];
  if (value === 2) return forms[1];
  if (value <= 10) return `${spellUnder1000(value)} ${forms[2]}`;
  if (value <= 99) return `${spellUnder1000(value)} ${forms[3]}`;
  // 100–999: the dual drops its ن before the group noun (مائتا ألف).
  if (value === 200) return `مائتا ${forms[4]}`;
  return `${spellUnder1000(value)} ${forms[4]}`;
}

function spellInteger(n: number): string {
  if (n === 0) return 'صفر';
  const parts: string[] = [];
  const units = n % 1000;
  if (units > 0) parts.push(spellUnder1000(units));
  let rest = Math.floor(n / 1000);
  let group = 0;
  while (rest > 0 && group < GROUP_FORMS.length) {
    const value = rest % 1000;
    if (value > 0) parts.unshift(spellGroup(value, GROUP_FORMS[group]));
    rest = Math.floor(rest / 1000);
    group += 1;
  }
  return parts.join(' و');
}

export function formatAmountInWordsEGP(amount: number): string {
  const rounded = Math.round(Number(amount || 0) * 100) / 100;
  const negative = rounded < 0;
  const abs = Math.abs(rounded);
  let pounds = Math.floor(abs);
  let piasters = Math.round((abs - pounds) * 100);
  if (piasters === 100) {
    pounds += 1;
    piasters = 0;
  }
  const poundsWords = `${spellInteger(pounds)} جنيه مصري`;
  const piastersWords = piasters > 0 ? ` و${spellInteger(piasters)} قرشاً` : '';
  return `${negative ? 'سالب ' : ''}${poundsWords}${piastersWords} فقط لا غير`;
}
