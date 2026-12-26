import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { resolvePortalTokenSecret } from '../../../../core/auth/utils/portal-token';

/**
 * The server signs the prices it delivers to a rep phone, and the phone
 * returns them with a sale. That is how the sale writer can tell a price
 * the phone really received from one it made up: product edits keep no
 * price history. Every signature binds the tenant, the rep and the trip,
 * and covers values the server canonicalises itself (never the phone's
 * key order). No cost or margin is ever part of the signed data.
 */

const PURPOSE = 'van-price-proof-v1';

export interface VanPriceProofScope {
  tenantId: string;
  repId: number;
  tripId: number;
}

const num = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const optionalNum = (value: unknown) => (value === null || value === undefined ? null : num(value));
const optionalText = (value: unknown) => (value ? String(value) : null);
const rows = (value: unknown): any[] => (Array.isArray(value) ? value : []);

export function canonicalPriceItem(item: any) {
  return {
    productId: num(item?.productId),
    baseRetailPrice: num(item?.baseRetailPrice),
    wholesalePrice: num(item?.wholesalePrice),
    halfWholesalePrice: num(item?.halfWholesalePrice),
    creditPrice: optionalNum(item?.creditPrice),
    offers: rows(item?.offers).map((offer) => ({
      offerType: String(offer?.offerType || ''),
      value: num(offer?.value),
      minQty: num(offer?.minQty),
      startDate: optionalText(offer?.startDate),
      endDate: optionalText(offer?.endDate),
      bogoBuyQty: optionalNum(offer?.bogoBuyQty),
      bogoGetQty: optionalNum(offer?.bogoGetQty),
      bogoDiscountPercent: optionalNum(offer?.bogoDiscountPercent),
      happyHourStart: optionalText(offer?.happyHourStart),
      happyHourEnd: optionalText(offer?.happyHourEnd),
      daysOfWeek: optionalText(offer?.daysOfWeek),
    })),
  };
}

export function canonicalPriceList(list: any) {
  return {
    id: num(list?.id),
    type: String(list?.type || 'percentage'),
    defaultDiscountPercent: num(list?.defaultDiscountPercent),
    isDefault: list?.isDefault === true,
    items: rows(list?.items).map((item) => ({
      productId: optionalNum(item?.productId),
      categoryId: optionalNum(item?.categoryId),
      minQuantity: num(item?.minQuantity),
      fixedPrice: optionalNum(item?.fixedPrice),
      discountPercent: optionalNum(item?.discountPercent),
    })),
  };
}

function canonicalHeader(header: any) {
  return {
    priceVersion: String(header?.priceVersion || ''),
    issuedAt: String(header?.issuedAt || ''),
    listIds: rows(header?.listIds).map(num),
    defaultListId: optionalNum(header?.defaultListId),
  };
}

function sign(scope: VanPriceProofScope, kind: 'header' | 'item' | 'list', value: unknown): string {
  const text = [PURPOSE, scope.tenantId, scope.repId, scope.tripId, kind, JSON.stringify(value)].join('|');
  return createHmac('sha256', resolvePortalTokenSecret()).update(text).digest('base64url');
}

function matches(scope: VanPriceProofScope, kind: 'header' | 'item' | 'list', value: unknown, given: unknown): boolean {
  const expected = Buffer.from(sign(scope, kind, value));
  const actual = Buffer.from(String(given || ''));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Adds `priceSig` to every inventory item and price list and returns the
 * signed header. A signing failure leaves the data unsigned: loading the
 * trip never depends on it.
 */
export function signTripPrices(scope: VanPriceProofScope, inventory: any[], priceLists: any[], issuedAt: string) {
  try {
    const items = inventory.map(canonicalPriceItem);
    const lists = priceLists.map(canonicalPriceList);
    const header = canonicalHeader({
      priceVersion: createHash('sha256').update(JSON.stringify({ items, lists })).digest('hex').slice(0, 16),
      issuedAt,
      listIds: lists.map((list) => list.id),
      defaultListId: lists.find((list) => list.isDefault)?.id ?? null,
    });
    const headerSig = sign(scope, 'header', header);
    const itemSigs = items.map((item) => sign(scope, 'item', item));
    const listSigs = lists.map((list) => sign(scope, 'list', list));
    inventory.forEach((item, index) => (item.priceSig = itemSigs[index]));
    priceLists.forEach((list, index) => (list.priceSig = listSigs[index]));
    return { ...header, sig: headerSig };
  } catch {
    return undefined;
  }
}

export interface VerifiedVanPriceProof {
  header: ReturnType<typeof canonicalHeader>;
  items: Map<number, ReturnType<typeof canonicalPriceItem>>;
  list: ReturnType<typeof canonicalPriceList> | null;
}

/** null for anything missing, unparsable, forged or from another scope. */
export function verifyVanPriceProof(scope: VanPriceProofScope, raw: unknown): VerifiedVanPriceProof | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const proof = JSON.parse(raw);
    const header = canonicalHeader(proof?.header);
    if (!matches(scope, 'header', header, proof?.header?.sig)) return null;
    const items: VerifiedVanPriceProof['items'] = new Map();
    for (const entry of rows(proof?.items)) {
      const item = canonicalPriceItem(entry);
      if (!matches(scope, 'item', item, entry?.priceSig)) return null;
      items.set(item.productId, item);
    }
    let list: VerifiedVanPriceProof['list'] = null;
    if (proof?.list) {
      list = canonicalPriceList(proof.list);
      if (!matches(scope, 'list', list, proof.list.priceSig)) return null;
    }
    return { header, items, list };
  } catch {
    return null;
  }
}
