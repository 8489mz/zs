/*
 * Cash van-trip sale paid display (read-side only).
 *
 * A cash sale on a van trip stores paid_amount = 0: the cash sits in
 * rep custody (Dr 1130, partner_type 'none') until trip settlement,
 * so the writer must not be "fixed" — the journal would unbalance.
 * Every read surface that shows paid / remaining for such a sale
 * (field customer statement, sales list, sale detail) therefore
 * applies this one rule instead of reading the stored column
 * verbatim: paid = total, remaining = 0. The stored paid_amount is
 * never rewritten. Everything else keeps its stored amounts: a
 * credit van sale still owes its total, a cash COD delivery with no
 * trip still owes its total (cash not yet collected), and a split
 * sale keeps its stored remainder.
 */
export interface CashVanSalePaidDisplay {
  paidAmount: number;
  remaining: number;
}

export function isCashVanTripSale(paymentType: unknown, vanTripId: unknown): boolean {
  return paymentType === 'cash' && vanTripId != null;
}

export function resolveCashVanSalePaidDisplay(input: {
  paymentType?: unknown;
  vanTripId?: unknown;
  total?: unknown;
  paidAmount?: unknown;
  remaining?: unknown;
}): CashVanSalePaidDisplay {
  const total = Number(input.total || 0);
  const storedPaid = Number(input.paidAmount || 0);
  if (isCashVanTripSale(input.paymentType, input.vanTripId)) {
    return { paidAmount: Math.max(storedPaid, total), remaining: 0 };
  }
  const remaining =
    input.remaining != null && Number.isFinite(Number(input.remaining))
      ? Number(input.remaining)
      : Math.max(0, total - storedPaid);
  return { paidAmount: storedPaid, remaining };
}
