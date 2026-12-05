import { describe, expect, it } from 'vitest';
import {
  isStockCountDirty,
  parseStockCountDraft,
  serializeStockCountDraft,
  STOCK_COUNT_DRAFT_KEY,
  type StockCountDraft,
} from './stock-count-draft';

const draft: StockCountDraft = {
  version: 1,
  form: {
    branchId: '1',
    locationId: '7',
    note: 'جرد أسبوعي',
    managerPin: 'secret-pin',
    productId: '',
    countedQty: '0',
    reason: '',
    itemNote: '',
  },
  items: [
    {
      id: 'p1-1',
      productId: 'p1',
      productName: 'صنف أ',
      expectedQty: 10,
      countedQty: 8,
      varianceQty: -2,
      isCounted: true,
      reason: '',
      note: '',
    },
    {
      id: 'p2-1',
      productId: 'p2',
      productName: 'صنف ب',
      expectedQty: 5,
      countedQty: '',
      varianceQty: 0,
      isCounted: false,
      reason: '',
      note: '',
    },
  ],
  composer: {
    countType: 'full',
    selectedCategoryId: '',
    selectedSupplierId: '',
    isCountStarted: true,
  },
};

describe('stock-count draft', () => {
  it('round-trips form, items and composer state, never persisting the manager PIN', () => {
    const raw = serializeStockCountDraft(draft);
    expect(raw).not.toContain('secret-pin');
    const restored = parseStockCountDraft(raw);
    expect(restored?.form.locationId).toBe('7');
    expect(restored?.form.managerPin).toBe('');
    expect(restored?.items).toHaveLength(2);
    expect(restored?.items[0].countedQty).toBe(8);
    expect(restored?.composer).toEqual(draft.composer);
    expect(STOCK_COUNT_DRAFT_KEY).toContain('stock-count');
  });

  it('rejects corrupt or foreign payloads', () => {
    expect(parseStockCountDraft(null)).toBeNull();
    expect(parseStockCountDraft('not json')).toBeNull();
    expect(parseStockCountDraft('{"version":99}')).toBeNull();
    expect(parseStockCountDraft('{"version":1,"form":{},"items":"x"}')).toBeNull();
  });

  it('dirty only when counted data was entered', () => {
    expect(isStockCountDirty(draft.items)).toBe(true);
    expect(isStockCountDirty([draft.items[1]])).toBe(false);
    expect(isStockCountDirty([])).toBe(false);
    expect(isStockCountDirty([{ ...draft.items[0], countedQty: 0 }])).toBe(true);
  });
});
