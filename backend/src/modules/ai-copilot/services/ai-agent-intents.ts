/**
 * Query-intent helpers for AiAgentService, extracted verbatim from
 * ai-agent.service.ts (file-size cap ratchet): top-seller intent,
 * product-stock intent, and product-name extraction from a stock
 * question. Pure functions of the query text — no behaviour change.
 */

/**
 * Top-seller intent: 'أكثر/أكتر منتجات مبيعاً', 'بست سيلر'. Bare
 * 'مبيعات' (e.g. 'مبيعات اليوم كام؟') is deliberately NOT an intent
 * — that question wants today's totals, not a ranked list.
 */
export function isTopSellerIntent(query: string): boolean {
  const q = String(query || '').toLowerCase();
  if (
    q.includes('أكثر') ||
    q.includes('اكثر') ||
    q.includes('أكتر') ||
    q.includes('اكتر') ||
    q.includes('بست سيلر') ||
    q.includes('best seller')
  ) {
    return true;
  }
  // 'مبيعاً' as a whole word only: a bare substring also matches
  // 'مبيعات' ('مبيعات اليوم كام؟' wants today's totals, not a
  // ranked list), so tokenize and compare after stripping tanwin.
  const tokens = q
    .replace(/[؟?.,!،:;()"'`]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/[\u064B-\u0652]/g, ''));
  return tokens.includes('مبيعا');
}

/**
 * Product-stock intent: the question is actually asking about a
 * product (stock/price/balance/name). Used to gate the not-found
 * answer — other questions leave leftover tokens (e.g. 'النقدية
 * المحصلة') that are not a product name and must reach their own
 * answers instead.
 */
export function isProductStockIntent(query: string): boolean {
  const q = String(query || '').toLowerCase();
  return (
    q.includes('مخزون') ||
    q.includes('مخزن') ||
    q.includes('سعر') ||
    q.includes('رصيد') ||
    q.includes('صنف') ||
    q.includes('منتج') ||
    q.includes('بضاعة') ||
    q.includes('كمية') ||
    q.includes('نواقص') ||
    q.includes('بديل')
  );
}

/**
 * Pulls the product name out of a stock question ('سماعات بلوتوث مخزونها
 * كام؟' -> 'سماعات بلوتوث') by dropping question/trigger words. Returns
 * null when nothing name-like remains, so the lookup simply does not run.
 */
export function extractProductSearchTerm(query: string): string | null {
  const stopWords = new Set([
    'مخزون',
    'مخزونها',
    'مخزونه',
    'مخزونهم',
    'مخزوني',
    'مخزن',
    'مخزنها',
    'صنف',
    'أصناف',
    'اصناف',
    'بضاعة',
    'كمية',
    'نواقص',
    'سعر',
    'سعرها',
    'سعره',
    'رصيد',
    'رصيدها',
    'رصيده',
    'منتج',
    'بيع',
    'مبيعات',
    'بديل',
    'عندي',
    'عندنا',
    'كام',
    'كم',
    'ايه',
    'إيه',
    'ما',
    'هو',
    'هي',
    'في',
    'فيه',
    'فيها',
    'من',
    'على',
    'هل',
    'يوجد',
    'باقي',
    'متبقي',
    'الحالي',
    'حاليا',
    'لو',
    'سمحت',
    'عايز',
    'عاوز',
    'اعرف',
    'أعرف',
    'شوف',
    'قولي',
    'قول',
    'اديني',
    'بتاع',
    'بتاعة',
    'ده',
    'دي',
    'دا',
    'ال',
    'و',
    'ليه',
    'ازاي',
    'يوم',
    'اليوم',
    'النهاردة',
    'امبارح',
    'نهارده',
  ]);
  const term = String(query || '')
    .toLowerCase()
    .replace(/[؟?.,!،:;()"'`]/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    // Arabic conjunction 'و' and article 'ال' attach to the word:
    // 'والسماعات' -> 'سماعات', so the name matches the catalog.
    .map((token) => (token.startsWith('و') && token.length > 3 ? token.slice(1) : token))
    .map((token) => (token.startsWith('ال') && token.length > 4 ? token.slice(2) : token))
    .filter((token) => token.length >= 2 && !stopWords.has(token))
    .join(' ')
    .trim();
  return term.length >= 2 ? term : null;
}
