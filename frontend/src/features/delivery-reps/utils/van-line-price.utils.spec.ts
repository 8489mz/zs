import { describe, expect, it } from 'vitest';
import type { VanStockItem } from '@/features/delivery-reps/api/van-sales/van-sales-types-a';
import { resolveVanLinePrice, type VanPriceList } from './van-line-price.utils';
// The expected prices were produced by the sale writer itself; the backend
// spec van-price-list-wiring runs the same file through a real sale.
import cases from '../../../../../backend/test/fixtures/van-line-price-cases.json';

const now = new Date();

const item = (over: Partial<VanStockItem> = {}): VanStockItem => ({
  productId: 1,
  productName: 'Item',
  barcode: '',
  qty: 100,
  costPrice: 0,
  retailPrice: 100,
  baseRetailPrice: 100,
  wholesalePrice: 80,
  halfWholesalePrice: 70,
  creditPrice: 120,
  offers: [],
  ...over,
});

describe('resolveVanLinePrice matches the sale writer', () => {
  it.each(cases)('$name', (c) => {
    const lists: VanPriceList[] = c.list
      ? [
          {
            id: 5,
            name: 'List',
            type: 'percentage',
            defaultDiscountPercent: c.list.defaultDiscountPercent,
            isDefault: !c.list.assigned,
            items: c.list.rules.map((rule) => {
              const category = 'category' in rule && Boolean(rule.category);
              return {
                productId: category ? null : 1,
                categoryId: category ? 7 : null,
                minQuantity: rule.minQuantity,
                fixedPrice: rule.fixedPrice,
                discountPercent: rule.discountPercent,
              };
            }),
          },
        ]
      : [];
    const price = resolveVanLinePrice({
      item: item({
        categoryId: 7,
        baseRetailPrice: c.product.retail,
        wholesalePrice: c.product.wholesale,
        halfWholesalePrice: c.product.half ?? 0,
        creditPrice: c.product.credit,
        offers: c.offers,
      }),
      customer: {
        customer_type: c.customerType,
        priceListId: c.list?.assigned ? 5 : null,
      },
      paymentMethod: c.paymentMethod,
      qty: c.qty,
      multiplier: c.multiplier,
      priceLists: lists,
      now,
      timezone: 'Africa/Cairo',
      digits: 2,
    });
    expect(price.unitPrice).toBe(c.expectedUnitPrice);
  });
});

describe('resolveVanLinePrice display and compatibility', () => {
  const base = {
    paymentMethod: 'cash',
    qty: 1,
    now,
    timezone: 'Africa/Cairo',
    digits: 2 as const,
  };
  const offer = {
    offerType: 'percent',
    value: 10,
    minQty: 10,
    startDate: null,
    endDate: null,
    bogoBuyQty: null,
    bogoGetQty: null,
    bogoDiscountPercent: null,
    happyHourStart: null,
    happyHourEnd: null,
    daysOfWeek: null,
  };

  it('shows the pre-offer price and badge only once the quantity qualifies', () => {
    const offered = item({ offers: [offer] });
    expect(resolveVanLinePrice({ ...base, item: offered, qty: 3 })).toEqual({
      unitPrice: 100,
    });
    expect(resolveVanLinePrice({ ...base, item: offered, qty: 10, multiplier: 12 })).toEqual({
      unitPrice: 1080,
      originalPrice: 1200,
      offerBadge: 'خصم 10%',
    });
  });

  it('prices an item with no offers field from retailPrice as before', () => {
    const old = item({
      retailPrice: 90,
      baseRetailPrice: undefined,
      halfWholesalePrice: undefined,
      offers: undefined,
      originalPrice: 100,
      offerBadge: 'خصم 10%',
    });
    expect(resolveVanLinePrice({ ...base, item: old })).toEqual({
      unitPrice: 90,
      originalPrice: 100,
      offerBadge: 'خصم 10%',
    });
    expect(
      resolveVanLinePrice({
        ...base,
        item: old,
        customer: { customer_type: 'half_wholesale' },
      }).unitPrice,
    ).toBe(90);
    expect(
      resolveVanLinePrice({
        ...base,
        item: old,
        customer: { customer_type: 'wholesale' },
      }),
    ).toEqual({
      unitPrice: 80,
    });
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['text', 'abc'],
  ])('never prices an old snapshot at zero or NaN: fields %s', (_label, junk) => {
    const broken = item({
      retailPrice: 90,
      baseRetailPrice: junk as never,
      wholesalePrice: junk as never,
      halfWholesalePrice: junk as never,
      creditPrice: junk as never,
      costPrice: junk as never,
      offers: junk as never,
    });
    for (const customer_type of ['cash', 'wholesale', 'half_wholesale', 'credit']) {
      for (const paymentMethod of ['cash', 'credit']) {
        const price = resolveVanLinePrice({ ...base, paymentMethod, item: broken, customer: { customer_type } });
        expect(price.unitPrice).toBe(90);
      }
    }
  });

  it('reads numbers stored as text', () => {
    const text = item({ retailPrice: '90' as never, baseRetailPrice: '100' as never, creditPrice: '120' as never });
    expect(resolveVanLinePrice({ ...base, item: text }).unitPrice).toBe(100);
    expect(resolveVanLinePrice({ ...base, item: text, paymentMethod: 'credit' }).unitPrice).toBe(120);
  });
});
