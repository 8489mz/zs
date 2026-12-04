/* Product create payload (INV-PRODUCTS-WORKSPACE-SAVE): the English name must
 * travel with the create body. Drives the real buildProductPayload. */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildProductPayload,
  isZeroPriceProductPayload,
  ZERO_PRICE_CONFIRM_DECLINED,
  type ProductFormValues,
} from '@/features/products/hooks/useCreateProductMutation';
import { productFormSchema } from '@/features/products/schemas/product.schema';

function makeValues(overrides: Partial<ProductFormValues> = {}): ProductFormValues {
  return {
    ...productFormSchema.parse({
      name: 'منتج اختبار',
      nameEn: 'Test Product',
      costPrice: 50,
      retailPrice: 70,
      wholesalePrice: 60,
      stock: 0,
      minStock: 0,
    }),
    units: [],
    ...overrides,
  };
}

describe('buildProductPayload', () => {
  it('carries the English name on create', () => {
    const payload = buildProductPayload(makeValues({ nameEn: 'Manual Test Product' }));
    expect(payload.nameEn).toBe('Manual Test Product');
    expect(payload.name).toBe('منتج اختبار');
  });

  it('trims the English name and omits it when empty', () => {
    expect(buildProductPayload(makeValues({ nameEn: '  Spaced Name  ' })).nameEn).toBe('Spaced Name');
    expect(buildProductPayload(makeValues({ nameEn: '' })).nameEn).toBeUndefined();
    expect(buildProductPayload(makeValues({ nameEn: '   ' })).nameEn).toBeUndefined();
  });

  // INV-PRODUCT-EDIT-HALF-WHOLESALE: the create form rendered the
  // half-wholesale field but this builder never copied it, so a price
  // entered at creation was silently lost. FAILS with the builder line
  // reverted (payload.halfWholesalePrice is undefined).
  it('carries halfWholesalePrice on create when set, and omits it when unset', () => {
    expect(buildProductPayload(makeValues({ halfWholesalePrice: 55 })).halfWholesalePrice).toBe(55);
    expect(buildProductPayload(makeValues({ halfWholesalePrice: 0 })).halfWholesalePrice).toBeUndefined();
    expect(buildProductPayload(makeValues()).halfWholesalePrice).toBeUndefined();
  });
});

describe('isZeroPriceProductPayload', () => {
  // INV-PRODUCT-ZERO-PRICE-WARN: the client mirror of the server gate.
  it('flags a payload whose every sale tier is 0 or unset', () => {
    expect(isZeroPriceProductPayload(buildProductPayload(makeValues({ retailPrice: 0, wholesalePrice: 0 })))).toBe(
      true,
    );
    expect(isZeroPriceProductPayload({ retailPrice: 0, wholesalePrice: 0 })).toBe(true);
    expect(isZeroPriceProductPayload({})).toBe(true);
  });

  it('does not flag a payload with any sale tier set', () => {
    expect(
      isZeroPriceProductPayload(buildProductPayload(makeValues({ retailPrice: 70, wholesalePrice: 0 }))),
    ).toBe(false);
    expect(isZeroPriceProductPayload({ retailPrice: 0, wholesalePrice: 0, creditPrice: 50 })).toBe(false);
    expect(isZeroPriceProductPayload({ retailPrice: 0, wholesalePrice: 0, halfWholesalePrice: 40 })).toBe(false);
  });

  it('does not flag raw materials (never sold, no selling tiers by design)', () => {
    expect(isZeroPriceProductPayload({ itemType: 'raw_material', retailPrice: 0, wholesalePrice: 0 })).toBe(false);
  });

  it('checks per fashion draft: one priced variant clears the flag', () => {
    expect(
      isZeroPriceProductPayload({
        retailPrice: 0,
        wholesalePrice: 0,
        fashionVariants: [{ retailPrice: 25 }, { retailPrice: 0 }],
      }),
    ).toBe(false);
    expect(
      isZeroPriceProductPayload({
        retailPrice: 0,
        wholesalePrice: 0,
        fashionVariants: [{ retailPrice: 0 }, {}],
      }),
    ).toBe(true);
  });

  it('the create mutation asks the confirm and sends the flag (source pin)', () => {
    const source = readFileSync(
      resolve(__dirname, './useCreateProductMutation.ts'),
      'utf8',
    );
    expect(source).toContain('isZeroPriceProductPayload(payload)');
    expect(source).toContain('systemConfirm');
    expect(source).toContain('confirmZeroPrice = true');
    expect(source).toContain(ZERO_PRICE_CONFIRM_DECLINED);
  });
});
