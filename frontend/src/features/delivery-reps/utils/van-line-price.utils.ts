// The phone's copy of the van sale writer's line pricing
// (execute-field-sale-internal.ts + resolveListEffectivePrice +
// pickBestApplicableOffer). The server is the authority: any change to
// its pricing must be mirrored here and in
// backend/test/fixtures/van-line-price-cases.json, which pins both.
import type { VanStockItem, VanStockOffer } from '@/features/delivery-reps/api/van-sales/van-sales-types-a';
import type { VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import { currencyMoneyDigits, roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

export type VanPriceList = NonNullable<VanActiveTripResponse['priceLists']>[number];

export interface VanLinePriceInput {
  item: VanStockItem;
  customer?: {
    customer_type?: string | null;
    priceListId?: number | null;
  } | null;
  paymentMethod: string;
  /** Quantity in the sale unit, not in pieces. */
  qty: number;
  multiplier?: number;
  priceLists?: VanPriceList[];
  /** Server-corrected instant and tenant zone, for the offer windows. */
  now: Date;
  timezone?: string;
  digits?: MoneyDigits;
}

export interface VanLinePrice {
  /** Price of one sale unit. */
  unitPrice: number;
  /** Price of one sale unit before the applied offer. */
  originalPrice?: number;
  offerBadge?: string;
}

export function vanSaleTerms(paymentMethod: string): 'cash' | 'credit' {
  return paymentMethod === 'credit' || paymentMethod === 'split' ? 'credit' : 'cash';
}

// A stored snapshot may hold null or text where a number is expected.
const finite = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const positive = (value: unknown): number => Math.max(0, finite(value));

function zonedClock(now: Date, timezone?: string): { day: string; weekday: number; minutes: number } {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(now);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = format(timezone || 'Africa/Cairo');
  } catch {
    parts = format('Africa/Cairo');
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')),
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

function isOfferActive(offer: VanStockOffer, clock: ReturnType<typeof zonedClock>): boolean {
  if (offer.startDate && offer.startDate > clock.day) return false;
  if (offer.endDate && offer.endDate < clock.day) return false;
  if (offer.daysOfWeek?.trim()) {
    const allowed = offer.daysOfWeek
      .split(',')
      .map((d) => Number(d.trim()))
      .filter((d) => !Number.isNaN(d));
    if (allowed.length > 0 && !allowed.includes(clock.weekday)) return false;
  }
  if (offer.happyHourStart?.trim() && offer.happyHourEnd?.trim()) {
    const toMinutes = (value: string) => {
      const [h, m] = value.split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const start = toMinutes(offer.happyHourStart);
    const end = toMinutes(offer.happyHourEnd);
    if (start <= end) {
      if (clock.minutes < start || clock.minutes > end) return false;
    } else if (clock.minutes < start && clock.minutes > end) {
      return false; // overnight range
    }
  }
  return true;
}

function offerMinQty(offer: VanStockOffer): number {
  if (offer.offerType === 'bogo') {
    return Math.max(1, Number(offer.bogoBuyQty || 1)) + Math.max(1, Number(offer.bogoGetQty || 1));
  }
  return Math.max(1, Number(offer.minQty || 1));
}

function bogoTerms(offer: VanStockOffer) {
  return {
    buy: Math.max(1, Number(offer.bogoBuyQty || 1)),
    get: Math.max(1, Number(offer.bogoGetQty || 1)),
    pct: Math.min(100, Math.max(0, Number(offer.bogoDiscountPercent ?? (finite(offer.value) || 100)))),
  };
}

/** Mirrors calculateOfferAdjustedPrice: used only to RANK offers. */
function rankingPrice(base: number, offer: VanStockOffer, qty: number, digits: MoneyDigits): number {
  const value = finite(offer.value);
  const round = (n: number) => roundMoneyValue(n, digits);
  const q = Math.max(1, qty || 1);
  if (offer.offerType === 'percent' && value > 0) return round(Math.max(0, base - (base * value) / 100));
  if (offer.offerType === 'fixed' && value > 0) return round(Math.max(0, base - value));
  if (offer.offerType === 'price') return round(Math.max(0, value));
  if (offer.offerType === 'bundle') {
    const minQty = Math.max(1, Number(offer.minQty || 1));
    if (q < minQty) return round(base);
    return round((Math.floor(q / minQty) * value + (q % minQty) * base) / q);
  }
  if (offer.offerType === 'bogo') {
    const { buy, get, pct } = bogoTerms(offer);
    const cycle = buy + get;
    if (q < cycle) return round(base);
    const free = Math.floor(q / cycle) * get + Math.max(0, (q % cycle) - buy);
    return round(Math.max(0, q * base - (free * base * pct) / 100) / q);
  }
  return round(base);
}

function pickOffer(
  offers: VanStockOffer[],
  input: VanLinePriceInput,
  baseUnitPrice: number,
  digits: MoneyDigits,
): VanStockOffer | undefined {
  const clock = zonedClock(input.now, input.timezone);
  const qty = Math.max(1, Number(input.qty || 1));
  return offers
    .filter((o) => isOfferActive(o, clock) && qty >= offerMinQty(o))
    .sort(
      (a, b) =>
        rankingPrice(baseUnitPrice, a, qty, digits) - rankingPrice(baseUnitPrice, b, qty, digits) ||
        offerMinQty(b) - offerMinQty(a) ||
        Number(b.value || 0) - Number(a.value || 0),
    )[0];
}

/** Mirrors the writer's matchingOffer block: it derives from the PIECE base, then multiplies. */
function offerUnitPrice(
  offer: VanStockOffer,
  base: number,
  qty: number,
  multiplier: number,
  digits: MoneyDigits,
): number | null {
  const value = finite(offer.value);
  const round = (n: number) => roundMoneyValue(n, digits);
  if (offer.offerType === 'percent' && value > 0) {
    return round(Math.max(0, round(base * (1 - value / 100))) * multiplier);
  }
  if (offer.offerType === 'fixed' && value > 0) return round(Math.max(0, round(base - value)) * multiplier);
  if (offer.offerType === 'price' && value > 0) return round(value * multiplier);
  if (offer.offerType === 'bundle' && value > 0) {
    const minQty = Math.max(1, Number(offer.minQty || 1));
    const total = Math.floor(qty / minQty) * value + (qty % minQty) * base;
    return round((total / qty) * multiplier);
  }
  if (offer.offerType === 'bogo') {
    const { buy, get, pct } = bogoTerms(offer);
    const cycle = buy + get;
    if (qty < cycle) return null;
    const free = Math.floor(qty / cycle) * get + Math.max(0, (qty % cycle) - buy);
    const net = Math.max(0, qty * base - free * base * (pct / 100));
    return round((net / qty) * multiplier);
  }
  return null;
}

function offerBadgeText(offer: VanStockOffer): string {
  const value = finite(offer.value);
  if (offer.offerType === 'percent') return `خصم ${value}%`;
  if (offer.offerType === 'fixed') return `خصم ${value} ج.م`;
  if (offer.offerType === 'bundle') return `باقة ${offerMinQty(offer)} قطع بسعر ${value}`;
  if (offer.offerType === 'bogo') {
    const { buy, get, pct } = bogoTerms(offer);
    return pct === 100 ? `اشتري ${buy} واحصل على ${get} مجاناً` : `اشتري ${buy} و${get} بخصم ${pct}%`;
  }
  return 'سعر عرض خاص';
}

/**
 * The price of one base piece under a price list.
 * Category rules are ignored on purpose: the sale writer does not read
 * the product's category, so it never applies them. If the writer is
 * fixed, fix both together.
 */
function listPiecePrice(
  list: VanPriceList,
  item: VanStockItem,
  base: number,
  pieces: number,
  digits: MoneyDigits,
): number {
  const rule = list.items
    .filter((r) => r.productId === item.productId && r.minQuantity <= pieces)
    .sort((a, b) => b.minQuantity - a.minQuantity)[0];
  if (rule?.fixedPrice != null && rule.fixedPrice >= 0) return Number(rule.fixedPrice);

  const isMarkupCost = list.type === 'markup_cost';
  // The rep response carries no cost: markup lists arrive as ready
  // fixed prices. An older snapshot may still hold the cost.
  const unitCost = Math.max(0, Number(item.costPrice || 0));
  const rulePct = Number(rule?.discountPercent || 0);
  const pct = Math.min(isMarkupCost ? 1000 : 90, rulePct > 0 ? rulePct : Number(list.defaultDiscountPercent || 0));
  if (!(pct > 0)) return base;
  if (isMarkupCost && unitCost > 0) return roundMoneyValue(unitCost * (1 + pct / 100), digits);
  return roundMoneyValue(Math.max(0, base * (1 - pct / 100)), digits);
}

export function resolveVanLinePrice(input: VanLinePriceInput): VanLinePrice {
  const { item, customer } = input;
  const digits = input.digits ?? currencyMoneyDigits(getGlobalSystemCurrency());
  const multiplier = positive(input.multiplier) || 1;
  const qty = positive(input.qty) || 1;
  const type = customer?.customer_type;
  const creditTerms = vanSaleTerms(input.paymentMethod) === 'credit';
  // An older server or snapshot sends no offers: retailPrice (offer
  // included) is then the retail base and no offer logic runs.
  const legacy = !Array.isArray(item.offers);
  const retail = (legacy ? 0 : positive(item.baseRetailPrice)) || positive(item.retailPrice);
  // Without the half-wholesale tier (old data) such a customer keeps retail.
  const hasHalfTier = !legacy && item.halfWholesalePrice != null;
  const wholesale = positive(item.wholesalePrice);
  const credit = creditTerms ? positive(item.creditPrice) : 0;

  let base: number;
  if (type === 'wholesale' && wholesale) base = wholesale;
  else if (type === 'half_wholesale' && hasHalfTier) base = positive(item.halfWholesalePrice) || wholesale || retail;
  else base = (type === 'half_wholesale' ? 0 : credit) || retail;

  const lists = input.priceLists || [];
  const assignedId = customer?.priceListId != null ? Number(customer.priceListId) : null;
  const list = (assignedId ? lists.find((l) => l.id === assignedId) : undefined) || lists.find((l) => l.isDefault);

  if (list) {
    // A list replaces the offers entirely, and on credit terms it
    // discounts from the credit price (never for a wholesale customer).
    const listBase = type !== 'wholesale' && credit ? credit : base;
    const piece = listPiecePrice(list, item, listBase, Math.max(1, exactBaseQty(qty, multiplier)), digits);
    return { unitPrice: roundMoneyValue(piece * multiplier, digits) };
  }

  const baseUnitPrice = roundMoneyValue(base * multiplier, digits);
  if (legacy) {
    const offerIncluded = base === retail && Number(item.originalPrice || 0) > retail;
    return offerIncluded
      ? {
          unitPrice: baseUnitPrice,
          originalPrice: roundMoneyValue(Number(item.originalPrice) * multiplier, digits),
          offerBadge: item.offerBadge,
        }
      : { unitPrice: baseUnitPrice };
  }

  const offer = pickOffer(item.offers || [], input, baseUnitPrice, digits);
  const offered = offer ? offerUnitPrice(offer, base, qty, multiplier, digits) : null;
  if (!offer || offered == null) return { unitPrice: baseUnitPrice };
  return {
    unitPrice: offered,
    originalPrice: baseUnitPrice > offered ? baseUnitPrice : undefined,
    offerBadge: offerBadgeText(offer),
  };
}
