import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { roundMoney, type MoneyDigits } from '../../../accounting/engines/money-minor-units.engine';
import { ComputeAlreadyReturnedQtyBySaleItemSlice } from './compute-already-returned-qty.slice';
import { exactBaseQty } from '../../../../common/utils/unit-base-qty.util';
import { vanTierBasePrice } from '../van-field-sales/van-line-unit-price.helper';

/**
 * Computes the effective net unit price (including pro-rated invoice discount,
 * automatic system cash discount, and allocated VAT) for a sale line so that
 * returning full quantities of discounted or VAT-taxed sales matches sale.total.
 */
export function computeEffectiveSaleLineNetUnit(
  line: {
    qty?: unknown;
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    allocated_tax?: unknown;
  },
  sale: {
    total?: unknown;
    delivery_fee?: unknown;
    service_charge?: unknown;
    tip_amount?: unknown;
    // INV-VAN-RETURN-CAP-NET-LATE-DISCOUNT: a supervisor late discount
    // already gave part of this invoice back, so the returnable
    // value of every line is the invoice total NET of it — pricing
    // a partial return off the gross total would refund money the
    // customer never paid (100 invoice, 40 late discount, one of
    // two units back at 50 instead of the 30 actually paid).
    lateDiscountAmount?: unknown;
  },
  allSaleLines: Array<{
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    allocated_tax?: unknown;
  }>,
  moneyDigits: MoneyDigits,
): number {
  const soldQty = Number(line.qty ?? 0);
  if (!(soldQty > 0)) return 0;

  const baseFor = (row: {
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    allocated_tax?: unknown;
  }) =>
    row.net_line_total != null
      ? Number(row.net_line_total || 0) + Number(row.allocated_tax || 0)
      : Number(row.line_total ?? row.lineTotal ?? 0);

  const lineBase = baseFor(line);
  const sumBase = allSaleLines.reduce((sum, entry) => sum + baseFor(entry), 0);
  const goodsSaleTotal =
    Number(sale.total || 0) -
    Number(sale.delivery_fee || 0) -
    Number(sale.service_charge || 0) -
    Number(sale.tip_amount || 0) -
    Number(sale.lateDiscountAmount || 0);

  const effectiveLineTotal =
    goodsSaleTotal > 0 && sumBase > 0 && Math.abs(goodsSaleTotal - sumBase) > 0.005
      ? lineBase * (goodsSaleTotal / sumBase)
      : lineBase;

  return roundMoney(Math.max(0, effectiveLineTotal) / soldQty, moneyDigits);
}

/**
 * Package 2 slice A shared guards (P0-04/P0-05/P0-06/P1-01/P1-37):
 * the field-return submit/approve slices and the damaged-swap
 * submit/approve slices all resolve lines, damaged locations, and
 * trip custody through these helpers so the rules cannot drift
 * between entry points.
 */
export const DAMAGED_RETURN_REASONS = ['damaged', 'expired', 'manufacturing_defect'] as const;

export function isDamagedReturnReason(reason: unknown): boolean {
  return (DAMAGED_RETURN_REASONS as readonly string[]).includes(String(reason || ''));
}

export interface LateDiscountTotals {
  amount: number;
  cashAmount: number;
  creditAmount: number;
  electronicAmount: number;
}

/**
 * INV-VAN-RETURN-CAP-NET-LATE-DISCOUNT: every return-side cap reads the
 * invoice NET of supervisor late discounts already granted on it.
 * The 100/40 case Claude proved: invoice 100, late discount 40,
 * then a full return refunded another 100 — 140 out on a 100 sale.
 * The split amounts say WHICH leg the discount already relieved,
 * so the cash leg shrinks by cash_amount, the credit leg by
 * credit_amount, and the unified invoice cap by the whole amount.
 * A minimal harness without the table reads zero (the table has
 * existed in production since migration 0390).
 */
export async function fetchLateDiscountTotals(q: any, tenantId: string, saleId: number): Promise<LateDiscountTotals> {
  const zero = { amount: 0, cashAmount: 0, creditAmount: 0, electronicAmount: 0 };
  try {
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
    return {
      amount: Number(row?.amount || 0),
      cashAmount: Number(row?.cashAmount || 0),
      creditAmount: Number(row?.creditAmount || 0),
      electronicAmount: Number(row?.electronicAmount || 0),
    };
  } catch {
    return zero;
  }
}

/**
 * P0-06: a damaged / expired / manufacturing-defect unit must NEVER
 * land back in sellable van stock. Resolution order: an ACTIVE
 * damaged location on the van location's branch first, then any
 * active damaged location (central/warehouse) by id. Returns null
 * when the tenant has no active damaged location at all — callers
 * fail closed with a clear 400 instead of falling back to sellable.
 */
export async function resolveDamagedLocationId(
  q: any,
  tenantId: string,
  vanBranchId: number | null,
  excludeLocationId?: number | null,
): Promise<number | null> {
  let query = q
    .selectFrom('stock_locations')
    .select(['id', 'branch_id'])
    .where('tenant_id', '=', tenantId)
    .where('location_type', '=', 'damaged')
    .where(sql<boolean>`coalesce(is_active, true) = true`);
  if (excludeLocationId != null && Number(excludeLocationId) > 0) {
    query = query.where('id', '!=', Number(excludeLocationId));
  }
  const rows = await query.orderBy('id', 'asc').execute();
  if (!rows.length) return null;
  if (vanBranchId != null) {
    const branchMatch = rows.find((row: any) => Number(row.branch_id || 0) === Number(vanBranchId));
    if (branchMatch) return Number(branchMatch.id);
  }
  return Number(rows[0].id);
}

export async function requireDamagedLocationId(
  q: any,
  tenantId: string,
  vanBranchId: number | null,
  excludeLocationId?: number | null,
): Promise<number> {
  const locationId = await resolveDamagedLocationId(q, tenantId, vanBranchId, excludeLocationId);
  if (locationId == null) {
    throw new AppError(
      'لا يوجد موقع تالف مفعّل لهذا النشاط — سجّل موقع مخزون تالف (على فرع الفان أو مركزياً) قبل إتمام العملية حتى لا يعود التالف مخزوناً قابلاً للبيع',
      'DAMAGED_LOCATION_REQUIRED',
      400,
    );
  }
  return locationId;
}

/**
 * P0-04/P0-05: resolve every requested return item to its original
 * sale line and AGGREGATE the requested quantity per sale line
 * before any remaining-quantity check, so repeating the same line
 * inside one request cannot exceed the sold quantity. A supplied
 * saleItemId must exist on the sale AND its product_id must equal
 * the requested productId (400 on mismatch — restock/COGS always
 * use the line's own product). Without saleItemId the product must
 * appear on exactly one sale line, mirroring the ordinary
 * /returns rule (SALE_ITEM_ID_REQUIRED when ambiguous).
 */
export function aggregateFieldReturnLines(
  items: Array<{ productId: number; qty: number; saleItemId?: number | null }>,
  saleLines: any[],
): { lineByItem: Map<any, any>; qtyBySaleItemId: Map<number, number> } {
  const lineByItem = new Map<any, any>();
  const qtyBySaleItemId = new Map<number, number>();
  for (const item of items) {
    const productId = Number(item.productId);
    let line: any;
    if (item.saleItemId != null && Number(item.saleItemId) > 0) {
      line = saleLines.find((sl: any) => Number(sl.id) === Number(item.saleItemId));
      if (!line) {
        throw new AppError(
          `سطر الفاتورة #${Number(item.saleItemId)} غير موجود في الفاتورة الأصلية`,
          'ITEM_NOT_IN_SALE',
          400,
        );
      }
      if (Number(line.product_id) !== productId) {
        throw new AppError(
          `الصنف المرسل (#${productId}) لا يطابق صنف سطر الفاتورة #${Number(line.id)} (الصنف الفعلي #${Number(line.product_id)}) — لا يمكن رد صنف مختلف على سطر فاتورة`,
          'RETURN_ITEM_PRODUCT_MISMATCH',
          400,
        );
      }
    } else {
      const candidates = saleLines.filter((sl: any) => Number(sl.product_id) === productId);
      if (!candidates.length) {
        throw new AppError(`الصنف #${productId} لم يتم العثور عليه في الفاتورة الأصلية`, 'ITEM_NOT_IN_SALE', 400);
      }
      if (candidates.length > 1) {
        throw new AppError('حدد سطر الفاتورة الأصلي للصنف المتكرر', 'SALE_ITEM_ID_REQUIRED', 400);
      }
      line = candidates[0];
    }
    lineByItem.set(item, line);
    qtyBySaleItemId.set(Number(line.id), (qtyBySaleItemId.get(Number(line.id)) || 0) + Number(item.qty || 0));
  }
  return { lineByItem, qtyBySaleItemId };
}

/**
 * P1-01/P1-37: the cash actually available in the rep's trip
 * custody. trip.cash_collected is ALREADY net of approved cash
 * refunds (approval decrements it while cash_refunds increments),
 * so availability subtracts only the recorded trip expenses —
 * cash_refunds must NOT be subtracted a second time. This is the
 * same expected-cash basis settlement uses
 * (cash_collected - expenses).
 */
export async function tripAvailableCash(
  q: any,
  tenantId: string,
  tripId: number,
  cashCollected: unknown,
  moneyDigits: MoneyDigits,
): Promise<{ available: number; expenses: number }> {
  let expenses = 0;
  try {
    const reg = await sql<{ tbl: string | null }>`select to_regclass('public.van_trip_expenses')::text as tbl`.execute(
      q,
    );
    if (reg.rows?.[0]?.tbl) {
      const row = await q
        .selectFrom('van_trip_expenses')
        .select(sql<number>`cast(coalesce(sum(amount), 0) as numeric)`.as('total'))
        .where('trip_id', '=', Number(tripId))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      expenses = roundMoney(Number(row?.total || 0), moneyDigits);
    }
  } catch {
    expenses = 0;
  }
  return {
    available: roundMoney(Number(cashCollected || 0) - expenses, moneyDigits),
    expenses,
  };
}

/**
 * P1-02 damaged-swap linkage: a swap must name its customer AND
 * the original sale. Validates, inside the caller's transaction:
 * the customer exists in this tenant, the sale exists in this
 * tenant and belongs to that customer and is posted, the damaged
 * product actually appears on the sale lines, and the damaged
 * quantity (pieces) does not exceed the sold pieces minus prior
 * pending/approved swaps AND minus pieces already returned against
 * the same sale + product (approved/pending field returns and
 * standard /returns sale documents, converted from sale units to
 * pieces by each line's unit_multiplier; rejected returns never
 * count). A piece the customer already gave back cannot also be
 * swapped as damaged. Swap-then-return stays allowed: the return
 * path does not subtract swaps, only this direction is closed.
 * Returns the frozen per-piece cost of the damaged unit from the
 * sale lines (cost_price is per sale unit; divided by each line's
 * unit_multiplier, value-weighted across lines) — the basis the
 * quarantine journal books (P1-03).
 */
export async function validateDamagedSwapLinkage(
  q: any,
  tenantId: string,
  params: {
    customerId: number;
    saleId: number;
    damagedProductId: number;
    damagedQty: number;
    excludeSwapId?: number | null;
  },
): Promise<{ soldPieces: number; priorSwapQty: number; returnedPieces: number; frozenUnitCostPerPiece: number }> {
  const customer = await q
    .selectFrom('customers')
    .select(['id'])
    .where('id', '=', Number(params.customerId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!customer) throw new AppError('العميل غير موجود', 'CUSTOMER_NOT_FOUND', 404);

  const sale = await q
    .selectFrom('sales')
    .select(['id', 'customer_id', 'status'])
    .where('id', '=', Number(params.saleId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!sale) throw new AppError('الفاتورة الأصلية غير موجودة', 'SALE_NOT_FOUND', 404);
  if (Number(sale.customer_id) !== Number(params.customerId)) {
    throw new AppError('الفاتورة المحددة لا تخص هذا العميل', 'SWAP_SALE_CUSTOMER_MISMATCH', 400);
  }
  if (sale.status !== 'posted') {
    throw new AppError('الفاتورة الأصلية غير مرحّلة أو تم إلغاؤها', 'SWAP_SALE_NOT_POSTED', 400);
  }

  const lines = await q
    .selectFrom('sale_items')
    .select(['id', 'product_id', 'qty', 'unit_multiplier', 'cost_price'])
    .where('sale_id', '=', Number(params.saleId))
    .where('tenant_id', '=', tenantId)
    .where('product_id', '=', Number(params.damagedProductId))
    .execute();
  if (!lines.length) {
    throw new AppError(
      `الصنف التالف #${Number(params.damagedProductId)} لم يتم العثور عليه في الفاتورة الأصلية`,
      'SWAP_PRODUCT_NOT_ON_SALE',
      400,
    );
  }
  let soldPieces = 0;
  let frozenValue = 0;
  for (const line of lines) {
    const rawMultiplier = Number(line.unit_multiplier ?? 1);
    const multiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 1;
    const pieces = exactBaseQty(Number(line.qty || 0), multiplier);
    if (line.cost_price == null || !Number.isFinite(Number(line.cost_price)) || Number(line.cost_price) < 0) {
      throw new AppError(
        'تكلفة الصنف التالف المجمّدة في الفاتورة الأصلية غير صالحة — لا يمكن تسجيل الاستبدال بدون تكلفة موثقة',
        'SWAP_FROZEN_COST_INVALID',
        400,
      );
    }
    soldPieces += pieces;
    frozenValue += Number(line.qty || 0) * Number(line.cost_price);
  }
  soldPieces = Number(soldPieces.toFixed(3));

  const priorRows = await q
    .selectFrom('van_damaged_swaps')
    .select(['id', 'damaged_qty'])
    .where('sale_id', '=', Number(params.saleId))
    .where('tenant_id', '=', tenantId)
    .where('damaged_product_id', '=', Number(params.damagedProductId))
    .where(sql<boolean>`status in ('approved', 'pending_approval')`)
    .execute();
  let priorSwapQty = 0;
  for (const row of priorRows) {
    if (params.excludeSwapId != null && Number(row.id) === Number(params.excludeSwapId)) continue;
    priorSwapQty += Number(row.damaged_qty || 0);
  }
  priorSwapQty = Number(priorSwapQty.toFixed(3));

  // Already-returned pieces, through the same computation the
  // return paths use (it returns SALE units per sale line, field
  // returns + /returns documents), on this transaction handle,
  // converted to pieces by each damaged line's unit_multiplier.
  const returnedBySaleItem = await new ComputeAlreadyReturnedQtyBySaleItemSlice(q).computeAlreadyReturnedQtyBySaleItem(
    tenantId,
    [Number(params.saleId)],
  );
  let returnedPieces = 0;
  for (const line of lines) {
    const rawMultiplier = Number(line.unit_multiplier ?? 1);
    const multiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 1;
    returnedPieces += exactBaseQty(returnedBySaleItem.get(Number(line.id)) || 0, multiplier);
  }
  returnedPieces = Number(returnedPieces.toFixed(3));

  const remaining = Number((soldPieces - priorSwapQty - returnedPieces).toFixed(3));
  if (Number(params.damagedQty) > remaining + 0.001) {
    throw new AppError(
      `كمية التالف المطلوب استبدالها (${params.damagedQty}) تتجاوز المتبقي من الفاتورة الأصلية (${Math.max(0, remaining)}) — بيع ${soldPieces}، مستبدل سابقاً ${priorSwapQty}، مرتجع سابقاً ${returnedPieces}`,
      'SWAP_QTY_EXCEEDS_SOLD',
      400,
    );
  }

  return {
    soldPieces,
    priorSwapQty,
    returnedPieces,
    frozenUnitCostPerPiece: soldPieces > 0 ? Number((frozenValue / soldPieces).toFixed(6)) : 0,
  };
}

/**
 * INV-VAN-DAMAGED-SWAP-CUSTOMER-PRICE: the swap price difference is
 * priced at what THIS customer actually paid, never at today's
 * retail list. Claude's case: wholesale customer paid 10, retail is
 * 50 — a same-product swap priced both sides at retail 50 and any
 * quantity/product change invented a difference on money that never
 * moved. The damaged side is the sale lines' effective net unit
 * (line + invoice discounts and late discounts already netted,
 * divided by the line multiplier to a per-piece price, value
 * weighted across lines). The replacement side is the same price
 * when it is the same product, else the customer's own tier price
 * (wholesale / half-wholesale / credit / retail — the exact
 * vanTierBasePrice the sale writer charges that customer type),
 * falling back to the damaged price when the tier price is unset
 * so an unpriced replacement never invents a charge.
 */
export async function resolveDamagedSwapPrices(
  q: any,
  tenantId: string,
  params: {
    saleId: number;
    customerId: number;
    damagedProductId: number;
    replacementProductId: number;
    replacementProd: {
      retail_price?: unknown;
      wholesale_price?: unknown;
      half_wholesale_price?: unknown;
      credit_price?: unknown;
    };
    damagedProd?: {
      retail_price?: unknown;
      wholesale_price?: unknown;
      half_wholesale_price?: unknown;
      credit_price?: unknown;
    };
    moneyDigits: MoneyDigits;
  },
): Promise<{ damagedUnitPrice: number; replacementUnitPrice: number }> {
  // selectAll: minimal harnesses carry a narrow sales table, and a
  // named missing column would abort the caller's transaction.
  const sale = await q
    .selectFrom('sales')
    .selectAll()
    .where('id', '=', Number(params.saleId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const lines = await q
    .selectFrom('sale_items')
    .selectAll()
    .where('sale_id', '=', Number(params.saleId))
    .where('tenant_id', '=', tenantId)
    .execute();
  const late = await fetchLateDiscountTotals(q, tenantId, Number(params.saleId));
  const saleForNet = { ...(sale || {}), lateDiscountAmount: late.amount };
  let weightedValue = 0;
  let weightedPieces = 0;
  for (const line of lines || []) {
    if (Number(line.product_id) !== Number(params.damagedProductId)) continue;
    const qty = Number(line.qty || 0);
    if (!(qty > 0)) continue;
    const rawMult = Number(line.unit_multiplier ?? 1);
    const mult = Number.isFinite(rawMult) && rawMult > 0 ? rawMult : 1;
    const netUnit = computeEffectiveSaleLineNetUnit(line, saleForNet, lines, params.moneyDigits);
    weightedValue += netUnit * qty;
    weightedPieces += exactBaseQty(qty, mult);
  }
  let damagedUnitPrice = weightedPieces > 0 ? Number((weightedValue / weightedPieces).toFixed(6)) : 0;
  if (Number(params.replacementProductId) === Number(params.damagedProductId)) {
    return { damagedUnitPrice, replacementUnitPrice: damagedUnitPrice };
  }
  const customer = await q
    .selectFrom('customers')
    .selectAll()
    .where('id', '=', Number(params.customerId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const paymentType = String(sale?.payment_type || '').toLowerCase();
  const isCredit = paymentType === 'credit' || paymentType === 'split';
  // Legacy/minimal sale lines without stored pricing derive 0; the
  // customer's tier price for the damaged product is the honest
  // fallback (never retail for a wholesale customer).
  if (!(damagedUnitPrice > 0) && params.damagedProd) {
    damagedUnitPrice = vanTierBasePrice(
      params.damagedProd,
      customer?.customer_type ? String(customer.customer_type) : null,
      isCredit,
    );
  }
  if (Number(params.replacementProductId) === Number(params.damagedProductId)) {
    return { damagedUnitPrice, replacementUnitPrice: damagedUnitPrice };
  }
  const tierPrice = vanTierBasePrice(
    params.replacementProd,
    customer?.customer_type ? String(customer.customer_type) : null,
    isCredit,
  );
  return {
    damagedUnitPrice,
    replacementUnitPrice: tierPrice > 0 ? tierPrice : damagedUnitPrice,
  };
}

export class RefundLegsClusterSlice {
  constructor() {}

  /**
   * Refund-leg resolution for van field returns (INV-VAN-RETURN-METHOD-MATCH).
   *
   * A refund must match the original sale's payment legs: the cash leg
   * is the money that actually sits in the rep's custody (the 1130
   * 'none' pool), the credit leg is the customer's receivable. The
   * legs derive from the sale row exactly the way postSale splits the
   * receivable — cash sales hold the whole total in custody, credit
   * sales hold it all as receivable, card/InstaPay/Vodafone Cash
   * settled straight to the bank (no leg at all: a field return
   * cannot reverse a bank settlement), and a split sale's credit leg
   * is its customer_ledger sale_credit row with the remainder in
   * cash. Prior approved + pending returns on the same sale consume
   * their recorded leg, so each leg refunds only up to what it paid.
   * Anything that cannot be derived fails closed with
   * REFUND_SALE_LEGS_UNVERIFIABLE — never guessed, never clamped.
   */
  async resolveSaleRefundLegs(
    q: any,
    tenantId: string,
    sale: {
      id: number;
      payment_type?: string | null;
      total?: unknown;
      paid_amount?: unknown;
      store_credit_used?: unknown;
      customer_id?: number | null;
    },
    moneyDigits: MoneyDigits,
    opts: {
      excludeReturnId?: number | null;
      priorReturns?: Array<{ id?: unknown; refund_method?: string | null; total_amount?: unknown }> | null;
    } = {},
  ): Promise<{ paymentMethod: string; cashRemaining: number; creditRemaining: number; totalRemaining: number }> {
    const paymentMethod = String(sale.payment_type || '').trim();
    const knownMethods = ['cash', 'credit', 'card', 'split', 'instapay', 'vodafone_cash'];
    if (!knownMethods.includes(paymentMethod)) {
      throw new AppError(
        `تعذّرت مطابقة طريقة رد المرتجع مع الفاتورة الأصلية — طريقة دفع الفاتورة غير معروفة (${paymentMethod || 'غير مسجلة'})`,
        'REFUND_SALE_LEGS_UNVERIFIABLE',
        400,
      );
    }
    const saleTotal = roundMoney(Number(sale.total || 0), moneyDigits);
    const paidAmount = roundMoney(Number(sale.paid_amount || 0), moneyDigits);
    const storeCreditUsed = roundMoney(Number(sale.store_credit_used || 0), moneyDigits);
    // The receivable is the unpaid remainder — the same basis postSale
    // splits into rep-cash custody and customer receivable.
    const receivable = Math.max(0, roundMoney(saleTotal - paidAmount - storeCreditUsed, moneyDigits));

    let prior = opts.priorReturns ?? null;
    if (!prior) {
      prior = await q
        .selectFrom('van_field_returns')
        .select(['id', 'refund_method', 'total_amount'])
        .where('sale_id', '=', Number(sale.id))
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`status in ('approved', 'pending_approval')`)
        .execute();
    }
    let priorCash = 0;
    let priorCredit = 0;
    // P0-07: every prior refund also consumes the invoice's total
    // refundable cap (net invoice total minus all prior refunds),
    // whatever tender it used — a store-credit or card refund must
    // shrink what a later field return may pay out in cash.
    let priorTotalAll = 0;
    for (const row of prior || []) {
      if (opts.excludeReturnId != null && Number(row.id) === Number(opts.excludeReturnId)) continue;
      const amount = roundMoney(Number(row.total_amount || 0), moneyDigits);
      priorTotalAll += amount;
      const method = String(row.refund_method || '').trim();
      if (method === 'cash') priorCash += amount;
      else if (method === 'credit') priorCredit += amount;
      else if (method === 'account') {
        // INV-VAN-RETURN-ACCOUNT-CREDIT: an account return settles
        // against customer debt / store credit, never against the
        // cash or credit leg the sale paid — it consumes only the
        // unified invoice cap (priorTotalAll above). Counting it
        // against both legs (the old else branch) shrank a later
        // legitimate cash/credit refund on the same invoice.
      } else {
        // A prior return with no recorded method cannot be attributed
        // to a leg: fail closed and count it against BOTH legs, so no
        // leg can be refunded twice through an unattributed record.
        // (submitFieldReturn always records the method, so this only
        // fires on malformed legacy rows.)
        priorCash += amount;
        priorCredit += amount;
      }
    }
    priorCash = roundMoney(priorCash, moneyDigits);
    priorCredit = roundMoney(priorCredit, moneyDigits);

    // Also subtract prior standard /returns documents on this same sale so a customer
    // cannot refund the same leg through both /returns and van field returns.
    // P0-07: consumption reads the document's refund_allocations
    // tender split when present (mixed cash/card/store_credit/
    // receivable), exactly the way the ordinary sale return reads
    // its own history — a 'mixed' document previously consumed
    // NEITHER leg here, so its cash share could be refunded twice.
    try {
      const rdReg = await sql<{
        tbl: string | null;
      }>`select to_regclass('public.return_documents')::text as tbl`.execute(q);
      if (rdReg.rows?.[0]?.tbl) {
        const priorStdReturns = await q
          .selectFrom('return_documents')
          .selectAll()
          .where('return_type', '=', 'sale')
          .where('invoice_id', '=', Number(sale.id))
          .where('tenant_id', '=', tenantId)
          .execute();
        for (const sr of priorStdReturns || []) {
          const docTotal = roundMoney(Number(sr.total || 0), moneyDigits);
          let allocations: Array<{ tender: string; amount: number }> | null = null;
          if (sr.refund_allocations != null) {
            const parsed: unknown =
              typeof sr.refund_allocations === 'string' ? JSON.parse(sr.refund_allocations) : sr.refund_allocations;
            if (Array.isArray(parsed)) {
              allocations = parsed
                .filter((entry: any) => entry && Number.isFinite(Number(entry.amount)))
                .map((entry: any) => ({ tender: String(entry.tender || '').trim(), amount: Number(entry.amount) }));
            }
          }
          if (allocations && allocations.length) {
            let allocatedSum = 0;
            for (const entry of allocations) {
              const amt = roundMoney(entry.amount, moneyDigits);
              allocatedSum += amt;
              if (entry.tender === 'cash') priorCash = roundMoney(priorCash + amt, moneyDigits);
              else if (entry.tender === 'receivable' || entry.tender === 'store_credit') {
                priorCredit = roundMoney(priorCredit + amt, moneyDigits);
              }
              // 'card' consumes only the total cap below: the money
              // settled to the bank and no field leg may re-pay it.
            }
            priorTotalAll += Math.max(docTotal, roundMoney(allocatedSum, moneyDigits));
          } else {
            priorTotalAll += docTotal;
            const rm = String(sr.refund_method || '').trim();
            if (String(sr.settlement_mode || '').trim() === 'store_credit' || rm === 'store_credit') {
              priorCredit = roundMoney(priorCredit + docTotal, moneyDigits);
            } else if (rm === 'cash') priorCash = roundMoney(priorCash + docTotal, moneyDigits);
            else if (rm === 'receivable' || rm === 'credit')
              priorCredit = roundMoney(priorCredit + docTotal, moneyDigits);
            else {
              // 'mixed' with no readable allocation split (or an
              // unknown method): fail closed against BOTH legs.
              priorCash = roundMoney(priorCash + docTotal, moneyDigits);
              priorCredit = roundMoney(priorCredit + docTotal, moneyDigits);
            }
          }
        }
      }
    } catch {
      // Minimal test schema without return_documents — skip cross-return check
    }
    priorTotalAll = roundMoney(priorTotalAll, moneyDigits);

    let cashLeg = 0;
    let creditLeg = 0;
    if (paymentMethod === 'cash') {
      if (paidAmount > 0) {
        // POS cash sales record paid_amount = total (leaving receivable = 0).
        // Derive the actual cash leg from sale_payments when present so POS cash
        // invoices are refundable in cash, while POS card/instapay sales remain 0.
        let cashPaidFromRows: number | null = null;
        try {
          const spReg = await sql<{
            tbl: string | null;
          }>`select to_regclass('public.sale_payments')::text as tbl`.execute(q);
          if (spReg.rows?.[0]?.tbl) {
            const payRows = await q
              .selectFrom('sale_payments')
              .select(['payment_channel', 'amount'])
              .where('sale_id', '=', Number(sale.id))
              .where('tenant_id', '=', tenantId)
              .execute();
            if (Array.isArray(payRows) && payRows.length > 0) {
              cashPaidFromRows = roundMoney(
                payRows
                  .filter((p: any) => String(p.payment_channel || 'cash').trim() === 'cash')
                  .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0),
                moneyDigits,
              );
            }
          }
        } catch {
          cashPaidFromRows = null;
        }
        const netSaleTotal = Math.max(0, roundMoney(saleTotal - storeCreditUsed, moneyDigits));
        if (cashPaidFromRows !== null) {
          // P0-07: the cash leg is the cash ACTUALLY paid, nothing
          // more. The old `cashPaidFromRows + receivable` added the
          // unpaid remainder back in, so a partially-paid cash sale
          // could refund cash that was never collected — the same
          // cap the ordinary /returns path applies (net paid minus
          // prior cash refunds).
          cashLeg = Math.min(netSaleTotal, cashPaidFromRows);
        } else {
          const rawChannel = String(
            (sale as unknown as { payment_channel?: string | null }).payment_channel || '',
          ).trim();
          const isElectronicChannel = ['card', 'instapay', 'wallet', 'vodafone_cash'].includes(rawChannel);
          cashLeg = isElectronicChannel ? 0 : netSaleTotal;
        }
      } else {
        // Historical van cash sale with paid_amount = 0: the cash
        // sits in the rep's custody by construction, so the whole
        // receivable-shaped remainder is the cash leg. The total
        // cap below still bounds the refund at the invoice net
        // total minus every prior refund.
        cashLeg = receivable;
      }
    } else if (paymentMethod === 'credit') {
      creditLeg = receivable;
    } else if (paymentMethod === 'split') {
      // The credit leg of a split sale is the customer_ledger
      // sale_credit row — the same source postSale uses to split the
      // receivable into rep-cash custody and customer receivable.
      const creditRow = await q
        .selectFrom('customer_ledger')
        .select(['amount'])
        .where('reference_type', '=', 'sale')
        .where('reference_id', '=', Number(sale.id))
        .where('entry_type', '=', 'sale_credit')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!creditRow && sale.customer_id == null) {
        throw new AppError(
          'تعذّرت مطابقة طريقة رد المرتجع مع الفاتورة الأصلية — فاتورة مجزأة بدون عميل ولا قيد ائتمان مسجل، فلا يمكن تحديد الجزء النقدي من الجزء الآجل',
          'REFUND_SALE_LEGS_UNVERIFIABLE',
          400,
        );
      }
      creditLeg = Math.min(receivable, Math.max(0, roundMoney(Number(creditRow?.amount || 0), moneyDigits)));
      cashLeg = Math.max(0, roundMoney(receivable - creditLeg, moneyDigits));
    }
    // card / instapay / vodafone_cash: settled straight to the bank —
    // no cash leg, no credit leg; a field return cannot reverse them.

    // INV-VAN-RETURN-CAP-NET-LATE-DISCOUNT: a late discount already
    // relieved its leg (cash custody / customer debt / electronic
    // owed-back), so each leg refunds only what is left of it and
    // the unified cap is the invoice total net of the whole grant.
    // 100 invoice + 40 cash late discount => cash leg and cap 60,
    // at BOTH register (submit) and approve, cash/credit/account.
    const late = await fetchLateDiscountTotals(q, tenantId, Number(sale.id));
    const lateCash = roundMoney(late.cashAmount, moneyDigits);
    const lateCredit = roundMoney(late.creditAmount, moneyDigits);
    const lateTotal = roundMoney(late.amount, moneyDigits);

    return {
      paymentMethod,
      cashRemaining: Math.max(0, roundMoney(cashLeg - lateCash - priorCash, moneyDigits)),
      creditRemaining: Math.max(0, roundMoney(creditLeg - lateCredit - priorCredit, moneyDigits)),
      // P0-07 unified cap: no refund of any method may exceed the
      // invoice net total minus ALL prior refunds (field + ordinary,
      // every tender) and minus late discounts already granted.
      totalRemaining: Math.max(0, roundMoney(saleTotal - lateTotal - priorTotalAll, moneyDigits)),
    };
  }

  /**
   * Refuses a refund whose requested method is not covered by the
   * matching leg of the original sale (INV-VAN-RETURN-METHOD-MATCH):
   * never cash for a credit sale, never credit for a cash sale, and
   * each leg only up to what that leg paid. The refusal names the
   * sale's payment method and both remaining legs.
   */
  assertRefundMethodCoveredByLegs(
    legs: { paymentMethod: string; cashRemaining: number; creditRemaining: number; totalRemaining?: number },
    refundMethod: 'credit' | 'cash' | 'account',
    totalAmount: number,
    moneyDigits: MoneyDigits,
  ): void {
    const tolerance = 1 / 10 ** moneyDigits;
    const cashRemaining = roundMoney(legs.cashRemaining, moneyDigits);
    const creditRemaining = roundMoney(legs.creditRemaining, moneyDigits);
    const amount = roundMoney(totalAmount, moneyDigits);
    const methodLabel: Record<string, string> = {
      cash: 'نقدي',
      credit: 'آجل',
      card: 'بطاقة/شبكة',
      split: 'مجزأ (نقدي + آجل)',
      instapay: 'إنستاباي',
      vodafone_cash: 'فودافون كاش',
    };
    const saleLabel = methodLabel[legs.paymentMethod] || legs.paymentMethod;
    // INV-VAN-RETURN-ACCOUNT-CREDIT: 'account' always works — the
    // amount reduces the customer's debt first and any remainder
    // becomes store credit (2150) on supervisor approval, so no
    // return is a dead end when neither cash custody nor the
    // credit leg covers it. Only the invoice cap below applies.
    if (refundMethod === 'account') {
      if (legs.totalRemaining != null && amount > roundMoney(legs.totalRemaining, moneyDigits) + tolerance) {
        throw new AppError(
          `قيمة المرتجع (${amount} ج.م) أكبر من المتبقي القابل للرد من الفاتورة (${roundMoney(legs.totalRemaining, moneyDigits)} ج.م) بعد المرتجعات السابقة — قلّل الكمية أو راجع الفاتورة الأصلية`,
          'REFUND_EXCEEDS_INVOICE_NET',
          400,
        );
      }
      return;
    }
    if (legs.paymentMethod === 'card' || legs.paymentMethod === 'instapay' || legs.paymentMethod === 'vodafone_cash') {
      throw new AppError(
        `الفاتورة دي مسددة (${saleLabel})، فمش هينفع الرد كاش أو خصم من الحساب — اختار «رصيد في حساب العميل» وهيتسجل له رصيد بعد موافقة المشرف`,
        'REFUND_METHOD_MISMATCH',
        400,
      );
    }
    if (refundMethod === 'cash') {
      if (amount > cashRemaining + tolerance) {
        throw new AppError(
          `مش هينفع الرد كاش: قيمة المرتجع ${amount} ج.م، والمسدد كاش المتبقي من الفاتورة ${cashRemaining} ج.م بس (الفاتورة ${saleLabel}، المتبقي آجل ${creditRemaining} ج.م) — اختار «رصيد في حساب العميل» أو قلّل المرتجع`,
          'REFUND_METHOD_MISMATCH',
          400,
        );
      }
    } else if (amount > creditRemaining + tolerance) {
      throw new AppError(
        `مش هينفع خصم من الحساب: قيمة المرتجع ${amount} ج.م، والمتبقي آجل من الفاتورة ${creditRemaining} ج.م بس (الفاتورة ${saleLabel}، المسدد كاش ${cashRemaining} ج.م) — اختار «رصيد في حساب العميل» وهيبقى له رصيد بعد موافقة المشرف، أو اختار الدفع كاش`,
        'REFUND_METHOD_MISMATCH',
        400,
      );
    }
    // P0-07: the unified invoice cap — even a leg-covered refund
    // may not push total refunds past the invoice net total. This
    // is what stops a prior store-credit/card ordinary return from
    // being paid out a second time through a field return.
    if (legs.totalRemaining != null && amount > roundMoney(legs.totalRemaining, moneyDigits) + tolerance) {
      throw new AppError(
        `قيمة المرتجع (${amount}) تتجاوز المتبقي القابل للرد من إجمالي الفاتورة الأصلية بعد خصم المرتجعات السابقة (${roundMoney(legs.totalRemaining, moneyDigits)})`,
        'REFUND_EXCEEDS_INVOICE_NET',
        400,
      );
    }
  }
}
