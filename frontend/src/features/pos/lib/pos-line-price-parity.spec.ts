import { describe, expect, it } from 'vitest';
import { getProductPrice } from '@/features/pos/lib/pos-domain/pos-domain-pricing';
import type { PosPriceType } from '@/features/pos/types/pos.types';
import type { Product } from '@/types/domain';
import type { MoneyDigits } from '@/shared/utils/money';
// The same file is run through calculateAllowedSaleUnitPrice by the
// backend spec test/critical/pos-line-price-parity.spec.ts.
import cases from '../../../../../backend/test/fixtures/pos-line-price-cases.json';

describe('POS screen line price matches the server', () => {
  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases)('$name', (c) => {
    const product = {
      retailPrice: c.retail,
      wholesalePrice: c.wholesale,
      halfWholesalePrice: c.half,
      creditPrice: c.credit,
      offers: c.offers,
    } as unknown as Product;
    expect(
      getProductPrice(product, c.priceType as PosPriceType, c.qty, c.unitMultiplier, c.digits as MoneyDigits),
    ).toBe(c.expectedUnitPrice);
  });
});
