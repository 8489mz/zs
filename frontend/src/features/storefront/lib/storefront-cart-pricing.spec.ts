import { describe, expect, it } from 'vitest';
import { calculateCartLinePricing } from './storefront-cart-pricing';
import type { StorefrontProduct } from '../types/storefront.types';
// The same file is run through the cashier and storefront engines by the
// backend spec test/critical/bogo-cashier-storefront-parity.spec.ts.
import cases from '../../../../../backend/test/fixtures/bogo-line-cases.json';

describe('storefront cart "buy X get Y" matches the server', () => {
  it.each(cases)('$name', (c) => {
    const product = {
      price: c.price,
      originalPrice: c.price,
      offerType: 'bogo',
      offerValue: c.value,
      bogoBuyQty: c.buyQty,
      bogoGetQty: c.getQty,
      bogoDiscountPercent: c.discountPercent ?? undefined,
    } as unknown as StorefrontProduct;
    const line = calculateCartLinePricing(product, c.qty, c.digits === 3 ? 'KWD' : 'EGP');
    expect(line.unitPrice).toBe(c.expectedUnitPrice);
    // The quote and the order price the line from the rounded unit price.
    expect(line.lineTotal).toBeCloseTo(c.expectedUnitPrice * c.qty, c.digits);
  });
});
