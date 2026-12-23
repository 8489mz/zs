import { AppError } from '../../../common/errors/app-error';
import { NormalizedSalePayload } from '../dto/upsert-sale.dto';
import { type MoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import { IDEMPOTENCY_STUCK_PROCESSING_MS } from '../../../core/idempotency/idempotency.service';
import { normalizePgDateOnly, todayTenantDate } from '../../../common/utils/tenant-timezone.util';

/**
 * Van-critical P1 item 2: the applied price-list line verdict and its
 * cap resolver ride this shared sale-gate surface (beside
 * findBelowFloorSaleItems below) so the van field-sale path judges a
 * list line with the exact POS verdict through its existing sales
 * import, instead of growing a new cross-module edge.
 */
export { evaluateAppliedPriceListLine, resolvePriceListDiscountCap } from '../engines/price-list-discount-cap.engine';

// Book digits are REQUIRED (INV-POS-OFFER-DIGITS): this rounder is
// used for every money amount the sale helper computes, so a silent
// `= 2` default would cut a 3-decimal tenant's lines to cents
// whenever a caller forgot the tenant's digits. Rounding is the
// canonical engine's at the caller's digits
// (INV-CANONICAL-ROUNDING-EVERYWHERE): the former EPSILON half-up
// branch for digits === 2 is gone, so binary half-cents just below
// the half round as the canonical engine rounds them.
function roundCurrency(value: number, digits: MoneyDigits): number {
  return roundMoney(Number(value || 0), digits);
}

export type SaleProductOfferRow = {
  offer_type?: 'percent' | 'fixed' | 'price' | 'bundle' | 'bogo' | string | null;
  value?: number | string | null;
  start_date?: string | Date | null;
  end_date?: string | Date | null;
  min_qty?: number | string | null;
  bogo_buy_qty?: number | string | null;
  bogo_get_qty?: number | string | null;
  bogo_discount_percent?: number | string | null;
  happy_hour_start?: string | null;
  happy_hour_end?: string | null;
  days_of_week?: string | null;
};

export type SaleProductRow = {
  id?: number | string | null;
  name?: string | null;
  name_en?: string | null;
  stock_qty?: number | string | null;
  cost_price?: number | string | null;
  retail_price?: number | string | null;
  wholesale_price?: number | string | null;
};

export type PreparedSaleItem = {
  productId: number;
  productName: string;
  productNameEn?: string | null;
  qty: number;
  unitPrice: number;
  originalPrice?: number;
  offerDiscount?: number;
  offerName?: string;
  /** Per-line TOTAL discount carried from order/quotation conversion (INV-CONVERSION-LINE-DISCOUNTS-PRESERVED). */
  lineDiscount?: number;
  lineTotal: number;
  unitName: string;
  unitMultiplier: number;
  priceType: 'retail' | 'wholesale' | 'half_wholesale' | 'credit';
  costPrice: number;
  requiredQty: number;
  beforeQty: number;
  afterQty: number;
  notes: string;
  modifiers: unknown;
  isService?: boolean;
  serials?: any;
  effectiveAllowedUnitPrice?: number;
};

export function buildPreparedSaleItem(
  product: SaleProductRow,
  item: NormalizedSalePayload['items'][number],
  options: { allowNegativeStockSales?: boolean; moneyDigits: MoneyDigits },
): PreparedSaleItem {
  const productName = String(product.name || '').trim();
  const exactRequiredQty = Number(item.qty || 0) * Number(item.unitMultiplier || 1);
  const requiredQty = Number(exactRequiredQty.toFixed(3));
  if (
    !Number.isFinite(exactRequiredQty) ||
    exactRequiredQty <= 0 ||
    Math.abs(exactRequiredQty - requiredQty) > 0.00000001
  ) {
    throw new AppError(
      'كمية المخزون يجب أن تكون بدقة ثلاث خانات عشرية كحد أقصى',
      'SALE_QUANTITY_PRECISION_INVALID',
      400,
    );
  }
  const beforeQty = Number(product.stock_qty || 0);

  if (!options.allowNegativeStockSales && beforeQty < requiredQty) {
    throw new AppError(`Insufficient stock for ${productName || `#${item.productId}`}`, 'INSUFFICIENT_STOCK', 400);
  }

  const modifiersTotal = (item.modifiers || []).reduce(
    (sum: number, mod: any) => sum + Number(mod.price || 0) * Number(mod.qty || 1),
    0,
  );
  // INV-CONVERSION-LINE-DISCOUNTS-PRESERVED: a per-line TOTAL discount
  // reduces this line's gross total before the header discount is
  // allocated over the lines. A discount larger than the gross line
  // total fails closed (0.001 of float hair is tolerated and clamps
  // the net to zero); a POS payload without lineDiscount leaves the
  // line total unchanged.
  const lineDiscount = Number(item.lineDiscount || 0);
  if (!Number.isFinite(lineDiscount) || lineDiscount < 0) {
    throw new AppError('Line discount must be a non-negative amount', 'INVALID_DISCOUNT', 400);
  }
  const grossLineTotal = Number(item.qty || 0) * (Number(item.price || 0) + modifiersTotal);
  if (lineDiscount > grossLineTotal + 0.001) {
    throw new AppError('Line discount cannot exceed line total', 'INVALID_DISCOUNT', 400);
  }
  const lineTotal = roundCurrency(Math.max(0, grossLineTotal - lineDiscount), options.moneyDigits);
  const modifiersCostTotal = (item.modifiers || []).reduce(
    (sum: number, mod: any) => sum + Number(mod.costPrice || 0) * Number(mod.qty || 1),
    0,
  );

  return {
    productId: Number(product.id || item.productId),
    productName,
    productNameEn: product.name_en ? String(product.name_en).trim() : null,
    qty: Number(item.qty || 0),
    unitPrice: Number(item.price || 0),
    ...(item.originalPrice !== undefined ? { originalPrice: Number(item.originalPrice) } : {}),
    ...(item.offerDiscount !== undefined ? { offerDiscount: Number(item.offerDiscount) } : {}),
    ...(item.lineDiscount !== undefined ? { lineDiscount: Number(item.lineDiscount) } : {}),
    ...(item.offerName !== undefined ? { offerName: item.offerName } : {}),
    lineTotal,
    unitName: String(item.unitName || 'قطعة').trim() || 'قطعة',
    unitMultiplier: Number(item.unitMultiplier || 1) || 1,
    // INV-VAN-PRICE-LIST-WIRING: the tier is carried as derived by
    // the sale path (from the customer type), never collapsed back
    // to retail/wholesale — a half-wholesale or credit line keeps
    // its tier on the stored row.
    priceType: (['retail', 'wholesale', 'half_wholesale', 'credit'].includes(item.priceType as string)
      ? item.priceType
      : 'retail') as 'retail' | 'wholesale' | 'half_wholesale' | 'credit',
    // Stored as cost per sold unit on sale_items (not per base piece) so accounting COGS can use qty * cost_price.
    // Frozen at the column's 6dp precision (NUMERIC(20,6)), NOT book
    // money digits: a 0.0049 unit cost rounded to cents froze as 0.00
    // and posted COGS 0 at any quantity. Document totals and the
    // journal still round at book digits downstream (qty * cost_price
    // is rounded once at posting), so only the frozen unit cost keeps
    // its sub-cent precision — same as the van and restaurant paths.
    costPrice: Number(
      (Number(product.cost_price || 0) * Number(item.unitMultiplier || 1) + modifiersCostTotal).toFixed(6),
    ),
    requiredQty,
    beforeQty,
    afterQty: Number((beforeQty - requiredQty).toFixed(3)),
    notes: item.notes || '',
    modifiers: item.modifiers,
    isService: (product as any)?.item_type === 'service',
    ...(item.serials !== undefined ? { serials: item.serials } : {}),
  };
}

/**
 * Selling-floor check shared by sale creation and sale edit
 * (INV-SALE-EDIT-COST-FLOOR). A line is below the floor when its
 * discount-allocated net line total falls below
 * min(max(frozen unit cost, min selling price x unit multiplier),
 *     effective allowed unit price) x qty, with 0.001 of float hair
 * tolerated. Services are exempt (no cost). The caller supplies the
 * cost that will actually be stored/posted: at creation that is the
 * current cost, on edit it is the frozen cost restored by
 * restoreFrozenSaleLineCosts. The effective allowed unit price is
 * the system-approved price at creation when one applies, else the
 * allowed (retail/offer) price; on edit it is always the allowed
 * price, because updateSale has no approved-terms channel — a
 * system-approved below-floor price therefore needs a floor
 * approval on edit (fail-closed). Pure: no I/O, no rounding beyond
 * the inputs it is given.
 */
export type BelowFloorSaleLineInput = {
  productId: number;
  isService?: boolean;
  /** Per-sold-unit cost (cost_price x unit multiplier + modifier costs). */
  costPrice: number;
  unitMultiplier: number;
  qty: number;
  minSellingPrice: number;
  effectiveAllowedUnitPrice?: number;
  /** Discount-allocated net line total at book digits. */
  netLineTotal: number;
};

export function findBelowFloorSaleItems(lines: BelowFloorSaleLineInput[]): number[] {
  const below: number[] = [];
  for (const line of lines) {
    if (line.isService) continue;
    const minUnitPrice = Number(line.minSellingPrice || 0) * Number(line.unitMultiplier || 1);
    const standardFloor = Math.max(Number(line.costPrice || 0), minUnitPrice) * Number(line.qty || 0);
    const preApprovedFloor =
      line.effectiveAllowedUnitPrice != null && line.effectiveAllowedUnitPrice > 0
        ? line.effectiveAllowedUnitPrice * Number(line.qty || 0)
        : standardFloor;
    const floor = Math.min(standardFloor, preApprovedFloor);
    if (Number(line.netLineTotal) + 0.001 < floor) below.push(Number(line.productId));
  }
  return below;
}

/**
 * Order/quotation conversion discount reconciliation
 * (INV-CONVERSION-LINE-DISCOUNTS-PRESERVED).
 *
 * Settled from the only in-repo producers of these rows: the dashboard
 * order/quotation forms (CreateSalesOrderPage / CreateQuotationPage)
 * compute each line as total = max(0, qty x unit_price - discount) and
 * FOLD the per-line discounts into the header discount_amount
 * (discountAmount = itemsDiscountTotal + globalDiscountAmount), with
 * subtotal = sum(qty x unit_price) gross. The stored total_amount is
 * client-supplied verbatim at order/quotation creation, so it is never
 * trusted as the reconciliation target; instead the stored rows are
 * reconciled against EACH OTHER before any sale is created:
 *
 *  - every per-line discount is a line TOTAL, finite, >= 0 and <= the
 *    line's gross total (qty x unit_price);
 *  - the header amount equals the line discounts plus a non-negative
 *    global discount, which becomes the sale payload's header discount.
 *
 * The stored per-line `total` is deliberately NOT reconciled:
 * creation stores the client-supplied field verbatim, the DTOs are
 * plain interfaces with no runtime validation, and the column
 * defaults to 0 — so a row with total 0 and a real gross total is a
 * producible shape (the stock-legs spec seeds exactly that), and
 * conversion never reads item.total. The sale is recomputed from
 * quantity, unit_price and discount alone, so a stale total is inert
 * display data, never a posting input.
 *
 * Any inconsistency fails closed with CONVERSION_DISCOUNT_MISMATCH
 * before createSale runs, so no sale is created from corrupt rows.
 * Tolerance is 0.001 (one minor unit at 3dp, the finest book digits):
 * stored rows are compared with each other, never with settings, and
 * dashboard float hair sits far below it.
 */
export function resolveConversionDiscounts(
  lines: Array<{
    quantity: number | string | null;
    unitPrice: number | string | null;
    discount?: number | string | null;
  }>,
  headerDiscountAmount: number | string | null,
): { lineDiscounts: number[]; globalDiscount: number } {
  const TOL = 0.001;
  const fail = (): never => {
    throw new AppError(
      'Order/quotation discount rows are inconsistent and cannot be converted',
      'CONVERSION_DISCOUNT_MISMATCH',
      400,
    );
  };
  const lineDiscounts = lines.map((line) => {
    const qty = Number(line.quantity || 0);
    const price = Number(line.unitPrice || 0);
    const discount = Number(line.discount || 0);
    const gross = qty * price;
    if (!Number.isFinite(discount) || discount < 0 || discount > gross + TOL) fail();
    return discount;
  });
  const lineDiscountTotal = lineDiscounts.reduce((sum, discount) => sum + discount, 0);
  const globalRaw = Number(headerDiscountAmount || 0) - lineDiscountTotal;
  if (!Number.isFinite(globalRaw) || globalRaw < -TOL) fail();
  return { lineDiscounts, globalDiscount: Math.max(0, globalRaw) };
}

/*
 * Conversion payment terms (INV-CONVERSION-PAYMENT-TERMS-CARRIED):
 * the only payment-terms data stored on a sales order today is the
 * `sales_orders.payment_terms` column (migration 0199, written only
 * by van pre-sales as 'cash' | 'credit'; dashboard orders never set
 * it and the column defaults to 'cash'). Quotations carry no terms
 * column at all. There is no stored partial/deposit/due-date field
 * on either document, so no partial shape can be carried — inventing
 * one from nothing would fabricate terms the customer never agreed.
 * This resolver therefore maps the stored value onto the sale
 * writer's own paymentType vocabulary and fails closed on anything
 * it cannot represent, instead of silently treating it as cash:
 * missing/blank means "no terms recorded" and keeps the historical
 * cash behaviour; 'cash' | 'credit' (trimmed, case-insensitive)
 * carry through; any other value throws
 * CONVERSION_PAYMENT_TERMS_UNKNOWN before any sale is created.
 * Credit enforcement itself (customer required, credit-blocked,
 * credit limit) is NOT duplicated here: createSale's existing
 * checks consume the resulting payload (paymentType 'credit' +
 * empty payments => remaining debt is the full total).
 */
export function resolveConversionPaymentTerms(storedTerms: unknown): 'cash' | 'credit' {
  if (storedTerms === null || storedTerms === undefined) return 'cash';
  if (typeof storedTerms !== 'string') {
    throw new AppError(
      'Order payment terms are not a recognised value and cannot be converted',
      'CONVERSION_PAYMENT_TERMS_UNKNOWN',
      400,
    );
  }
  const normalized = storedTerms.trim().toLowerCase();
  if (normalized === '' || normalized === 'cash') return 'cash';
  if (normalized === 'credit') return 'credit';
  throw new AppError(
    'Order payment terms are not a recognised value and cannot be converted',
    'CONVERSION_PAYMENT_TERMS_UNKNOWN',
    400,
  );
}

/*
 * Conversion lifecycle recovery (INV-CONVERSION-LIFECYCLE-RACES).
 *
 * The order claim (ZS-075) and the new quotation claim are atomic
 * status transitions, but a claim alone cannot tell a live
 * conversion from a dead one: a process that dies after the sale
 * commits and before the 'converted' marking strands the document
 * in 'converting' forever. The durable evidence is the
 * operation_executions row reserved for the conversion's
 * idempotency key BEFORE createSale runs: createSale commits that
 * row (document_id = the sale id, response payload carries saleId)
 * atomically inside the sale transaction, so a 'committed' row
 * proves the sale exists and a row that is not committed proves it
 * does not — no sale commits without committing its row, and no
 * row commits without its sale. The decision below is pure so the
 * spec can drive the whole table without a database:
 *
 * - 'committed' row            => 'attach': re-attach the existing
 *   sale, never create a second one.
 * - 'failed' row               => 'stale-retry': the previous
 *   attempt recorded its failure (its sale never committed), so
 *   the claim may be reverted and the conversion retried.
 * - 'processing' row, fresh    => 'in-flight': a conversion may
 *   still be running; fail closed, do not touch the claim.
 * - 'processing' row, stale    => 'stale-retry': older than the
 *   codebase's own stuck-processing threshold
 *   (IDEMPOTENCY_STUCK_PROCESSING_MS, 60s); the reserver is dead.
 * - 'recovery_required' row    => 'in-flight': D5 reserves this
 *   state for manual review; nothing auto-retries it.
 * - no row, fresh claim        => 'in-flight': the claim was just
 *   taken by a concurrent attempt that has not reserved yet.
 * - no row, stale claim        => 'stale-retry': the claimer died
 *   between claiming and reserving; createSale never ran.
 *
 * A stale verdict is only ever acted on by reverting the claim
 * (guarded converting -> confirmed / previous status) and
 * re-claiming atomically, so a concurrent converter that wins the
 * re-claim still cannot produce a second sale.
 */
export type ConversionRecoveryVerdict = 'attach' | 'stale-retry' | 'in-flight';

export type ConversionOperationRow = {
  status: string;
  documentId: string | null;
  responsePayload: unknown;
  updatedAt: Date | string;
} | null;

export function decideConversionRecovery(
  row: ConversionOperationRow,
  claimedAt: Date | string,
  nowMs: number = Date.now(),
): ConversionRecoveryVerdict {
  if (row?.status === 'committed') return 'attach';
  if (row?.status === 'failed') return 'stale-retry';
  if (row?.status === 'recovery_required') return 'in-flight';
  if (row?.status === 'processing') {
    const ageMs = nowMs - new Date(row.updatedAt).getTime();
    return ageMs > IDEMPOTENCY_STUCK_PROCESSING_MS ? 'stale-retry' : 'in-flight';
  }
  if (row && row.status !== 'processing') return 'in-flight';
  const claimAgeMs = nowMs - new Date(claimedAt).getTime();
  return claimAgeMs > IDEMPOTENCY_STUCK_PROCESSING_MS ? 'stale-retry' : 'in-flight';
}

/** Sale id carried by a committed conversion row, if either copy parses. */
export function conversionRecoverySaleId(row: ConversionOperationRow): number | null {
  if (!row) return null;
  const fromDocument = Number(row.documentId);
  if (Number.isInteger(fromDocument) && fromDocument > 0) return fromDocument;
  const payload = row.responsePayload as { saleId?: unknown } | null | undefined;
  const fromPayload = Number(payload?.saleId);
  if (Number.isInteger(fromPayload) && fromPayload > 0) return fromPayload;
  return null;
}

/**
 * Frozen sale-line cost preservation (INV-SALE-EDIT-FROZEN-COST).
 *
 * updateSale deletes every old sale_items row and rebuilds the sale, then
 * resolveSaleModifierCosts re-costs each rebuilt line at the CURRENT product
 * WAC. That silently moves COGS between periods for a price/discount/tax-only
 * edit: the physical composition of the line did not change, but its journal
 * COGS (postSaleEdit sums qty * sale_items.cost_price) did.
 *
 * This pure helper restores the ORIGINAL per-unit cost_price for a rebuilt
 * line whose physical composition is unchanged. A line is unchanged when its
 * product, its sold unit (unitMultiplier) and its modifier composition all
 * match exactly one old line. Quantity, selling price, discount and tax are
 * deliberately NOT part of the key: changing only the quantity re-prices the
 * line total (qty * frozen unit cost) without re-costing the unit itself.
 *
 * Modifier composition is the sorted list of
 * componentId|optionId|qty|consumptionQty for every modifier, so a modifier
 * added, removed or re-quantified makes the whole line "changed" and it
 * keeps its freshly resolved cost. The optionId is included so two
 * differently-configured modifiers for the same component cannot collide;
 * for non-restaurant modifiers (which carry no stock cost) a stricter
 * signature can only fail safe to re-costing. When the line matches, each
 * modifier's own costPrice is restored from the matching old modifier too,
 * so the stored modifiers JSON stays consistent with the frozen line cost
 * instead of showing the new WAC alongside the old total.
 *
 * Fail-safe: an unparseable modifiers value, a non-finite or negative old
 * cost, or an ambiguous match (two old lines with the same key) leaves the
 * freshly resolved cost untouched. Nothing here invents a cost; it only
 * re-uses a cost the sale already carried.
 */
function frozenModifierList(modifiers: unknown): Array<Record<string, any>> | null {
  let list: unknown = modifiers;
  if (typeof list === 'string') {
    if (!list.trim()) return [];
    try {
      list = JSON.parse(list);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  return list as Array<Record<string, any>>;
}

function frozenModifierKey(modifiers: unknown): string | null {
  const list = frozenModifierList(modifiers);
  if (list === null) return null;
  const parts: string[] = [];
  for (const mod of list) {
    const componentId = Number(mod.productId || mod.componentProductId || mod.component_product_id || 0) || 0;
    const optionId = Number(mod.optionId || mod.option_id || 0) || 0;
    const qty = Number(mod.qty ?? 1);
    const consumption = Number(mod.consumptionQty ?? mod.consumption_qty ?? 1);
    if (!Number.isFinite(qty) || !Number.isFinite(consumption) || qty <= 0 || consumption <= 0) return null;
    parts.push(`${componentId}|${optionId}|${qty}|${consumption}`);
  }
  return parts.sort().join(';');
}

function frozenLineKey(line: any): string | null {
  const signature = frozenModifierKey(line.modifiers);
  if (signature === null) return null;
  const productId = Number(line.productId ?? line.product_id ?? 0);
  const unitMultiplier = Number(line.unitMultiplier ?? line.unit_multiplier ?? 1);
  if (!Number.isFinite(productId) || !Number.isFinite(unitMultiplier) || productId <= 0 || unitMultiplier <= 0)
    return null;
  return `${productId}|${unitMultiplier}|${signature}`;
}

export function restoreFrozenSaleLineCosts(items: any[], oldLines: any[]): void {
  const byKey = new Map<string, any[]>();
  for (const old of oldLines || []) {
    const key = frozenLineKey(old);
    if (key === null) continue;
    const bucket = byKey.get(key) || [];
    bucket.push(old);
    byKey.set(key, bucket);
  }
  for (const item of items || []) {
    const key = frozenLineKey(item);
    if (key === null) continue;
    const candidates = byKey.get(key) || [];
    if (candidates.length !== 1) continue;
    const old = candidates[0];
    const frozenCost = Number(old.costPrice ?? old.cost_price ?? NaN);
    if (!Number.isFinite(frozenCost) || frozenCost < 0) continue;
    item.costPrice = frozenCost;
    const oldMods = frozenModifierList(old.modifiers) || [];
    const newMods = frozenModifierList(item.modifiers);
    if (!newMods) continue;
    for (const mod of newMods) {
      const componentId = Number(mod.productId || mod.componentProductId || mod.component_product_id || 0) || 0;
      const optionId = Number(mod.optionId || mod.option_id || 0) || 0;
      const qty = Number(mod.qty ?? 1);
      const consumption = Number(mod.consumptionQty ?? mod.consumption_qty ?? 1);
      const match = oldMods.find(
        (oldMod: any) =>
          (Number(oldMod.productId || oldMod.componentProductId || oldMod.component_product_id || 0) || 0) ===
            componentId &&
          (Number(oldMod.optionId || oldMod.option_id || 0) || 0) === optionId &&
          Number(oldMod.qty ?? 1) === qty &&
          Number(oldMod.consumptionQty ?? oldMod.consumption_qty ?? 1) === consumption,
      );
      const oldModCost = match ? Number(match.costPrice ?? match.cost_price ?? NaN) : NaN;
      if (Number.isFinite(oldModCost) && oldModCost >= 0) mod.costPrice = oldModCost;
    }
  }
}

export function calculateCollectibleTotal(total: number, storeCreditUsed: number, digits: MoneyDigits): number {
  return roundCurrency(Number(total || 0) - Number(storeCreditUsed || 0), digits);
}

/* P1-16 sales-write residuals: every derived money amount the sale
 * writer stores or posts rounds ONCE at the tenant's book digits
 * (INV-SALES-WRITE-RESIDUAL-BOOK-DIGITS). The writer previously
 * re-rounded these residuals with toFixed(2), which truncated a
 * 3-decimal tenant's third decimal on every create/edit/cancel and
 * compounded in the stored store-credit balance. Book digits are
 * REQUIRED here, as in the neighbouring helpers: a silent `= 2`
 * default would reintroduce the truncation this package removes. */
export function calculateStoreCreditBalance(currentBalance: number, signedDelta: number, digits: MoneyDigits): number {
  return roundCurrency(Number(currentBalance || 0) + Number(signedDelta || 0), digits);
}

export function calculateRemainingDebt(collectibleTotal: number, paidAmount: number, digits: MoneyDigits): number {
  return roundCurrency(Math.max(0, Number(collectibleTotal || 0) - Number(paidAmount || 0)), digits);
}

export function roundSaleResidual(value: number, digits: MoneyDigits): number {
  return roundCurrency(Number(value || 0), digits);
}

/*
 * Sale-side invoice totals at book digits (INV-SALE-TAX-BOOK-DIGITS-PRE-ROUND):
 * `computeInvoiceTotals` always rounds to 3 decimals, but the invoice
 * allocation engine fails closed on anything finer than the tenant's
 * book digits — so a 2-decimal tenant's sale whose tax needs a third
 * decimal was rejected outright. The sale writer rounds the totals
 * to book digits at this seam, before allocation, at both the create
 * and the edit call sites. The shared totals util and the allocation
 * engine are untouched, and postSale re-rounds these same book-digits
 * values, so the journal legs are unchanged. Non-finite inputs fail
 * closed through the canonical rounder (never coerced to 0 here, unlike
 * roundCurrency's `Number(value || 0)`); digits are the tenant's book
 * digits from `currencyMoneyDigits`, which only ever returns 2 or 3.
 */
export function roundSaleInvoiceTotals(
  totals: { taxAmount: number; total: number },
  digits: MoneyDigits,
): { taxAmount: number; total: number } {
  return {
    taxAmount: roundMoney(totals.taxAmount, digits),
    total: roundMoney(totals.total, digits),
  };
}

export type SaleAllocationAvailability = {
  locationId: number | null;
  branchId: number | null;
  availableQty: number;
};

export type SaleAllocationLeg = {
  locationId: number | null;
  branchId: number | null;
  qty: number;
  /** True when the quantity comes from the unassigned (floating) pool. */
  fromPool: boolean;
};

/*
 * Sale stock allocation legs (INV-FLOATING-POOL-ALLOCATION-LEG): the
 * availability check counts the unassigned pool, but the deduction
 * loops used to iterate assigned locations only, so pooled stock was
 * unsellable with overselling OFF. This seam computes the legs for
 * ONE item: assigned locations first, in the caller's order, then the
 * unassigned pool as the final leg, capped at the pool quantity net
 * of the pool row's reserved_qty (the same pooled-availability
 * formula the check uses).
 *
 * Settled from code, not invented:
 * - Reservations are booked on the LOCATION row by
 *   `reserveLocationStock` (location-stock-ledger.ts) — never on the
 *   pool row — so the pool cap is the pool row's own qty minus its
 *   own reserved_qty, and location legs are capped at their own
 *   qty minus reserved_qty. No reservation model is changed here.
 * - `sale_line_stock_allocations.location_id` is NOT NULL with an FK
 *   (migration 2029000000000), so a pool leg cannot be recorded with
 *   a null location. The pool leg is therefore attributed to the
 *   FIRST leg's location (or the sale location when no assigned leg
 *   exists): `applyStockDelta`'s auto-drain physically re-homes the
 *   pool quantity into that location row before deducting, so the
 *   attribution is true at deduction time and the existing
 *   edit/cancel restore paths round-trip through the same row.
 *   If neither attribution target has a real location id, the pool
 *   leg is NOT added — the sale fails closed exactly as before.
 * - Quantities are 3dp ledger quantities (toFixed(3)), never money
 *   digits. `pooledAvailableQty` is the true pooled figure the
 *   INSUFFICIENT_STOCK error must report (the loops used to pass 0).
 */
export function computeSaleAllocationLegs(params: {
  requiredQty: number;
  locationAvailabilities: SaleAllocationAvailability[];
  poolAvailableQty: number;
  saleLocationId: number | null;
  saleBranchId: number | null;
}): { legs: SaleAllocationLeg[]; pooledAvailableQty: number; remainingQty: number } {
  const roundQty = (value: number): number => Number(Number(value || 0).toFixed(3));
  const requiredQty = roundQty(params.requiredQty);
  const poolAvailableQty = Math.max(0, roundQty(params.poolAvailableQty));
  let remainingQty = requiredQty;
  let pooledAvailableQty = poolAvailableQty;
  const legs: SaleAllocationLeg[] = [];
  for (const availability of params.locationAvailabilities) {
    if (remainingQty <= 0) break;
    const availableQty = Math.max(0, roundQty(availability.availableQty));
    pooledAvailableQty = roundQty(pooledAvailableQty + availableQty);
    if (availableQty <= 0) continue;
    const allocateQty = Math.min(availableQty, remainingQty);
    remainingQty = roundQty(remainingQty - allocateQty);
    legs.push({
      locationId: availability.locationId,
      branchId: availability.branchId,
      qty: allocateQty,
      fromPool: false,
    });
  }
  if (remainingQty > 0 && poolAvailableQty > 0) {
    const poolQty = Math.min(poolAvailableQty, remainingQty);
    const attribution =
      legs.length > 0
        ? { locationId: legs[0].locationId, branchId: legs[0].branchId }
        : { locationId: params.saleLocationId, branchId: params.saleBranchId };
    if (attribution.locationId != null) {
      remainingQty = roundQty(remainingQty - poolQty);
      legs.push({
        locationId: attribution.locationId,
        branchId: attribution.branchId,
        qty: poolQty,
        fromPool: true,
      });
    }
  }
  return { legs, pooledAvailableQty, remainingQty };
}

export function normalizeDateOnly(value: unknown): string {
  if (!value) return '';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    // UTC-midnight Dates built from DTO date-only strings: the UTC
    // slice IS the written day. NEVER pass a pg DATE row here --
    // node-postgres returns DATE columns as host-local-midnight
    // Dates, so this slice renders the previous day on any host
    // east of UTC; stored days go through normalizePgDateOnly.
    return value.toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  if (!text) return '';
  const isoMatch = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    // Non-ISO text parses as a LOCAL midnight, so the UTC slice would
    // shift it on any east-of-UTC host; take the local calendar parts
    // (the day as written).
    const year = parsed.getFullYear();
    const month = String(parsed.getMonth() + 1).padStart(2, '0');
    const day = String(parsed.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return '';
}

/*
 * Host-local calendar date (YYYY-MM-DD) — the ORIGINAL shared offer
 * clock (INV-OFFER-SELECTION-SHARED-POS-VAN). SUPERSEDED for business
 * evaluation by the single-server-clock rule (P7): offer windows are
 * now evaluated in the TENANT day via todayTenantDate(businessTimezone,
 * now) + zonedOfferClockParts, threaded through isOfferActive /
 * pickBestApplicableOffer / calculateAllowedSaleUnitPrice. This
 * function is RETAINED (exported) only as the host-local primitive
 * for the no-timezone default path — the pinned pure-function cases
 * (business-date-sales-ops, comprehensive-offers-audit,
 * shared-offer-selection-pos-van §6) call the selector without a
 * timezone and must keep evaluating exactly as before. No production
 * writer calls it anymore.
 */
export function todayLocalIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Day-of-week (0 = Sunday, ..., 6 = Saturday) and minutes-since-midnight
 * of an instant in the given IANA timezone — the tenant-zoned clock
 * parts the offer windows (days_of_week, happy-hour) are evaluated
 * against. Falls back to host-local parts only when the zone is
 * unusable (callers pass a zone resolved by getTenantTimezone, which
 * validates IANA, so this is belt-and-braces, never the live path).
 */
export function zonedOfferClockParts(timezone: string, now: Date = new Date()): { weekday: number; minutes: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (type: string): string | undefined => parts.find((p) => p.type === type)?.value;
    const weekdayShort = get('weekday') || 'Sun';
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayShort);
    const hour = Number(get('hour') || 0);
    const minute = Number(get('minute') || 0);
    if (weekday < 0 || !Number.isFinite(hour) || !Number.isFinite(minute)) throw new Error('unusable zone parts');
    return { weekday, minutes: hour * 60 + minute };
  } catch {
    return { weekday: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
  }
}

export function isOfferActive(
  offer: SaleProductOfferRow,
  todayIso: string,
  now: Date = new Date(),
  businessTimezone?: string,
): boolean {
  // Offer bounds are STORED pg DATEs (node-postgres local-midnight
  // Dates) -- they key through normalizePgDateOnly, never through
  // the UTC slice: an offer ending today must stay active today.
  const from = normalizePgDateOnly(offer.start_date);
  const to = normalizePgDateOnly(offer.end_date);
  if (from && from > todayIso) return false;
  if (to && to < todayIso) return false;

  // Offer windows (day-of-week + happy-hour) are evaluated in the
  // TENANT zone when the caller passes it (P7, single-server-clock
  // rule); without it the host-local parts apply exactly as before.
  const clockParts = businessTimezone
    ? zonedOfferClockParts(businessTimezone, now)
    : { weekday: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };

  // Day of week check (e.g. "0,1,2,3,4,5,6" or comma-separated numbers)
  if (offer.days_of_week && typeof offer.days_of_week === 'string' && offer.days_of_week.trim()) {
    const currentDay = clockParts.weekday; // 0 is Sunday, ..., 6 is Saturday
    const allowedDays = offer.days_of_week
      .split(',')
      .map((d) => Number(d.trim()))
      .filter((d) => !Number.isNaN(d));
    if (allowedDays.length > 0 && !allowedDays.includes(currentDay)) {
      return false;
    }
  }

  // Happy hour time range check (HH:mm)
  if (
    offer.happy_hour_start &&
    offer.happy_hour_end &&
    String(offer.happy_hour_start).trim() &&
    String(offer.happy_hour_end).trim()
  ) {
    const currentMinutes = clockParts.minutes;
    const [startH, startM] = String(offer.happy_hour_start).split(':').map(Number);
    const [endH, endM] = String(offer.happy_hour_end).split(':').map(Number);
    const startMinutes = (startH || 0) * 60 + (startM || 0);
    const endMinutes = (endH || 0) * 60 + (endM || 0);

    if (startMinutes <= endMinutes) {
      if (currentMinutes < startMinutes || currentMinutes > endMinutes) return false;
    } else {
      // Overnight range
      if (currentMinutes < startMinutes && currentMinutes > endMinutes) return false;
    }
  }

  return true;
}

export function getOfferEffectiveMinQty(offer: SaleProductOfferRow): number {
  if (offer.offer_type === 'bogo') {
    const buyQ = Math.max(1, Number(offer.bogo_buy_qty || 1));
    const getQ = Math.max(1, Number(offer.bogo_get_qty || 1));
    return buyQ + getQ;
  }
  return Math.max(1, Number(offer.min_qty || 1));
}

export const getOfferMinQty = getOfferEffectiveMinQty;

export function calculateOfferAdjustedPrice(
  basePrice: number,
  offer: SaleProductOfferRow,
  qty: number = 1,
  digits: MoneyDigits,
): number {
  const offerValue = Number(offer.value || 0);
  if (
    !(offerValue > 0) &&
    offer.offer_type !== 'price' &&
    offer.offer_type !== 'bundle' &&
    offer.offer_type !== 'bogo'
  ) {
    return roundCurrency(basePrice, digits);
  }
  if (offer.offer_type === 'percent')
    return roundCurrency(Math.max(0, basePrice - (basePrice * offerValue) / 100), digits);
  if (offer.offer_type === 'fixed') return roundCurrency(Math.max(0, basePrice - offerValue), digits);
  if (offer.offer_type === 'price') return roundCurrency(Math.max(0, offerValue), digits);
  if (offer.offer_type === 'bundle') {
    const minQty = Math.max(1, Number(offer.min_qty || 1));
    const normalizedQty = Math.max(1, Number(qty || 1));
    if (normalizedQty < minQty) return roundCurrency(basePrice, digits);
    const bundles = Math.floor(normalizedQty / minQty);
    const remainder = normalizedQty % minQty;
    const total = bundles * offerValue + remainder * basePrice;
    return roundCurrency(total / normalizedQty, digits);
  }
  if (offer.offer_type === 'bogo') {
    const buyQ = Math.max(1, Number(offer.bogo_buy_qty || 1));
    const getQ = Math.max(1, Number(offer.bogo_get_qty || 1));
    const discPct = Math.min(100, Math.max(0, Number(offer.bogo_discount_percent ?? (offerValue || 100))));
    const normalizedQty = Math.max(1, Number(qty || 1));
    const cycle = buyQ + getQ;
    if (normalizedQty < cycle) return roundCurrency(basePrice, digits);

    const fullCycles = Math.floor(normalizedQty / cycle);
    const remainder = normalizedQty % cycle;
    const discountedUnits = fullCycles * getQ + Math.max(0, remainder - buyQ);
    const discountPerUnit = (basePrice * discPct) / 100;
    const totalDiscount = discountedUnits * discountPerUnit;
    const totalLinePrice = Math.max(0, normalizedQty * basePrice - totalDiscount);
    return roundCurrency(totalLinePrice / normalizedQty, digits);
  }
  return roundCurrency(basePrice, digits);
}

export function pickBestApplicableOffer(
  offers: SaleProductOfferRow[],
  todayIso: string,
  qty: number,
  basePrice: number,
  now: Date = new Date(),
  digits: MoneyDigits,
  businessTimezone?: string,
): SaleProductOfferRow | null {
  const normalizedQty = Math.max(1, Number(qty || 1));
  const applicableOffers = offers.filter(
    (offer) => isOfferActive(offer, todayIso, now, businessTimezone) && normalizedQty >= getOfferEffectiveMinQty(offer),
  );
  if (!applicableOffers.length) return null;

  return (
    [...applicableOffers].sort((left, right) => {
      const leftPrice = calculateOfferAdjustedPrice(basePrice, left, normalizedQty, digits);
      const rightPrice = calculateOfferAdjustedPrice(basePrice, right, normalizedQty, digits);
      if (leftPrice !== rightPrice) return leftPrice - rightPrice;

      // Compare actual savings first; minimum quantity is only a tie-breaker.
      const leftMinQty = getOfferEffectiveMinQty(left);
      const rightMinQty = getOfferEffectiveMinQty(right);
      if (leftMinQty !== rightMinQty) return rightMinQty - leftMinQty;
      return Number(right.value || 0) - Number(left.value || 0);
    })[0] || null
  );
}

export function calculateAllowedSaleUnitPrice(params: {
  retailPrice?: number | string | null;
  wholesalePrice?: number | string | null;
  // INV-VAN-PRICE-LIST-WIRING: the half-wholesale and credit bases.
  // half_wholesale falls back to wholesale (then retail) when NULL;
  // credit falls back to retail.
  halfWholesalePrice?: number | string | null;
  creditPrice?: number | string | null;
  priceType: 'retail' | 'wholesale' | 'half_wholesale' | 'credit';
  // INV-VAN-PRICE-LIST-WIRING: the engine's per-line list price.
  // When present (a list rule applied to this line) it IS the
  // allowed price — the tier base and public offers are both
  // skipped, because a negotiated list price is the authority.
  listEffectivePrice?: number | null;
  offers?: SaleProductOfferRow[];
  qty?: number;
  unitMultiplier?: number;
  todayIso?: string;
  now?: Date;
  // Tenant timezone for the offer clock (P7, single-server-clock
  // rule). When given, the offer day AND the day-of-week / happy-hour
  // windows derive from this zone via todayTenantDate + the zoned
  // clock parts, from the one instant in `now`. When omitted the
  // host-local default applies exactly as before (pinned by the
  // pure-function offer specs) — every production writer passes it.
  businessTimezone?: string;
  moneyDigits: MoneyDigits;
}): number {
  const multiplier = Number(params.unitMultiplier || 1) > 0 ? Number(params.unitMultiplier || 1) : 1;
  // INV-VAN-PRICE-LIST-WIRING: a list price, when one applies, is
  // the allowed price outright (no tier base, no offers stacked).
  if (params.listEffectivePrice != null) {
    return roundCurrency(Number(params.listEffectivePrice || 0) * multiplier, params.moneyDigits);
  }
  const tierBase =
    params.priceType === 'wholesale'
      ? Number(params.wholesalePrice || params.retailPrice || 0)
      : params.priceType === 'half_wholesale'
        ? Number(params.halfWholesalePrice || params.wholesalePrice || params.retailPrice || 0)
        : params.priceType === 'credit'
          ? Number(params.creditPrice || params.retailPrice || 0)
          : Number(params.retailPrice || 0);
  if (params.priceType !== 'retail') {
    return roundCurrency(tierBase * multiplier, params.moneyDigits);
  }
  const basePrice = roundCurrency(tierBase * multiplier, params.moneyDigits);
  const now = params.now || new Date();
  const todayIso =
    normalizeDateOnly(params.todayIso) ||
    (params.businessTimezone ? todayTenantDate(params.businessTimezone, now) : todayLocalIsoDate(now));
  const qty = Number(params.qty || 1);
  const activeOffer = pickBestApplicableOffer(
    params.offers || [],
    todayIso,
    qty,
    basePrice,
    now,
    params.moneyDigits,
    params.businessTimezone,
  );

  if (!activeOffer) {
    return roundCurrency(basePrice, params.moneyDigits);
  }

  return calculateOfferAdjustedPrice(basePrice, activeOffer, qty, params.moneyDigits);
}

export function resolveSalePayments(
  payments: NormalizedSalePayload['payments'],
  collectibleTotal: number,
): Array<{ paymentChannel: 'cash' | 'card' | 'wallet' | 'instapay'; amount: number }> {
  const collectibleCents = Math.round(collectibleTotal * 100);
  if (!Number.isSafeInteger(collectibleCents) || collectibleCents < 0) {
    throw new AppError('Invalid invoice collection amount', 'INVALID_PAID_AMOUNT', 400);
  }
  // Tendered cash/change is represented separately. A payment line is the amount actually
  // applied to the invoice; silently clipping it loses a card/wallet charge or cash receipt.
  let declaredCents = 0;
  for (const payment of payments) {
    const cents = Math.round(Number(payment.amount) * 100);
    if (!Number.isSafeInteger(cents) || cents <= 0 || Math.abs(Number(payment.amount) * 100 - cents) > 0.001) {
      throw new AppError('Payment amounts must be positive to the cent', 'INVALID_PAID_AMOUNT', 400);
    }
    declaredCents += cents;
  }
  if (declaredCents > collectibleCents) {
    throw new AppError('Payment lines exceed invoice total', 'INVALID_PAID_AMOUNT', 400);
  }
  // WC2c (INV-POS-CASH-NO-LEGS-REJECTED): no invented leg — a cash
  // sale with no declared legs resolves to no legs at all, exactly
  // like a credit sale. The old no-legs fallback used to synthesise
  // a full leg for the collectible total here; that is the same
  // silent-paid hole removed from allocateSaleTenders, and this
  // helper had no production caller left to carry it.
  const validPayments = payments;

  const result: Array<{ paymentChannel: 'cash' | 'card' | 'wallet' | 'instapay'; amount: number }> = [];
  let remainingTotal = collectibleCents;

  // Process non-cash first
  for (const p of validPayments.filter((p) => p.paymentChannel !== 'cash')) {
    const amountToApply = Math.round(Number(p.amount) * 100);
    if (amountToApply > 0) {
      result.push({ paymentChannel: p.paymentChannel, amount: amountToApply / 100 });
      remainingTotal -= amountToApply;
    }
  }

  // Process cash
  for (const p of validPayments.filter((p) => p.paymentChannel === 'cash')) {
    if (remainingTotal <= 0) break;
    const amountToApply = Math.round(Number(p.amount) * 100);
    if (amountToApply > 0) {
      result.push({ paymentChannel: p.paymentChannel, amount: amountToApply / 100 });
      remainingTotal -= amountToApply;
    }
  }

  return result;
}

// Digits are required for consistency with the rest of this file,
// even though this helper has no live callers today (only the infra
// spec drives it): a future caller must name the tenant's digits
// instead of silently summing at cents.
export function calculatePaidAmount(payments: Array<{ amount: number }>, digits: MoneyDigits): number {
  return roundCurrency(
    payments.reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
    digits,
  );
}

// Sale-edit guard: the header paid_amount must not exceed the sum of the
// recorded sale_payments rows, compared at the tenant's book digits.
// Comparing in cents falsely blocks a legitimate edit on a 3-decimal
// tenant (two 0.004 payments record 0 cents while a 0.008 header rounds
// to 1 cent). Digits are required, never a silent cents default. Each
// leg is rounded once to minor units: stored amounts are at book digits,
// so rounding is the identity on legitimate data and only guards float
// noise. A non-finite leg blocks the edit (fail closed) instead of
// being skipped, because an unmeasurable collection must never be
// treated as reconciled.
export function paidAmountExceedsRecordedPayments(
  payments: Array<{ amount: number | string | null | undefined }>,
  paidAmount: number | string | null | undefined,
  digits: MoneyDigits,
): boolean {
  const factor = 10 ** digits;
  const toMinorUnits = (value: number | string | null | undefined): number => {
    // Nullish means "no amount" and counts as zero; NaN/Infinity must
    // survive coercion (Number(NaN || 0) would silently become 0) so
    // the non-finite check below can block the edit fail-closed.
    const amount = Number(value ?? 0);
    if (!Number.isFinite(amount)) return Number.NaN;
    return Math.round(amount * factor);
  };
  const recorded = payments.reduce((sum, payment) => sum + toMinorUnits(payment.amount), 0);
  const paid = toMinorUnits(paidAmount);
  if (!Number.isFinite(recorded) || !Number.isFinite(paid)) return true;
  return paid > recorded;
}

export function resolvePostedSalePaymentChannel(
  paymentType: 'cash' | 'credit',
  payments: Array<{ paymentChannel: 'cash' | 'card' | 'wallet' | 'instapay' }>,
): 'cash' | 'card' | 'wallet' | 'instapay' | 'mixed' | 'credit' {
  if (paymentType === 'credit') {
    if (payments.length === 0) return 'credit';
    if (payments.length > 1) return 'mixed';
    return payments[0]?.paymentChannel || 'credit';
  }
  if (payments.length > 1) return 'mixed';
  return payments[0]?.paymentChannel || 'cash';
}

export function calculateRestoredStockQuantity(
  currentStockQty: number | string | null | undefined,
  itemQty: number | string | null | undefined,
  unitMultiplier: number | string | null | undefined,
) {
  const restoreQty = Number((Number(itemQty || 0) * Number(unitMultiplier || 1)).toFixed(3));
  const beforeQty = Number(currentStockQty || 0);
  const afterQty = Number((beforeQty + restoreQty).toFixed(3));
  return { restoreQty, beforeQty, afterQty };
}
