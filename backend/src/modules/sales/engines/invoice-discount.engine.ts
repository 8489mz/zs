import { AppError } from '../../../common/errors/app-error';
import { type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';

export type InvoiceDiscountLine = { lineTotal: number; qty: number };
export type AllocatedInvoiceLine = {
  allocatedDiscount: number;
  allocatedTax: number;
  netLineTotal: number;
  netUnitPrice: number;
};

function toCents(value: number, digits: MoneyDigits): number {
  const scale = 10 ** digits;
  const cents = Math.round(Number(value) * scale);
  if (!Number.isSafeInteger(cents) || cents < 0 || Math.abs(Number(value) * scale - cents) > 0.001) {
    throw new AppError('Invoice line amounts require book precision', 'INVALID_INVOICE_ALLOCATION', 400);
  }
  return cents;
}

/**
 * Allocates every minor unit of invoice discount and tax; the final line absorbs rounding.
 * digits is required — the tenant's book precision, never a silent default: a 2dp default
 * rejects stored 3-decimal amounts (a KWD tax of 10.005 fails the cents conversion) and
 * blocks the whole document, which is how the sales-return path failed until it passed
 * its book digits explicitly.
 */
export function allocateInvoiceDiscount(input: {
  lines: InvoiceDiscountLine[];
  invoiceDiscount: number;
  invoiceTax: number;
  pricesIncludeTax: boolean;
  digits: MoneyDigits;
}): AllocatedInvoiceLine[] {
  const digits = input.digits;
  if (digits !== 2 && digits !== 3) {
    throw new AppError('Invoice allocation requires the tenant book precision', 'INVALID_INVOICE_ALLOCATION', 400);
  }
  const scale = 10 ** digits;
  const lineCents = input.lines.map((line) => toCents(line.lineTotal, digits));
  if (lineCents.length === 0) throw new AppError('Invoice requires a line', 'INVALID_INVOICE_ALLOCATION', 400);
  const subtotal = lineCents.reduce((sum, amount) => sum + amount, 0);
  const discount = toCents(input.invoiceDiscount, digits);
  const tax = toCents(input.invoiceTax, digits);
  if (discount > subtotal || (subtotal === 0 && (discount > 0 || tax > 0))) {
    throw new AppError('Invoice discount exceeds line subtotal', 'INVALID_INVOICE_ALLOCATION', 400);
  }
  if (input.lines.some((line) => !Number.isFinite(line.qty) || line.qty <= 0)) {
    throw new AppError('Invoice line quantity must be positive', 'INVALID_INVOICE_ALLOCATION', 400);
  }
  let discountRemaining = discount;
  let grossRemaining = subtotal;
  const discounted = lineCents.map((amount, index) => {
    grossRemaining -= amount;
    const proportional = subtotal > 0 ? Math.round((discount * amount) / subtotal) : 0;
    const share =
      index === lineCents.length - 1
        ? discountRemaining
        : Math.min(amount, discountRemaining, Math.max(proportional, discountRemaining - grossRemaining));
    discountRemaining -= share;
    return { gross: amount, discount: share, base: amount - share };
  });
  const taxableBase = discounted.reduce((sum, line) => sum + line.base, 0);
  if (tax > 0 && taxableBase <= 0) throw new AppError('Tax requires a taxable base', 'INVALID_INVOICE_ALLOCATION', 400);
  let taxRemaining = tax;
  let lastTaxableIndex = -1;
  discounted.forEach((line, index) => {
    if (line.base > 0) lastTaxableIndex = index;
  });
  return discounted.map((line, index) => {
    const taxShare =
      line.base <= 0
        ? 0
        : index === lastTaxableIndex
          ? taxRemaining
          : Math.min(taxRemaining, Math.round((tax * line.base) / taxableBase));
    taxRemaining -= taxShare;
    const netCents = line.base - (input.pricesIncludeTax ? taxShare : 0);
    if (netCents < 0) throw new AppError('Allocated tax exceeds line value', 'INVALID_INVOICE_ALLOCATION', 400);
    return {
      allocatedDiscount: line.discount / scale,
      allocatedTax: taxShare / scale,
      netLineTotal: netCents / scale,
      netUnitPrice: Number((netCents / scale / input.lines[index].qty).toFixed(6)),
    };
  });
}

/**
 * INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT: net pricing for a van
 * field sale, with exactly the return backfill's inputs, so the values
 * written at creation agree line for line with what the backfill in
 * returns-sale-return.service.ts would compute for the same invoice.
 * The one deliberate divergence: a bonus/offer-heavy sale can carry a
 * header discount larger than the line subtotal — the price cut already
 * sits inside line_total, so the engine rightly refuses that allocation.
 * Creation must never fail where it succeeded before (the backfill
 * would throw on the first return of such a sale, but the sale itself
 * always succeeded), so only that over-subtotal rejection falls back
 * to identity pricing (net = line total, nothing allocated) and the
 * return prices from the stored line totals. Every other engine
 * rejection (bad digits, empty lines, tax without a base) propagates.
 */
export function allocateVanSaleLinePricing(input: {
  lines: InvoiceDiscountLine[];
  invoiceDiscount: number;
  invoiceTax: number;
  pricesIncludeTax: boolean;
  digits: MoneyDigits;
}): AllocatedInvoiceLine[] {
  try {
    return allocateInvoiceDiscount(input);
  } catch (error) {
    const subtotal = input.lines.reduce((sum, line) => sum + Number(line.lineTotal || 0), 0);
    if (
      (error as { code?: string })?.code === 'INVALID_INVOICE_ALLOCATION' &&
      input.invoiceDiscount - subtotal > 1e-9
    ) {
      return input.lines.map((line) => ({
        allocatedDiscount: 0,
        allocatedTax: 0,
        netLineTotal: Number(line.lineTotal || 0),
        netUnitPrice:
          Number(line.qty || 0) > 0 ? Number((Number(line.lineTotal || 0) / Number(line.qty)).toFixed(6)) : 0,
      }));
    }
    throw error;
  }
}

/**
 * INV-LINE-DISCOUNT-NOT-ALLOCATED-TWICE: line_total is already NET
 * of the per-line discount (and of offer/price cuts) in every
 * writer, so allocated_discount may only carry the INVOICE-level
 * discount. The van writer allocated sales.discount — which on a
 * van invoice is gross-minus-net, i.e. line + offer + invoice +
 * system discounts together — over the already-net line totals:
 * a 400 invoice with a 20 line discount totalled 380 while its
 * net lines summed to 360. New van invoices allocate only
 * appliedInvoiceDiscount + system cash discount. For a stored
 * invoice the invoice-level part is derived, never guessed:
 * sum(line_total) minus the goods amount the customer actually
 * owed (total - delivery/service/tip, minus tax ONLY when prices
 * exclude tax — inclusive tax already sits inside total and
 * line_total, so subtracting it invents a discount equal to the
 * tax, which allocation then subtracts again as allocatedTax). Old invoices are NOT rewritten; readers that
 * backfill NULL net pricing use this derivation so they stop
 * double-counting, and stored wrong net lines stay as history
 * (impact report: docs/reviews/VAN_LINE_DISCOUNT_DOUBLE_COUNT_20261228.md).
 */
export function deriveInvoiceLevelDiscount(input: {
  sale: {
    total?: unknown;
    tax_amount?: unknown;
    delivery_fee?: unknown;
    service_charge?: unknown;
    tip_amount?: unknown;
    prices_include_tax?: unknown;
  };
  lines: Array<{ line_total?: unknown; lineTotal?: unknown }>;
  digits: MoneyDigits;
}): number {
  const scale = 10 ** input.digits;
  const round = (value: number) => Math.round(Number(value || 0) * scale) / scale;
  const lineSum = input.lines.reduce((sum, line) => sum + Number(line.line_total ?? line.lineTotal ?? 0), 0);
  const goodsOwed =
    Number(input.sale.total || 0) -
    Number(input.sale.delivery_fee || 0) -
    Number(input.sale.service_charge || 0) -
    Number(input.sale.tip_amount || 0) -
    (Boolean(input.sale.prices_include_tax) ? 0 : Number(input.sale.tax_amount || 0));
  return Math.max(0, round(lineSum - goodsOwed));
}

/** Legacy backfill allocation for stored sale lines (invoice-level discount only). */
export function allocateLegacySaleLines(
  sale: {
    total?: unknown;
    tax_amount?: unknown;
    delivery_fee?: unknown;
    service_charge?: unknown;
    tip_amount?: unknown;
    prices_include_tax?: unknown;
  },
  saleItems: Array<{ line_total?: unknown; qty?: unknown }>,
  digits: MoneyDigits,
): AllocatedInvoiceLine[] {
  return allocateInvoiceDiscount({
    lines: saleItems.map((line) => ({ lineTotal: Number(line.line_total || 0), qty: Number(line.qty || 0) })),
    invoiceDiscount: deriveInvoiceLevelDiscount({ sale, lines: saleItems, digits }),
    invoiceTax: Number(sale.tax_amount || 0),
    pricesIncludeTax: sale.prices_include_tax === true,
    digits,
  });
}
