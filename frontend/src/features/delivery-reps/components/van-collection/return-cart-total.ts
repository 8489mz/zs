/**
 * INV-VAN-RETURN-ROUNDING-EXACT-REMAINDER (screen side): the return
 * form total is the exact amount the server will record, never
 * rounded-unit x qty (7 x 14.29 = 100.03 on a 100 invoice; 3 x 6.67
 * = 20.01 on a 20 net). Each cart line prices from its exact net
 * line total and the cumulative quantity — the same formula
 * submitFieldReturn uses — and a cart that closes the invoice
 * (every remaining quantity in the cart) shows the sale's exact
 * remainingReturnableAmount. Lines without exact data (older
 * payloads) fall back to qty x unitPrice.
 */
export interface ReturnCartTotalLine {
  qty: number;
  unitPrice: number;
  saleItemId?: number;
  soldQty?: number;
  alreadyReturnedQty?: number;
  remainingReturnableQty?: number;
  netLineTotal?: number;
}

export interface ReturnCartTotalSale {
  remainingReturnableAmount?: number;
  items: Array<{ saleItemId: number; remainingReturnableQty: number }>;
}

// Book 2dp, matching the server's recorded total and the form's
// display: sequential singles on a 20 net read 6.67 + 6.66 + 6.67.
const round2 = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

export function returnCartLineValue(line: ReturnCartTotalLine): number {
  const soldQty = Number(line.soldQty || 0);
  if (line.netLineTotal != null && soldQty > 0) {
    const priorQty = Number(line.alreadyReturnedQty || 0);
    const cumulative = round2(
      (Number(line.netLineTotal) * (priorQty + line.qty)) / soldQty,
    );
    const priorShare = round2((Number(line.netLineTotal) * priorQty) / soldQty);
    return round2(Math.max(0, cumulative - priorShare));
  }
  return round2(line.qty * line.unitPrice);
}

export function returnCartTotal(
  cart: ReturnCartTotalLine[],
  sale?: ReturnCartTotalSale | null,
): number {
  if (!cart.length) return 0;
  if (sale && sale.remainingReturnableAmount != null && sale.items.length) {
    const cartQtyBySaleItem = new Map<number, number>();
    for (const line of cart) {
      if (line.saleItemId == null) continue;
      cartQtyBySaleItem.set(
        line.saleItemId,
        (cartQtyBySaleItem.get(line.saleItemId) || 0) + line.qty,
      );
    }
    const closesInvoice = sale.items.every((item) => {
      if (!(item.remainingReturnableQty > 0)) return true;
      return (
        (cartQtyBySaleItem.get(item.saleItemId) || 0) >=
        item.remainingReturnableQty - 0.001
      );
    });
    if (closesInvoice) return round2(Number(sale.remainingReturnableAmount));
  }
  return round2(cart.reduce((sum, line) => sum + returnCartLineValue(line), 0));
}
