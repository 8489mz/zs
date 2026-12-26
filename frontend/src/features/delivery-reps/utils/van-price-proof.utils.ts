/*
 * The server signs the prices it delivers; a sale returns them so an
 * invoice made before an update can post at the price the rep charged.
 * The same delivered data also tells the rep when prices changed.
 */
import type { VanActiveTripResponse, VanStockItem } from '@/features/delivery-reps/api/van-sales.api';

type PriceList = NonNullable<VanActiveTripResponse['priceLists']>[number];

/**
 * The proof sent with a sale, taken from the data that priced its cart:
 * the signed header, the sold products and the one list that priced the
 * customer. undefined when the trip arrived unsigned.
 */
export function buildVanPriceProof(
  data: VanActiveTripResponse | undefined,
  sale: { customerId?: number | null; items: Array<{ productId: number }> },
): string | undefined {
  const header = data?.priceProof;
  if (!data || !header?.sig) return undefined;
  const sold = new Set(sale.items.map((line) => Number(line.productId)));
  const items = (data.inventory || [])
    .filter((item) => item.priceSig && sold.has(Number(item.productId)))
    .map((item) => ({
      productId: item.productId,
      baseRetailPrice: item.baseRetailPrice,
      wholesalePrice: item.wholesalePrice,
      halfWholesalePrice: item.halfWholesalePrice,
      creditPrice: item.creditPrice,
      offers: item.offers,
      priceSig: item.priceSig,
    }));
  // The same choice resolveVanLinePrice makes: assigned, else default.
  const customer = sale.customerId ? (data.customers || []).find((c) => Number(c.id) === sale.customerId) : undefined;
  const assignedId = customer?.priceListId != null ? Number(customer.priceListId) : null;
  const lists = data.priceLists || [];
  const list = (assignedId ? lists.find((l) => l.id === assignedId) : undefined) || lists.find((l) => l.isDefault);
  return JSON.stringify({ header, items, list: list ?? null });
}

const itemPrices = (item: VanStockItem) =>
  JSON.stringify([
    Number(item.baseRetailPrice ?? 0),
    Number(item.wholesalePrice ?? 0),
    Number(item.halfWholesalePrice ?? 0),
    item.creditPrice ?? null,
    (item.offers || []).map((offer) => JSON.stringify(offer)).sort(),
  ]);

/** A list's rules for the products both fetches carry; loading or selling out is not a price change. */
const listRules = (list: PriceList, products: Set<number>) =>
  JSON.stringify([
    list.type,
    Number(list.defaultDiscountPercent ?? 0),
    (list.items || [])
      .filter((rule) => rule.productId != null && products.has(Number(rule.productId)))
      .map((rule) => [rule.productId, rule.minQuantity, rule.fixedPrice, rule.discountPercent].join(':'))
      .sort(),
  ]);

/** True when the same trip arrives with a price, offer or list rule changed. */
export function didVanPricesChange(
  previous: VanActiveTripResponse | null | undefined,
  next: VanActiveTripResponse | null | undefined,
): boolean {
  const before = previous?.priceProof?.priceVersion;
  const after = next?.priceProof?.priceVersion;
  if (!previous || !next || !before || !after || before === after) return false;
  if (previous.trip?.id !== next.trip?.id) return false;

  const earlier = new Map((previous.inventory || []).map((item) => [Number(item.productId), item]));
  const common = new Set<number>();
  for (const item of next.inventory || []) {
    const old = earlier.get(Number(item.productId));
    if (!old) continue;
    common.add(Number(item.productId));
    if (itemPrices(old) !== itemPrices(item)) return true;
  }

  const oldLists = previous.priceLists || [];
  const newLists = next.priceLists || [];
  if (oldLists.find((l) => l.isDefault)?.id !== newLists.find((l) => l.isDefault)?.id) return true;
  return newLists.some((list) => {
    const old = oldLists.find((l) => l.id === list.id);
    return Boolean(old) && listRules(old!, common) !== listRules(list, common);
  });
}
