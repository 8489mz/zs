/*
 * The one place that works out what a sale line is allowed to cost.
 * Sale creation, sale edit and held drafts all call it, so the three
 * judge a price the same way.
 *
 * Rules:
 * - the tier comes from the stored customer type;
 * - the customer's price list (or the tenant default) prices the line
 *   when a rule matches;
 * - on the retail tier a public offer and the list never stack: the
 *   lower of the two is allowed, and a line the offer wins is not
 *   judged as a list line;
 * - wholesale, half-wholesale and credit tiers ignore public offers.
 */
import { exactBaseQty } from '../../../common/utils/unit-base-qty.util';
import type { Kysely, Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { MoneyDigits } from '../../../common/utils/money-minor-units.engine';
import { evaluateAppliedPriceListLine, priceListIsOwn } from '../engines/price-list-discount-cap.engine';
import {
  prefetchPriceListItemsByCategory,
  prefetchPriceListItemsByProduct,
  resolveListEffectivePrice,
  resolvePriceListContext,
  type PriceListContext,
  type PriceListItemSnapshot,
} from '../engines/price-list-resolution.engine';
import { calculateAllowedSaleUnitPrice, roundSaleResidual } from '../helpers/sales-write.helper';

export type SaleTier = 'retail' | 'wholesale' | 'half_wholesale' | 'credit';

export interface SaleLineProductRow {
  id: number | string;
  retail_price?: unknown;
  wholesale_price?: unknown;
  half_wholesale_price?: unknown;
  credit_price?: unknown;
  cost_price?: unknown;
  category_id?: unknown;
}

export interface SaleListLookup {
  context: PriceListContext;
  itemsByProduct: Map<number, PriceListItemSnapshot[]>;
  itemsByCategory: Map<number, PriceListItemSnapshot[]>;
}

export interface SaleLinePrice {
  priceType: SaleTier;
  unitMultiplier: number;
  /** Tier price of one sold unit, before any list or offer. */
  catalogUnitPrice: number;
  allowedUnitPrice: number;
  /** Allowed price with no price list at all (tier and offers only). */
  unlistedUnitPrice: number;
  /** A list rule matched the line, whether or not it won. */
  listMatched: boolean;
  /** Set only when the list is what prices the line; per base unit. */
  appliedList: { basePrice: number; effectivePrice: number; appliedRule: string } | null;
  listContext: PriceListContext;
}

export function saleTierForCustomer(customerType: unknown): SaleTier {
  return customerType === 'wholesale' || customerType === 'half_wholesale' || customerType === 'credit'
    ? customerType
    : 'retail';
}

export function saleTierBasePrice(tier: SaleTier, product: SaleLineProductRow): number {
  const value =
    tier === 'wholesale'
      ? product.wholesale_price || product.retail_price
      : tier === 'half_wholesale'
        ? product.half_wholesale_price || product.wholesale_price || product.retail_price
        : tier === 'credit'
          ? product.credit_price || product.retail_price
          : product.retail_price;
  return Number(value) || 0;
}

/** Resolves the sale's list and its rules once, so no line queries it again. */
export async function loadSaleListLookup(
  trx: Kysely<Database> | Transaction<Database>,
  tenantId: string,
  customerId: number | null | undefined,
  products: ReadonlyArray<SaleLineProductRow>,
): Promise<SaleListLookup> {
  const context = await resolvePriceListContext(trx, tenantId, customerId ? Number(customerId) : null);
  if (!context) return { context, itemsByProduct: new Map(), itemsByCategory: new Map() };
  const itemsByProduct = await prefetchPriceListItemsByProduct(
    trx,
    tenantId,
    context.priceListId,
    products.map((product) => Number(product.id)),
  );
  const itemsByCategory = await prefetchPriceListItemsByCategory(
    trx,
    tenantId,
    context.priceListId,
    products.map((product) => Number(product.category_id || 0)),
  );
  return { context, itemsByProduct, itemsByCategory };
}

export async function resolveSaleLineAllowedPrice(params: {
  trx: Kysely<Database> | Transaction<Database>;
  tenantId: string;
  customerType: unknown;
  paymentType: unknown;
  lookup: SaleListLookup;
  product: SaleLineProductRow;
  unitMultiplier: number;
  offers: Parameters<typeof calculateAllowedSaleUnitPrice>[0]['offers'];
  qty: number;
  now?: Date;
  businessTimezone: string;
  moneyDigits: MoneyDigits;
}): Promise<SaleLinePrice> {
  const { product, lookup, moneyDigits, qty } = params;
  const priceType = saleTierForCustomer(params.customerType);
  const unitMultiplier = Math.max(0.0001, Number(params.unitMultiplier || 1));
  const tierBase = saleTierBasePrice(priceType, product);
  // Wholesale beats credit terms: the engine's credit re-base never applies to it.
  const paymentTerms =
    params.customerType === 'wholesale' ? 'cash' : params.paymentType === 'credit' ? 'credit' : 'cash';
  const productId = Number(product.id);
  const categoryId = product.category_id != null ? Number(product.category_id) : null;
  const listPrice = await resolveListEffectivePrice(
    params.trx,
    params.tenantId,
    lookup.context,
    productId,
    exactBaseQty(qty, unitMultiplier),
    tierBase,
    {
      paymentTerms,
      prefetchedCreditPrice: product.credit_price != null ? Number(product.credit_price) : null,
      prefetchedListItems: lookup.itemsByProduct.get(productId) || [],
      prefetchedCategoryItems: lookup.itemsByCategory.get(categoryId || 0) || [],
      categoryId,
      costPrice: Number(product.cost_price || 0),
    },
    moneyDigits,
  );
  const priceInput = {
    retailPrice: product.retail_price as number | string | null,
    wholesalePrice: product.wholesale_price as number | string | null,
    halfWholesalePrice: product.half_wholesale_price as number | string | null,
    creditPrice: product.credit_price as number | string | null,
    priceType,
    offers: params.offers,
    qty,
    unitMultiplier,
    now: params.now,
    businessTimezone: params.businessTimezone,
    moneyDigits,
  };
  const catalogUnitPrice = roundSaleResidual(tierBase * unitMultiplier, moneyDigits);
  const unlistedUnitPrice = calculateAllowedSaleUnitPrice(priceInput);
  const listMatched = listPrice.appliedRule !== 'none';
  const listUnitPrice = listMatched
    ? calculateAllowedSaleUnitPrice({ ...priceInput, listEffectivePrice: listPrice.effectivePrice })
    : null;
  const offerWins =
    listUnitPrice !== null &&
    priceType === 'retail' &&
    unlistedUnitPrice < catalogUnitPrice &&
    unlistedUnitPrice <= listUnitPrice;
  const listWins = listUnitPrice !== null && !offerWins;
  return {
    priceType,
    unitMultiplier,
    catalogUnitPrice,
    allowedUnitPrice: listWins ? listUnitPrice : unlistedUnitPrice,
    unlistedUnitPrice,
    listMatched: listMatched && listPrice.appliedRule !== 'list_no_discount',
    appliedList: listWins
      ? {
          basePrice: listPrice.basePrice,
          effectivePrice: listPrice.effectivePrice,
          appliedRule: listPrice.appliedRule,
        }
      : null,
    listContext: lookup.context,
  };
}

/**
 * A line sent at the untouched catalogue price while a list or a better
 * offer under it applies takes the allowed price instead.
 */
export function adoptListUnitPrice(price: SaleLinePrice, sentUnitPrice: number): number {
  const untouched =
    price.listMatched &&
    Math.abs(sentUnitPrice - price.catalogUnitPrice) <= 0.01 &&
    Math.abs(price.allowedUnitPrice - price.catalogUnitPrice) > 0.0001;
  return untouched ? price.allowedUnitPrice : sentUnitPrice;
}

/**
 * The list verdict on the price actually charged. A list line above the
 * discount cap or below the selling floor, or a list the seller wrote,
 * never lowers the floor: the unlisted price stays the reference.
 */
export function judgeSaleLineList(
  price: SaleLinePrice,
  input: {
    chargedUnitPrice: number;
    costPrice: number;
    minSellingPrice: number;
    capPercent: number;
    fixedCapAmount: number | null;
    sellerUserId: number | string | null | undefined;
    /** An offline receipt collected above the allowed price is no reduction. */
    isOfflineSyncSale?: boolean;
  },
): { needsManagerPin: boolean; floorUnitPrice: number } {
  const list = price.appliedList;
  if (!list) return { needsManagerPin: false, floorUnitPrice: price.allowedUnitPrice };
  const chargedPerBaseUnit = input.chargedUnitPrice / price.unitMultiplier;
  const collectedAbove = input.isOfflineSyncSale && input.chargedUnitPrice > price.allowedUnitPrice + 0.0001;
  const verdict =
    list.appliedRule === 'list_no_discount'
      ? null
      : evaluateAppliedPriceListLine({
          basePrice: list.basePrice,
          effectivePrice: collectedAbove ? chargedPerBaseUnit : Math.min(list.effectivePrice, chargedPerBaseUnit),
          costPrice: input.costPrice,
          minSellingPrice: input.minSellingPrice,
          capPercent: input.capPercent,
          fixedCapAmount: input.fixedCapAmount,
        });
  const needsManagerPin = Boolean(verdict?.needsManagerPin);
  return {
    needsManagerPin,
    floorUnitPrice:
      needsManagerPin || priceListIsOwn(price.listContext, input.sellerUserId)
        ? price.unlistedUnitPrice
        : price.allowedUnitPrice,
  };
}
