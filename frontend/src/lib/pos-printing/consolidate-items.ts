import { modifiersSignature } from '@/features/pos/lib/pos-domain/pos-domain-line-keys';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits, roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import type { AppSettings } from '@/types/domain';

export interface ConsolidatableReceiptItem {
  name?: string;
  nameEn?: string;
  name_en?: string;
  notes?: string;
  productCode?: string;
  product_code?: string;
  style_code?: string;
  categoryName?: string;
  category_name?: string;
  unitName?: string;
  unit_name?: string;
  qty?: number;
  price?: number;
  originalPrice?: number;
  original_price?: number;
  offerDiscount?: number;
  offer_discount?: number;
  offerName?: string;
  offer_name?: string;
  lineDiscount?: number;
  line_discount?: number;
  total?: number;
  modifiers?: any[];
  serials?: string[];
}

function resolveLineNetTotal(item: ConsolidatableReceiptItem): number {
  if (item.total != null && Number.isFinite(Number(item.total))) {
    return Number(item.total);
  }
  const qty = Number(item.qty || 0);
  const price = Number(item.price || 0);
  const modTotal = Array.isArray(item.modifiers)
    ? item.modifiers.reduce((sum, mod) => sum + Number(mod?.price || 0) * Number(mod?.qty ?? mod?.quantity ?? 1), 0)
    : 0;
  const lineDiscount = Number(item.lineDiscount ?? item.line_discount ?? 0);
  return qty * (price + modTotal) - lineDiscount;
}

function buildReceiptConsolidationKey(item: ConsolidatableReceiptItem, digits: MoneyDigits): string {
  const name = String(item.name || '').trim();
  const nameEn = String(item.nameEn || item.name_en || '').trim();
  const productCode = String(item.productCode || item.product_code || item.style_code || '').trim();
  const categoryName = String(item.categoryName || item.category_name || '').trim();
  const unitName = String(item.unitName || item.unit_name || '').trim();
  const price = roundMoneyValue(Number(item.price || 0), digits);
  const originalPrice = roundMoneyValue(Number(item.originalPrice ?? item.original_price ?? 0), digits);
  const offerDiscount = roundMoneyValue(Number(item.offerDiscount ?? item.offer_discount ?? 0), digits);
  const offerName = String(item.offerName || item.offer_name || '').trim();
  const modsSig = modifiersSignature(item.modifiers);
  const notes = String(item.notes || '').trim();
  return [
    name,
    nameEn,
    productCode,
    categoryName,
    unitName,
    price,
    originalPrice,
    offerDiscount,
    offerName,
    modsSig,
    notes,
  ].join('\u001f');
}

/**
 * Consolidates identical printed receipt lines into a single summed row while
 * preserving first-seen order, exact net totals, per-line discounts, and all
 * attached serial numbers. Active only when the tenant enables
 * `printMergeIdenticalReceiptItems`.
 */
export function consolidateReceiptItems<T extends ConsolidatableReceiptItem>(
  items: T[],
  settings?: Partial<AppSettings> | null,
): T[] {
  if (!Array.isArray(items) || items.length <= 1) return items || [];
  const digits = currencyMoneyDigits(settings?.currency || getGlobalSystemCurrency());
  const byKey = new Map<string, T>();
  const ordered: T[] = [];

  for (const rawItem of items) {
    const key = buildReceiptConsolidationKey(rawItem, digits);
    const existing = byKey.get(key);
    if (!existing) {
      const cloned: T = {
        ...rawItem,
        ...(Array.isArray(rawItem.serials) ? { serials: [...rawItem.serials] } : {}),
      };
      byKey.set(key, cloned);
      ordered.push(cloned);
      continue;
    }

    const nextQty = Number((Number(existing.qty || 0) + Number(rawItem.qty || 0)).toFixed(3));
    const prevDiscount = Number(existing.lineDiscount ?? existing.line_discount ?? 0);
    const addDiscount = Number(rawItem.lineDiscount ?? rawItem.line_discount ?? 0);
    const nextDiscount = roundMoneyValue(prevDiscount + addDiscount, digits);
    const nextTotal = roundMoneyValue(resolveLineNetTotal(existing) + resolveLineNetTotal(rawItem), digits);

    existing.qty = nextQty;
    existing.total = nextTotal;
    if (nextDiscount > 0) {
      existing.lineDiscount = nextDiscount;
      if ('line_discount' in existing) existing.line_discount = nextDiscount;
    }
    if (Array.isArray(rawItem.serials) && rawItem.serials.length > 0) {
      const mergedSerials = Array.isArray(existing.serials) ? [...existing.serials] : [];
      for (const serial of rawItem.serials) {
        if (!mergedSerials.includes(serial)) mergedSerials.push(serial);
      }
      existing.serials = mergedSerials;
    }
  }

  return ordered;
}
