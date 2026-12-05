import type { StockCountItem } from '@/types/domain';

// Persisted stock-count composer draft. Leaving the count screen by
// mistake must not cancel counted work: the draft is restored on
// return and cleared only on successful submit or explicit discard.
// The manager PIN is a credential and is never persisted.

export const STOCK_COUNT_DRAFT_KEY = 'zs:stock-count-draft:v1';

export interface StockCountFormState {
  branchId: string;
  locationId: string;
  note: string;
  managerPin: string;
  productId: string;
  countedQty: string;
  reason: string;
  itemNote: string;
}

export interface StockCountComposerState {
  countType: string;
  selectedCategoryId: string;
  selectedSupplierId: string;
  isCountStarted: boolean;
}

export interface StockCountDraft {
  version: 1;
  form: StockCountFormState;
  items: StockCountItem[];
  composer: StockCountComposerState;
}

export const EMPTY_STOCK_COUNT_FORM: StockCountFormState = {
  branchId: '',
  locationId: '',
  note: '',
  managerPin: '',
  productId: '',
  countedQty: '0',
  reason: '',
  itemNote: '',
};

export function isStockCountDirty(items: StockCountItem[]): boolean {
  return items.some(
    (item) => item.isCounted !== false && item.countedQty !== '' && item.countedQty != null,
  );
}

export function serializeStockCountDraft(draft: StockCountDraft): string {
  return JSON.stringify({
    version: 1,
    form: { ...draft.form, managerPin: '' },
    items: draft.items,
    composer: draft.composer,
  });
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function parseStockCountDraft(raw: string | null | undefined): StockCountDraft | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const candidate = parsed as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  if (!candidate.form || typeof candidate.form !== 'object') return null;
  if (!Array.isArray(candidate.items)) return null;
  const form = candidate.form as Record<string, unknown>;
  const composer = (candidate.composer && typeof candidate.composer === 'object'
    ? candidate.composer
    : {}) as Record<string, unknown>;
  const items = candidate.items.filter(
    (item): item is StockCountItem =>
      Boolean(item) && typeof item === 'object'
      && typeof (item as StockCountItem).productId !== 'undefined'
      && typeof (item as StockCountItem).productName === 'string',
  );
  return {
    version: 1,
    form: {
      branchId: asString(form.branchId),
      locationId: asString(form.locationId),
      note: asString(form.note),
      managerPin: '',
      productId: asString(form.productId),
      countedQty: asString(form.countedQty) || '0',
      reason: asString(form.reason),
      itemNote: asString(form.itemNote),
    },
    items,
    composer: {
      countType: asString(composer.countType) || 'quick',
      selectedCategoryId: asString(composer.selectedCategoryId),
      selectedSupplierId: asString(composer.selectedSupplierId),
      isCountStarted: composer.isCountStarted === true,
    },
  };
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): DraftStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadStockCountDraft(storage: DraftStorage | null = defaultStorage()): StockCountDraft | null {
  if (!storage) return null;
  try {
    return parseStockCountDraft(storage.getItem(STOCK_COUNT_DRAFT_KEY));
  } catch {
    return null;
  }
}

export function saveStockCountDraft(
  draft: StockCountDraft,
  storage: DraftStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(STOCK_COUNT_DRAFT_KEY, serializeStockCountDraft(draft));
  } catch {
    // Storage full/blocked: counting continues in memory.
  }
}

export function clearStockCountDraft(storage: DraftStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(STOCK_COUNT_DRAFT_KEY);
  } catch {
    // Nothing else to do; the in-memory state is already cleared.
  }
}
