import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database } from '../../../database/database.types';
import { currencyMoneyDigits, roundMoney, type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';

/**
 * INV-VAN-PRICE-LIST-WIRING: the price-list resolution core, extracted
 * as pure functions of a queryable so the preview endpoint, the POS
 * sale path and the van sale path all run ONE computation (repo rule:
 * engines are extracted and imported identically by service and
 * tests, never re-implemented per caller).
 *
 * Resolution order (pinned): the customer's assigned list when it
 * exists AND is active; otherwise the tenant's active default list;
 * otherwise no list (base price). An assigned list that was deleted
 * or deactivated falls through to the default list instead of
 * failing the sale — the assignment is preserved on the customer
 * (re-activating the list restores it) and the engine resolves it as
 * "no list" for this sale.
 *
 * The context is resolved ONCE per sale (one customer read + at most
 * two list reads) and passed per line; only the per-product list-item
 * read runs per line. A pool-handle read must never run inside an
 * open transaction (PGlite single-connection deadlock): sale paths
 * resolve the context on the transaction handle just before the item
 * loop (van) or on the sale transaction (POS).
 */

export type PriceListContext = {
  priceListId: number;
  defaultDiscountPercent: number;
  name: string;
  type?: 'percentage' | 'fixed_override' | 'markup_cost' | string | null;
  /** S2 closure: list author/editor for the own-list POS floor. */
  createdBy?: number | null;
  updatedBy?: number | null;
} | null;

export type PriceListItemSnapshot = {
  min_quantity: unknown;
  fixed_price: unknown;
  discount_percent: unknown;
  category_id?: unknown;
};

type Queryable = Kysely<Database> | Transaction<Database>;

export async function prefetchPriceListItemsByProduct(
  queryable: Queryable,
  tenantId: string,
  priceListId: number,
  productIds: number[],
): Promise<Map<number, PriceListItemSnapshot[]>> {
  const uniqueIds = Array.from(new Set(productIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  const byProduct = new Map<number, PriceListItemSnapshot[]>();
  if (!uniqueIds.length || !(priceListId > 0)) return byProduct;

  const rows = await queryable
    .selectFrom('price_list_items')
    .select(['product_id', 'min_quantity', 'fixed_price', 'discount_percent'])
    .where('tenant_id', '=', tenantId)
    .where('price_list_id', '=', priceListId)
    .where('product_id', 'in', uniqueIds)
    .orderBy('min_quantity', 'desc')
    .execute();

  for (const row of rows) {
    const pid = Number(row.product_id);
    const bucket = byProduct.get(pid);
    if (bucket) bucket.push(row);
    else byProduct.set(pid, [row]);
  }
  return byProduct;
}

/** Category rules for a whole sale in one read, highest minimum quantity first. */
export async function prefetchPriceListItemsByCategory(
  queryable: Queryable,
  tenantId: string,
  priceListId: number,
  categoryIds: number[],
): Promise<Map<number, PriceListItemSnapshot[]>> {
  const uniqueIds = Array.from(new Set(categoryIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  const byCategory = new Map<number, PriceListItemSnapshot[]>();
  if (!uniqueIds.length || !(priceListId > 0)) return byCategory;

  const rows = await queryable
    .selectFrom('price_list_items')
    .select(['category_id', 'min_quantity', 'fixed_price', 'discount_percent'])
    .where('tenant_id', '=', tenantId)
    .where('price_list_id', '=', priceListId)
    .where('product_id', 'is', null)
    .where('category_id', 'in', uniqueIds)
    .orderBy('min_quantity', 'desc')
    .execute();

  for (const row of rows) {
    const cid = Number(row.category_id);
    const bucket = byCategory.get(cid);
    if (bucket) bucket.push(row);
    else byCategory.set(cid, [row]);
  }
  return byCategory;
}

export async function resolvePriceListContext(
  queryable: Queryable,
  tenantId: string,
  customerId: number | null,
): Promise<PriceListContext> {
  let priceListId: number | null = null;
  if (customerId) {
    const cust = await queryable
      .selectFrom('customers')
      .select(['price_list_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', customerId)
      .executeTakeFirst();
    if (cust?.price_list_id) {
      priceListId = Number(cust.price_list_id);
    }
  }

  // An assigned list that is gone or inactive falls through to the
  // default list (see the header): the is_active check lives here,
  // once per sale, not per line.
  if (priceListId) {
    const assigned = await queryable
      .selectFrom('price_lists')
      .select([
        'id',
        'default_discount_percent',
        'name',
        'type',
        sql<string | null>`to_jsonb(price_lists)->>'created_by'`.as('created_by'),
        sql<string | null>`to_jsonb(price_lists)->>'updated_by'`.as('updated_by'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', priceListId)
      .where('is_active', '=', true)
      .executeTakeFirst();
    if (assigned) {
      return {
        priceListId: Number(assigned.id),
        defaultDiscountPercent: Number(assigned.default_discount_percent || 0),
        name: String(assigned.name || ''),
        type: (assigned as { type?: string | null }).type ?? 'percentage',
        createdBy: (assigned as { created_by?: string | null }).created_by
          ? Number((assigned as { created_by?: string | null }).created_by)
          : null,
        updatedBy: (assigned as { updated_by?: string | null }).updated_by
          ? Number((assigned as { updated_by?: string | null }).updated_by)
          : null,
      };
    }
    priceListId = null;
  }

  const defaultList = await queryable
    .selectFrom('price_lists')
    .select([
      'id',
      'default_discount_percent',
      'name',
      'type',
      sql<string | null>`to_jsonb(price_lists)->>'created_by'`.as('created_by'),
      sql<string | null>`to_jsonb(price_lists)->>'updated_by'`.as('updated_by'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('is_default', '=', true)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (defaultList) {
    return {
      priceListId: Number(defaultList.id),
      defaultDiscountPercent: Number(defaultList.default_discount_percent || 0),
      name: String(defaultList.name || ''),
      type: (defaultList as { type?: string | null }).type ?? 'percentage',
      createdBy: (defaultList as { created_by?: string | null }).created_by
        ? Number((defaultList as { created_by?: string | null }).created_by)
        : null,
      updatedBy: (defaultList as { updated_by?: string | null }).updated_by
        ? Number((defaultList as { updated_by?: string | null }).updated_by)
        : null,
    };
  }
  return null;
}

export async function resolveListEffectivePrice(
  queryable: Queryable,
  tenantId: string,
  context: PriceListContext,
  productId: number,
  quantity: number,
  basePrice: number,
  options?: {
    paymentTerms?: 'cash' | 'credit';
    prefetchedCreditPrice?: number | null;
    prefetchedListItems?: PriceListItemSnapshot[];
    prefetchedCategoryItems?: PriceListItemSnapshot[];
    categoryId?: number | null;
    costPrice?: number | null;
  },
  moneyDigits?: MoneyDigits,
): Promise<{
  effectivePrice: number;
  discountPercent: number;
  appliedRule: string;
  priceListId: number | null;
  priceListName?: string;
  /** Tier base actually discounted from, after the credit re-base. */
  basePrice: number;
}> {
  const digits: MoneyDigits = moneyDigits ?? currencyMoneyDigits(await tenantBaseCurrency(queryable, tenantId));

  // The credit branch re-bases to the product's credit price when the
  // sale is on credit terms. Sale paths pass the tier price as the
  // base and pass paymentTerms 'cash' for wholesale-typed customers,
  // so the wholesale-beats-credit precedence survives this branch.
  if (options?.paymentTerms === 'credit') {
    if (options.prefetchedCreditPrice !== undefined) {
      if (options.prefetchedCreditPrice != null && Number(options.prefetchedCreditPrice) > 0) {
        basePrice = Number(options.prefetchedCreditPrice);
      }
    } else {
      const prod = await queryable
        .selectFrom('products')
        .select(['credit_price'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', productId)
        .executeTakeFirst();
      if (prod?.credit_price != null && Number(prod.credit_price) > 0) {
        basePrice = Number(prod.credit_price);
      }
    }
  }

  if (!context) {
    return {
      effectivePrice: basePrice,
      discountPercent: 0,
      appliedRule: 'none',
      priceListId: null,
      basePrice,
    };
  }

  // The highest-minimum-quantity item matching this product wins; if no
  // product-specific rule matches, check category-level rules (category_id).
  const specificItem =
    options?.prefetchedListItems !== undefined
      ? options.prefetchedListItems.find((entry) => Number(entry.min_quantity ?? 0) <= quantity)
      : await queryable
          .selectFrom('price_list_items')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('price_list_id', '=', context.priceListId)
          .where('product_id', '=', productId)
          .where('min_quantity', '<=', quantity)
          .orderBy('min_quantity', 'desc')
          .executeTakeFirst();

  let matchedItem: PriceListItemSnapshot | undefined = specificItem;
  let matchedByCategory = false;

  if (!matchedItem) {
    let resolvedCategoryId: number | null =
      options?.categoryId !== undefined
        ? options.categoryId != null && Number(options.categoryId) > 0
          ? Number(options.categoryId)
          : null
        : null;
    if (options?.categoryId === undefined) {
      try {
        const prodCat = await (queryable as unknown as Kysely<Record<string, Record<string, unknown>>>)
          .selectFrom('products')
          .select(['category_id'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', productId)
          .executeTakeFirst();
        if (prodCat?.category_id != null && Number(prodCat.category_id) > 0) {
          resolvedCategoryId = Number(prodCat.category_id);
        }
      } catch {
        // Minimal schema without products.category_id — skip category rule lookup
      }
    }
    if (resolvedCategoryId != null && resolvedCategoryId > 0) {
      const catItem =
        options?.prefetchedCategoryItems !== undefined
          ? options.prefetchedCategoryItems.find((entry) => Number(entry.min_quantity ?? 0) <= quantity)
          : await queryable
              .selectFrom('price_list_items')
              .selectAll()
              .where('tenant_id', '=', tenantId)
              .where('price_list_id', '=', context.priceListId)
              .where('product_id', 'is', null)
              .where('category_id', '=', resolvedCategoryId)
              .where('min_quantity', '<=', quantity)
              .orderBy('min_quantity', 'desc')
              .executeTakeFirst();
      if (catItem) {
        matchedItem = catItem;
        matchedByCategory = true;
      }
    }
  }

  const isMarkupCost = context.type === 'markup_cost';
  const resolveUnitCost = async (): Promise<number> => {
    if (options?.costPrice !== undefined && options.costPrice != null) {
      return Math.max(0, Number(options.costPrice));
    }
    try {
      const prodCost = await (queryable as unknown as Kysely<Record<string, Record<string, unknown>>>)
        .selectFrom('products')
        .select(['cost_price'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', productId)
        .executeTakeFirst();
      return Math.max(0, Number(prodCost?.cost_price || 0));
    } catch {
      return 0;
    }
  };

  if (matchedItem) {
    if (matchedItem.fixed_price != null && Number(matchedItem.fixed_price) >= 0) {
      return {
        effectivePrice: Number(matchedItem.fixed_price),
        discountPercent: basePrice > 0 ? Math.round((1 - Number(matchedItem.fixed_price) / basePrice) * 100) : 0,
        appliedRule: matchedByCategory ? 'category_fixed_price' : 'product_fixed_price',
        priceListId: context.priceListId,
        priceListName: context.name,
        basePrice,
      };
    }
    if (matchedItem.discount_percent != null && Number(matchedItem.discount_percent) > 0) {
      const pct = isMarkupCost
        ? Math.min(1000, Number(matchedItem.discount_percent))
        : Math.min(90, Number(matchedItem.discount_percent));
      if (isMarkupCost) {
        const unitCost = await resolveUnitCost();
        if (unitCost > 0) {
          return {
            effectivePrice: roundMoney(unitCost * (1 + pct / 100), digits),
            discountPercent: 0,
            appliedRule: matchedByCategory ? 'category_markup_cost' : 'product_markup_cost',
            priceListId: context.priceListId,
            priceListName: context.name,
            basePrice,
          };
        }
      }
      const finalPrice = Math.max(0, basePrice * (1 - pct / 100));
      return {
        effectivePrice: roundMoney(finalPrice, digits),
        discountPercent: pct,
        appliedRule: matchedByCategory ? 'category_discount' : 'product_discount',
        priceListId: context.priceListId,
        priceListName: context.name,
        basePrice,
      };
    }
  }

  // Fallback to the list's default discount / markup percentage.
  const defaultPct = isMarkupCost
    ? Math.min(1000, context.defaultDiscountPercent)
    : Math.min(90, context.defaultDiscountPercent);
  if (defaultPct > 0) {
    if (isMarkupCost) {
      const unitCost = await resolveUnitCost();
      if (unitCost > 0) {
        return {
          effectivePrice: roundMoney(unitCost * (1 + defaultPct / 100), digits),
          discountPercent: 0,
          appliedRule: 'list_default_markup_cost',
          priceListId: context.priceListId,
          priceListName: context.name,
          basePrice,
        };
      }
    }
    const finalPrice = Math.max(0, basePrice * (1 - defaultPct / 100));
    return {
      effectivePrice: roundMoney(finalPrice, digits),
      discountPercent: defaultPct,
      appliedRule: 'list_default_discount',
      priceListId: context.priceListId,
      priceListName: context.name,
      basePrice,
    };
  }

  return {
    effectivePrice: basePrice,
    discountPercent: 0,
    appliedRule: 'list_no_discount',
    priceListId: context.priceListId,
    priceListName: context.name,
    basePrice,
  };
}
