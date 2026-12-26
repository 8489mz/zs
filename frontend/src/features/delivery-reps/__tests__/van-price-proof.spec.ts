import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import { buildVanPriceProof, didVanPricesChange } from '@/features/delivery-reps/utils/van-price-proof.utils';
import { buildVanExecuteSaleSyncPayload } from '@/features/delivery-reps/utils/van-money.utils';
import { isVanOfflineQueueableError } from '@/features/delivery-reps/utils/van-queueable-error';

const item = (productId: number, price: number, extra: Record<string, unknown> = {}) => ({
  productId,
  baseRetailPrice: price,
  wholesalePrice: 80,
  halfWholesalePrice: 0,
  creditPrice: null,
  offers: [],
  qty: 10,
  priceSig: `sig-${productId}`,
  ...extra,
});

const list = (id: number, isDefault: boolean, rules: unknown[] = []) => ({
  id,
  type: 'percentage',
  defaultDiscountPercent: 0,
  isDefault,
  items: rules,
  priceSig: `list-${id}`,
});

const trip = (version: string, inventory: unknown[], priceLists: unknown[] = [], tripId = 1) =>
  ({
    trip: { id: tripId },
    priceProof: { priceVersion: version, issuedAt: 'now', listIds: [], defaultListId: null, sig: 'head' },
    inventory,
    priceLists,
    customers: [{ id: 5, priceListId: 2 }],
  }) as unknown as VanActiveTripResponse;

describe('van price proof', () => {
  const data = trip('v1', [item(1, 100), item(2, 50)], [list(1, true), list(2, false)]);
  const proofFor = (customerId?: number) =>
    JSON.parse(buildVanPriceProof(data, { customerId, items: [{ productId: 1 }] })!);

  it('carries the sold products and the one list that priced the customer', () => {
    expect(proofFor(5).items.map((i: any) => [i.productId, i.priceSig])).toEqual([[1, 'sig-1']]);
    expect(proofFor(5).list.id).toBe(2);
    expect(proofFor().list.id).toBe(1);
    expect(proofFor().header.sig).toBe('head');
  });

  it('is absent for an unsigned trip', () => {
    expect(buildVanPriceProof({ ...data, priceProof: undefined }, { items: [{ productId: 1 }] })).toBeUndefined();
  });

  it('survives the outbox serializer', () => {
    const priceProof = buildVanPriceProof(data, { items: [{ productId: 1 }] });
    const sale = { tripId: 1, items: [], paymentMethod: 'cash' as const, priceProof };
    expect(buildVanExecuteSaleSyncPayload(sale).priceProof).toBe(priceProof);
  });

  it('stays out of the idempotency fingerprint', () => {
    const source = readFileSync(resolve(__dirname, '../pages/van-sales-mobile/useVanSale.tsx'), 'utf8');
    const fingerprint = source.slice(
      source.indexOf('fingerprint: JSON.stringify('),
      source.indexOf('releaseOnClientError: false'),
    );
    expect(fingerprint).toContain('items: payload.items');
    expect(fingerprint).not.toContain('priceProof');
  });

  it('a refused stale price is not queued offline', () => {
    expect(isVanOfflineQueueableError({ status: 409, code: 'VAN_PRICES_UPDATED' })).toBe(false);
  });
});

describe('price change notice', () => {
  const before = trip('v1', [item(1, 100), item(2, 50)], [list(1, true)]);

  it('reports a changed price, offer or list rule', () => {
    expect(didVanPricesChange(before, trip('v2', [item(1, 110)], [list(1, true)]))).toBe(true);
    expect(didVanPricesChange(before, trip('v2', [item(1, 100, { offers: [{ value: 5 }] })], [list(1, true)]))).toBe(
      true,
    );
    const rule = { productId: 1, minQuantity: 1, fixedPrice: 90, discountPercent: null };
    expect(didVanPricesChange(before, trip('v2', [item(1, 100)], [list(1, true, [rule])]))).toBe(true);
  });

  it('ignores stock movement, the first load and another trip', () => {
    const rule = { productId: 3, minQuantity: 1, fixedPrice: 9, discountPercent: null };
    expect(didVanPricesChange(before, trip('v2', [item(1, 100), item(3, 10)], [list(1, true, [rule])]))).toBe(false);
    expect(didVanPricesChange(null, before)).toBe(false);
    expect(didVanPricesChange(before, trip('v2', [item(1, 110)], [list(1, true)], 2))).toBe(false);
    expect(didVanPricesChange(before, before)).toBe(false);
  });
});
