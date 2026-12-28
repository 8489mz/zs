import { sql } from '../../database/kysely';
import { AppError } from '../errors/app-error';

export interface LateDiscountTotals {
  amount: number;
  cashAmount: number;
  creditAmount: number;
  electronicAmount: number;
}

/**
 * INV-VAN-RETURN-CAP-NET-LATE-DISCOUNT: every return/cancel-side cap
 * reads the invoice NET of supervisor late discounts already granted
 * on it. The split amounts say WHICH leg the discount already
 * relieved. A minimal harness without the table reads zero (the
 * table has existed in production since migration 0390); any other
 * read failure THROWS — a swallowed error here silently reopens the
 * gross cap and refunds money the customer never paid (Claude PR94).
 */
export async function fetchLateDiscountTotals(q: any, tenantId: string, saleId: number): Promise<LateDiscountTotals> {
  const zero = { amount: 0, cashAmount: 0, creditAmount: 0, electronicAmount: 0 };
  // Minimal mock harnesses pass a plain object, not a Kysely
  // executor; production always passes a real Kysely/transaction.
  if (typeof q?.getExecutor !== 'function') return zero;
  const reg = await sql<{ tbl: string | null }>`select to_regclass('public.van_late_discounts')::text as tbl`.execute(
    q,
  );
  if (!reg.rows?.[0]?.tbl) return zero;
  const row = await q
    .selectFrom('van_late_discounts')
    .select([
      sql<number>`COALESCE(SUM(amount), 0)`.as('amount'),
      sql<number>`COALESCE(SUM(cash_amount), 0)`.as('cashAmount'),
      sql<number>`COALESCE(SUM(credit_amount), 0)`.as('creditAmount'),
      sql<number>`COALESCE(SUM(electronic_amount), 0)`.as('electronicAmount'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('sale_id', '=', Number(saleId))
    .executeTakeFirst();
  const totals = {
    amount: Number(row?.amount || 0),
    cashAmount: Number(row?.cashAmount || 0),
    creditAmount: Number(row?.creditAmount || 0),
    electronicAmount: Number(row?.electronicAmount || 0),
  };
  const legs = totals.cashAmount + totals.creditAmount + totals.electronicAmount;
  if (
    !Object.values(totals).every((value) => Number.isFinite(value) && value >= 0) ||
    Math.abs(legs - totals.amount) > 0.005
  ) {
    throw new AppError(
      'بيانات الخصم اللاحق على الفاتورة غير متسقة؛ راجع الخصم قبل إتمام العملية',
      'VAN_LATE_DISCOUNT_INCONSISTENT',
      409,
    );
  }
  return totals;
}

/** Net pricing factor for return lines: goods owed net of the late
 * discount over the stored line base (net + allocated tax). */
export function lateDiscountNetFactor(args: {
  sale: { total?: unknown; delivery_fee?: unknown; service_charge?: unknown; tip_amount?: unknown };
  lines: Array<{ line_total?: unknown; net_line_total?: unknown; allocated_tax?: unknown }>;
  lateAmount: number;
}): number {
  if (!(args.lateAmount > 0)) return 1;
  const sumBase = args.lines.reduce(
    (sum, line) =>
      sum +
      (line.net_line_total != null
        ? Number(line.net_line_total || 0) + Number(line.allocated_tax || 0)
        : Number(line.line_total || 0)),
    0,
  );
  const goodsNet =
    Number(args.sale.total || 0) -
    Number(args.sale.delivery_fee || 0) -
    Number(args.sale.service_charge || 0) -
    Number(args.sale.tip_amount || 0) -
    args.lateAmount;
  if (!(sumBase > 0)) return 1;
  return Math.max(0, goodsNet) / sumBase;
}

export function assertNoForfeitWithLateDiscount(lateAmount: number, requested: boolean): void {
  if (lateAmount > 0 && requested) {
    throw new AppError(
      'إلغاء خصم الفاتورة أو التسوية الودية غير متاح على فاتورة عليها خصم لاحق؛ المرتجع يُحسب صافي الخصم اللاحق',
      'FORFEIT_LATE_DISCOUNT_NOT_SUPPORTED',
      400,
    );
  }
}

export function assertReturnWithinLateCap(args: {
  sale: { total?: unknown; delivery_fee?: unknown; service_charge?: unknown; tip_amount?: unknown };
  lateAmount: number;
  priorReturnedTotal: number;
  currentTotal: number;
  round: (value: number) => number;
}): void {
  if (!(args.lateAmount > 0)) return;
  const goodsCap = args.round(
    Number(args.sale.total || 0) -
      Number(args.sale.delivery_fee || 0) -
      Number(args.sale.service_charge || 0) -
      Number(args.sale.tip_amount || 0) -
      args.lateAmount,
  );
  if (args.round(args.priorReturnedTotal + args.currentTotal) > goodsCap + 0.005) {
    throw new AppError(
      `إجمالي المرتجعات يتجاوز صافي الفاتورة بعد الخصم اللاحق (${goodsCap})`,
      'RETURN_EXCEEDS_NET_LATE_DISCOUNT_CAP',
      409,
    );
  }
}

/** Goods value the customer actually owed, net of fees/tip and of a
 * supervisor late discount — the cap every return path shares. */
export function lateDiscountGoodsCap(
  sale: { total?: unknown; delivery_fee?: unknown; service_charge?: unknown; tip_amount?: unknown },
  lateAmount: number,
  round: (value: number) => number,
): number {
  return round(
    Number(sale.total || 0) -
      Number(sale.delivery_fee || 0) -
      Number(sale.service_charge || 0) -
      Number(sale.tip_amount || 0) -
      lateAmount,
  );
}

/**
 * INV-VAN-RETURN-ROUNDING-EXACT-REMAINDER (Claude PR94 remaining
 * item 3): per-line rounding can make the return that closes an
 * invoice read a cent over its cap (three 1x10 lines, late discount
 * 10: each line scales to 6.67, together 20.01 against a 20 cap —
 * preview showed 20.01 and execution refused). The closing return
 * takes the EXACT remainder (cap minus prior returned goods) when
 * the difference is only rounding-sized; a larger difference is
 * never adjusted, so the cap is not widened and a materially
 * different agreed amount is respected. Returns the adjusted total.
 */
export function adjustClosingReturnTotal(args: {
  currentTotal: number;
  targetTotal: number;
  maxRoundingMinorUnits: number;
  round: (value: number) => number;
  minorUnit: number;
}): number {
  const current = args.round(args.currentTotal);
  const target = args.round(args.targetTotal);
  const diffMinorUnits = Math.round((target - current) / args.minorUnit);
  if (diffMinorUnits === 0) return current;
  if (Math.abs(diffMinorUnits) > args.maxRoundingMinorUnits) return current;
  return target;
}

export function adjustClosingReturnLines(
  lines: Array<{ qty: number; lineTotal: number; allocatedTax: number; unitTotal: number }>,
  args: {
    targetTotal: number;
    maxRoundingMinorUnits: number;
    round: (value: number) => number;
    minorUnit: number;
  },
): number {
  const current = args.round(lines.reduce((sum, line) => sum + Number(line.lineTotal || 0), 0));
  const adjusted = adjustClosingReturnTotal({ ...args, currentTotal: current });
  const diff = args.round(adjusted - current);
  if (diff === 0 || !lines.length) return current;
  const line = lines.reduce((largest, entry) => (entry.lineTotal > largest.lineTotal ? entry : largest), lines[0]);
  const oldLineTotal = Number(line.lineTotal || 0);
  const newLineTotal = args.round(oldLineTotal + diff);
  if (newLineTotal < 0) return current;
  if (Number(line.allocatedTax || 0) > 0 && oldLineTotal > 0) {
    const taxDiff = args.round(diff * (Number(line.allocatedTax) / oldLineTotal));
    line.allocatedTax = Math.min(newLineTotal, Math.max(0, args.round(Number(line.allocatedTax) + taxDiff)));
  }
  line.lineTotal = newLineTotal;
  line.unitTotal = line.qty > 0 ? args.round(newLineTotal / line.qty) : 0;
  return args.round(lines.reduce((sum, entry) => sum + Number(entry.lineTotal || 0), 0));
}

/**
 * Attribute a field return's total to its sale lines (proportional
 * to each item's client amount, so an exact-remainder total still
 * attributes in full), with the line's tax share — the office
 * return path needs prior field amounts/tax per line, not only
 * quantities, or a mixed sequential return prices the remainder
 * from zero history and dies against the cap.
 */
export function attributeFieldReturnAmounts(
  items: Array<{ productId?: unknown; qty?: unknown; unitPrice?: unknown; saleItemId?: unknown }>,
  totalAmount: number,
  saleLines: Array<{
    id?: unknown;
    product_id?: unknown;
    net_line_total?: unknown;
    line_total?: unknown;
    allocated_tax?: unknown;
  }>,
): Map<number, { qty: number; amount: number; tax: number }> {
  const byLine = new Map<number, { qty: number; amount: number; tax: number }>();
  const resolved: Array<{ line: (typeof saleLines)[number]; qty: number; clientAmount: number }> = [];
  for (const item of items || []) {
    const qty = Number(item.qty || 0);
    if (!(qty > 0)) continue;
    let line: (typeof saleLines)[number] | undefined;
    if (item.saleItemId != null && Number(item.saleItemId) > 0) {
      line = saleLines.find((entry) => Number(entry.id) === Number(item.saleItemId));
    } else {
      const candidates = saleLines.filter((entry) => Number(entry.product_id) === Number(item.productId));
      if (candidates.length === 1) line = candidates[0];
    }
    if (!line) continue;
    resolved.push({ line, qty, clientAmount: qty * Number(item.unitPrice || 0) });
  }
  const clientSum = resolved.reduce((sum, entry) => sum + entry.clientAmount, 0);
  const qtySum = resolved.reduce((sum, entry) => sum + entry.qty, 0);
  for (const entry of resolved) {
    const share = clientSum > 0 ? entry.clientAmount / clientSum : qtySum > 0 ? entry.qty / qtySum : 0;
    const amount = Number(totalAmount || 0) * share;
    const net = Number(entry.line.net_line_total ?? entry.line.line_total ?? 0);
    const tax = Number(entry.line.allocated_tax || 0);
    const taxShare = net + tax > 0 ? amount * (tax / (net + tax)) : 0;
    const saleItemId = Number(entry.line.id);
    const prior = byLine.get(saleItemId) || { qty: 0, amount: 0, tax: 0 };
    prior.qty += entry.qty;
    prior.amount += amount;
    prior.tax += taxShare;
    byLine.set(saleItemId, prior);
  }
  return byLine;
}

/**
 * Closing-invoice wrapper shared by the office return execution and
 * its relief preview: when this return closes the invoice, adjust
 * the lines to the exact remainder (rounding differences only).
 * Returns the adjusted total, or the current total unchanged.
 */
export function adjustClosingReturnLinesIfClosing(args: {
  lines: Array<{ qty: number; lineTotal: number; allocatedTax: number; unitTotal: number }>;
  saleItems: Array<{ id?: unknown; qty?: unknown }>;
  returnedQtyByLine: Map<number, number>;
  requestedQtyByLine: Map<number, number>;
  sale: { total?: unknown; delivery_fee?: unknown; service_charge?: unknown; tip_amount?: unknown };
  lateAmount: number;
  priorGoodsTotal: number;
  priorGoodsDocs: number;
  round: (value: number) => number;
  moneyDigits: 2 | 3;
}): number {
  const current = args.round(args.lines.reduce((sum, line) => sum + Number(line.lineTotal || 0), 0));
  if (!(args.lateAmount > 0)) return current;
  const closes = args.saleItems.every((line) => {
    const soldQty = Number(line.qty || 0);
    if (!(soldQty > 0)) return true;
    const returnedQty =
      (args.returnedQtyByLine.get(Number(line.id)) || 0) + (args.requestedQtyByLine.get(Number(line.id)) || 0);
    return returnedQty >= soldQty - 0.001;
  });
  if (!closes) return current;
  return adjustClosingReturnLines(args.lines, {
    targetTotal: Math.max(
      0,
      args.round(lateDiscountGoodsCap(args.sale, args.lateAmount, args.round) - args.priorGoodsTotal),
    ),
    // Drift accumulates per SALE line, not per requested line.
    maxRoundingMinorUnits: args.saleItems.length + args.priorGoodsDocs + 1,
    round: args.round,
    minorUnit: 1 / 10 ** args.moneyDigits,
  });
}
