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
