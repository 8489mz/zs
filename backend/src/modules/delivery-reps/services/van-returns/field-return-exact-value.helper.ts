import { sql } from '../../../../database/kysely';
import { roundMoney, type MoneyDigits } from '../../../../common/utils/money-minor-units.engine';
import { adjustClosingReturnTotal, lateDiscountGoodsCap } from '../../../../common/utils/van-late-discount.helper';

/**
 * Exact effective net value of a whole sale line (unrounded): the
 * stored line base (net + allocated tax) scaled to the goods value
 * the customer actually owed (total - delivery/service/tip - late
 * discount). Single source for the screen unit, the submit/approve
 * price cap, and the exact cumulative line value below — the three
 * must never price the same line differently.
 */
export function effectiveSaleLineNetTotal(
  line: {
    qty?: unknown;
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    netLineTotal?: unknown;
    allocated_tax?: unknown;
    allocatedTax?: unknown;
  },
  sale: {
    total?: unknown;
    delivery_fee?: unknown;
    service_charge?: unknown;
    tip_amount?: unknown;
    lateDiscountAmount?: unknown;
  },
  allSaleLines: Array<{
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    netLineTotal?: unknown;
    allocated_tax?: unknown;
    allocatedTax?: unknown;
  }>,
): number {
  const baseFor = (row: (typeof allSaleLines)[number]) => {
    const net = row.net_line_total ?? row.netLineTotal;
    return net != null
      ? Number(net || 0) + Number(row.allocated_tax ?? row.allocatedTax ?? 0)
      : Number(row.line_total ?? row.lineTotal ?? 0);
  };
  const lineBase = baseFor(line);
  const sumBase = allSaleLines.reduce((sum, entry) => sum + baseFor(entry), 0);
  const goodsSaleTotal =
    Number(sale.total || 0) -
    Number(sale.delivery_fee || 0) -
    Number(sale.service_charge || 0) -
    Number(sale.tip_amount || 0) -
    Number(sale.lateDiscountAmount || 0);
  // Goods owed at or below zero (late discount covering the whole
  // invoice) scales the line to ZERO — never fall back to gross.
  const goodsOwed = Math.max(0, goodsSaleTotal);
  const effective = sumBase > 0 && Math.abs(goodsOwed - sumBase) > 0.005 ? lineBase * (goodsOwed / sumBase) : lineBase;
  return Math.max(0, effective);
}

/**
 * INV-VAN-RETURN-ROUNDING-EXACT-REMAINDER: the server computes a
 * field-return line value from the exact net line and the
 * CUMULATIVE quantity, never rounded-unit x qty — 7x15 with a 5
 * discount is exactly 100 (not 7 x 14.29 = 100.03, which died
 * REFUND_METHOD_MISMATCH against the 100 leg), 3x10 with a 10
 * discount is exactly 20 (not 3 x 6.67 = 20.01), and sequential
 * single returns allocate the cent cumulatively (6.67 + 6.66 +
 * 6.67 = 20). The theoretical prior share is subtracted, so a
 * prior return agreed below net never creates a catch-up.
 */
export function fieldReturnExactLineValue(args: {
  line: Parameters<typeof effectiveSaleLineNetTotal>[0];
  sale: Parameters<typeof effectiveSaleLineNetTotal>[1];
  allSaleLines: Parameters<typeof effectiveSaleLineNetTotal>[2];
  priorQty: number;
  requestedQty: number;
  moneyDigits: MoneyDigits;
}): number {
  const soldQty = Number(args.line.qty ?? 0);
  if (!(soldQty > 0) || !(args.requestedQty > 0)) return 0;
  const basis = effectiveSaleLineNetTotal(args.line, args.sale, args.allSaleLines);
  const cumulative = roundMoney((basis * (args.priorQty + args.requestedQty)) / soldQty, args.moneyDigits);
  const priorShare = roundMoney((basis * args.priorQty) / soldQty, args.moneyDigits);
  return roundMoney(Math.max(0, cumulative - priorShare), args.moneyDigits);
}

/**
 * Only a rounding difference is replaced by the exact line value:
 * a client amount within half a minor unit per unit of the exact
 * value is the screen's rounded-unit arithmetic and becomes exact;
 * a materially lower agreed amount is respected as sent. A price
 * above the rounded net unit by more than rounding is rejected by
 * the caller (isReturnPriceAboveNet) — the cap is not widened.
 */
export function resolveFieldReturnLineAmount(args: {
  clientAmount: number;
  exactAmount: number;
  requestedQty: number;
  moneyDigits: MoneyDigits;
}): { amount: number; adjusted: boolean } {
  const minorUnit = 1 / 10 ** args.moneyDigits;
  const roundingBand = args.requestedQty * (minorUnit / 2) + minorUnit / 2 + 1e-9;
  if (Math.abs(args.clientAmount - args.exactAmount) <= roundingBand) {
    return { amount: args.exactAmount, adjusted: Math.abs(args.clientAmount - args.exactAmount) > 1e-9 };
  }
  return { amount: roundMoney(args.clientAmount, args.moneyDigits), adjusted: false };
}

export function isReturnPriceAboveNet(unitPrice: number, netUnitRounded: number, moneyDigits: MoneyDigits): boolean {
  const minorUnit = 1 / 10 ** moneyDigits;
  return Number(unitPrice) > netUnitRounded + minorUnit / 2 + 1e-9;
}

/** Prior returned goods on a sale (field pending/approved + office
 * documents) — the exact-remainder basis for a closing return. */
export async function fetchPriorReturnedGoods(
  q: any,
  tenantId: string,
  saleId: number,
  excludeFieldReturnId?: number | null,
): Promise<{ amount: number; docs: number }> {
  let amount = 0;
  let docs = 0;
  const fieldRows = await q
    .selectFrom('van_field_returns')
    .select(['id', 'total_amount'])
    .where('tenant_id', '=', tenantId)
    .where('sale_id', '=', Number(saleId))
    .where(sql<boolean>`status in ('approved', 'pending_approval')`)
    .execute();
  for (const row of fieldRows || []) {
    if (excludeFieldReturnId != null && Number(row.id) === Number(excludeFieldReturnId)) continue;
    // Every prior document counts toward the rounding band, zero
    // totals included — the same count eligible sales, office
    // execution and preview use, so screen and server agree.
    docs += 1;
    if (Number(row.total_amount || 0) > 0) amount += Number(row.total_amount);
  }
  // Minimal mock harnesses pass a plain object without an executor
  // (same guard fetchLateDiscountTotals applies); production always
  // passes a real Kysely/transaction.
  const officeReg =
    typeof q?.getExecutor === 'function'
      ? await sql<{ tbl: string | null }>`select to_regclass('public.return_documents')::text as tbl`.execute(q)
      : { rows: [] as Array<{ tbl: string | null }> };
  if (officeReg.rows?.[0]?.tbl) {
    const officePrior = await q
      .selectFrom('return_documents')
      .select([sql<number>`COALESCE(SUM(total), 0)`.as('amount'), sql<number>`COUNT(*)`.as('docs')])
      .where('tenant_id', '=', tenantId)
      .where('return_type', '=', 'sale')
      .where('invoice_id', '=', Number(saleId))
      .executeTakeFirst();
    amount += Number(officePrior?.amount || 0);
    docs += Number(officePrior?.docs || 0);
  }
  return { amount, docs };
}

/**
 * The exact field-return total shared by submit and approval:
 * per-line exact cumulative values (rounding differences only,
 * materially lower agreed amounts respected), with the closing
 * return taking the exact remainder. `adjusted` says whether the
 * exact computation moved the client/recorded amount.
 */
export function computeFieldReturnExactTotal(args: {
  items: Array<{ qty?: unknown; unitPrice?: unknown }>;
  lineByItem: Map<any, any>;
  qtyBySaleItemId: Map<number, number>;
  saleLines: any[];
  saleForNetUnit: Parameters<typeof effectiveSaleLineNetTotal>[1];
  priorQtyBySaleItem: Map<number, number>;
  priorGoodsAmount: number;
  priorGoodsDocs: number;
  lateAmount: number;
  moneyDigits: MoneyDigits;
}): { total: number; adjusted: boolean } {
  const clientAmountBySaleItem = new Map<number, number>();
  for (const item of args.items) {
    const line = args.lineByItem.get(item);
    if (!line) continue;
    const saleItemId = Number(line.id);
    clientAmountBySaleItem.set(
      saleItemId,
      (clientAmountBySaleItem.get(saleItemId) || 0) + Number(item.qty || 0) * Number(item.unitPrice || 0),
    );
  }
  let total = 0;
  let adjusted = false;
  for (const [saleItemId, requestedQty] of args.qtyBySaleItemId) {
    const line = args.saleLines.find((sl: any) => Number(sl.id) === saleItemId);
    const exactAmount = fieldReturnExactLineValue({
      line,
      sale: args.saleForNetUnit,
      allSaleLines: args.saleLines,
      priorQty: args.priorQtyBySaleItem.get(saleItemId) || 0,
      requestedQty,
      moneyDigits: args.moneyDigits,
    });
    const resolved = resolveFieldReturnLineAmount({
      clientAmount: clientAmountBySaleItem.get(saleItemId) || 0,
      exactAmount,
      requestedQty,
      moneyDigits: args.moneyDigits,
    });
    total += resolved.amount;
    adjusted = adjusted || resolved.adjusted;
  }
  total = roundMoney(total, args.moneyDigits);
  const closesInvoice = args.saleLines.every((line: any) => {
    const soldQty = Number(line.qty || 0);
    if (!(soldQty > 0)) return true;
    const returnedQty =
      (args.priorQtyBySaleItem.get(Number(line.id)) || 0) + (args.qtyBySaleItemId.get(Number(line.id)) || 0);
    return returnedQty >= soldQty - 0.001;
  });
  if (closesInvoice) {
    const round = (value: number) => roundMoney(value, args.moneyDigits);
    const closingTotal = adjustClosingReturnTotal({
      currentTotal: total,
      targetTotal: Math.max(
        0,
        round(lateDiscountGoodsCap(args.saleForNetUnit, args.lateAmount, round) - args.priorGoodsAmount),
      ),
      maxRoundingMinorUnits: args.saleLines.length + args.priorGoodsDocs + 1,
      round,
      minorUnit: 1 / 10 ** args.moneyDigits,
    });
    if (closingTotal !== total) adjusted = true;
    total = closingTotal;
  }
  return { total, adjusted };
}
