import { describe, expect, it } from 'vitest';
import { computePosCartTotals } from '@/features/pos/lib/pos-cart-totals';
import type { PosItem } from '@/features/pos/types/pos.types';
import { roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
// The same file is run through computeInvoiceTotals by the backend spec
// test/critical/pos-invoice-totals-parity.spec.ts.
import cases from '../../../../../backend/test/fixtures/pos-invoice-totals-cases.json';

describe('POS screen invoice totals match the server', () => {
  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases)('$name', (c) => {
    const digits = c.digits as MoneyDigits;
    const totals = computePosCartTotals({
      cart: c.cart as unknown as PosItem[],
      discount: c.discount,
      deliveryFee: c.deliveryFee,
      tipAmount: c.tipAmount,
      orderType: c.orderType,
      paymentType: c.paymentType,
      bookDigits: digits,
      settings: {
        taxRate: c.taxRate,
        taxMode: c.taxMode,
        cashDiscountPercent: c.cashDiscountPercent,
        restaurantServiceChargeEnabled: c.serviceChargePercent > 0,
        restaurantServiceChargePercent: c.serviceChargePercent,
      },
    });
    // The values handed to the server must be the screen's own.
    expect(totals.netSubTotal).toBe(c.server.subtotal);
    expect(roundMoneyValue(totals.discountValue + (totals.systemCashDiscountAmount ?? 0), digits)).toBe(
      c.server.discount,
    );
    expect(totals.serviceCharge).toBe(c.server.serviceCharge);
    expect(totals.taxAmount).toBe(c.expectedTaxAmount);
    expect(totals.total).toBe(c.expectedTotal);
  });
});
