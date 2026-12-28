import { describe, expect, it } from "vitest";
import { returnCartLineValue, returnCartTotal } from "./return-cart-total";

/*
 * INV-VAN-RETURN-ROUNDING-EXACT-REMAINDER (screen): full qty is the
 * exact net line (7x15 discount 5 => 100, not 7 x 14.29 = 100.03;
 * 3x10 discount 10 => 20, not 3 x 6.67 = 20.01), sequential single
 * returns allocate the cent cumulatively, and a closing cart shows
 * the exact remaining amount.
 */
describe("return cart exact total", () => {
  it("full qty equals the exact net line", () => {
    expect(
      returnCartLineValue({
        qty: 7,
        unitPrice: 14.29,
        soldQty: 7,
        alreadyReturnedQty: 0,
        netLineTotal: 100,
      }),
    ).toBe(100);
    expect(
      returnCartLineValue({
        qty: 3,
        unitPrice: 6.67,
        soldQty: 3,
        alreadyReturnedQty: 0,
        netLineTotal: 20,
      }),
    ).toBe(20);
  });

  it("sequential singles allocate the cent cumulatively", () => {
    const line = { qty: 1, unitPrice: 6.67, soldQty: 3, netLineTotal: 20 };
    expect(returnCartLineValue({ ...line, alreadyReturnedQty: 0 })).toBe(6.67);
    expect(returnCartLineValue({ ...line, alreadyReturnedQty: 1 })).toBe(6.66);
    expect(returnCartLineValue({ ...line, alreadyReturnedQty: 2 })).toBe(6.67);
  });

  it("closing multi-line cart shows the exact remainder", () => {
    const cart = [10, 11, 12].map((saleItemId) => ({
      qty: 1,
      unitPrice: 6.67,
      saleItemId,
      soldQty: 1,
      alreadyReturnedQty: 0,
      netLineTotal: 6.67,
    }));
    const sale = {
      remainingReturnableAmount: 20,
      items: [10, 11, 12].map((saleItemId) => ({
        saleItemId,
        remainingReturnableQty: 1,
      })),
    };
    expect(returnCartTotal(cart, sale)).toBe(20);
    expect(returnCartTotal(cart.slice(0, 2), sale)).toBe(13.34);
  });

  it("falls back to qty x unit price without exact data", () => {
    expect(returnCartTotal([{ qty: 2, unitPrice: 30 }], null)).toBe(60);
  });
});
