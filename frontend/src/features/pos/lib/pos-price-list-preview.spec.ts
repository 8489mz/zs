import { describe, expect, it } from 'vitest';
import { applyPriceListPreview } from '@/features/pos/lib/pos-domain/pos-domain-price-list';
import { repriceCartLine } from '@/features/pos/lib/pos-domain/pos-domain-pricing';
import type { PosItem } from '@/features/pos/types/pos.types';
import type { Product } from '@/types/domain';

const product = (offerPercent: number) =>
  ({
    id: '1',
    retailPrice: 100,
    wholesalePrice: 80,
    halfWholesalePrice: 90,
    creditPrice: 120,
    offers: offerPercent ? [{ type: 'percent', value: offerPercent, minQty: 1 }] : [],
  }) as unknown as Product;

const item = (extra: Partial<PosItem> = {}) =>
  ({
    lineKey: 'a',
    productId: '1',
    qty: 1,
    price: 100,
    unitMultiplier: 1,
    priceType: 'retail',
    serials: [],
    ...extra,
  }) as unknown as PosItem;

const preview = (effectivePrice: number) => ({
  priceListId: 3,
  appliedRule: 'product_discount',
  effectivePrice,
});

describe('price list preview on a cart line', () => {
  it('takes the offer when it is lower than the list', () => {
    const next = applyPriceListPreview(item(), product(8), preview(95), 2);
    expect(next).toMatchObject({
      price: 92,
      originalPrice: 100,
      offerDiscount: 8,
    });
    expect(next.priceListAppliedPrice).toBeUndefined();
    expect(next.offerName).toBeTruthy();
  });

  it('takes the list when it is lower than the offer', () => {
    const next = applyPriceListPreview(item(), product(5), preview(92), 2);
    expect(next).toMatchObject({
      price: 92,
      priceListAppliedPrice: 92,
      offerDiscount: 0,
    });
    expect(next.offerName).toBeUndefined();
  });

  it('prices a carton from the per-piece list price', () => {
    const next = applyPriceListPreview(item({ unitMultiplier: 12, price: 1200 }), product(0), preview(95), 2);
    expect(next.price).toBe(1140);
  });

  it('ignores offers on other tiers', () => {
    const next = applyPriceListPreview(item({ priceType: 'wholesale', price: 80 }), product(50), preview(76), 2);
    expect(next).toMatchObject({ price: 76, priceListAppliedPrice: 76 });
  });

  it('restores the catalogue price when the list no longer applies', () => {
    const listed = applyPriceListPreview(item(), product(0), preview(95), 2);
    const restored = applyPriceListPreview(listed, product(0), null, 2);
    expect(restored.price).toBe(100);
    expect(restored.priceListAppliedPrice).toBeUndefined();
  });

  it('keeps the same line when nothing changes', () => {
    const listed = applyPriceListPreview(item(), product(0), preview(95), 2);
    expect(applyPriceListPreview(listed, product(0), preview(95), 2)).toBe(listed);
  });

  it('reprices half-wholesale and credit lines from their own tier', () => {
    expect(repriceCartLine(item({ priceType: 'half_wholesale' }), product(0), 2, 2).price).toBe(90);
    expect(repriceCartLine(item({ priceType: 'credit' }), product(0), 2, 2).price).toBe(120);
  });
});
