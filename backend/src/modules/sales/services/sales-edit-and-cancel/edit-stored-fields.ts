import { roundMoney } from '../../../accounting/engines/money-minor-units.engine';
import type { NormalizedSalePayload, UpsertSaleDto } from '../../dto/upsert-sale.dto';

/*
 * An edit screen sends only what it shows. normalizeSalePayload turns every
 * omitted field into 0 / [] and the edit writes it back, so anything the
 * caller did not send must be inherited from the stored sale.
 */

type Row = Record<string, any>;
type Item = NormalizedSalePayload['items'][number];

export type StoredSaleCarryOver = {
  customerPhone: string | null;
  customerAddress: string | null;
  /** Keeps the invoice's own modifiers at the price they were sold at. */
  approvedModifierPrices?: Record<string, number>;
};

function parseJson(value: unknown): any {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value || '[]');
  } catch {
    return [];
  }
}

const near = (a: unknown, b: unknown): boolean => Math.abs(Number(a || 0) - Number(b || 0)) < 0.000001;

function sameUnit(stored: Row, item: Item, rawUnitName: unknown): boolean {
  if (Number(stored.product_id) !== item.productId) return false;
  if (!near(stored.unit_multiplier || 1, item.unitMultiplier)) return false;
  const name = String(rawUnitName || '').trim();
  return !name || !stored.unit_name || String(stored.unit_name).trim() === name;
}

/** Exact price matches claim their lines first; each stored line is used once. */
function matchStoredLines(rawItems: Row[], items: Item[], storedItems: Row[]): Array<Row | undefined> {
  const free = new Set(storedItems);
  const matches: Array<Row | undefined> = items.map((item, index) => {
    const hit = [...free].find(
      (line) => sameUnit(line, item, rawItems[index]?.unitName) && near(line.unit_price, item.price),
    );
    if (hit) free.delete(hit);
    return hit;
  });
  items.forEach((item, index) => {
    if (matches[index]) return;
    const candidates = [...free].filter((line) => sameUnit(line, item, rawItems[index]?.unitName));
    if (candidates.length !== 1) return;
    matches[index] = candidates[0];
    free.delete(candidates[0]);
  });
  return matches;
}

function inheritModifiers(raw: Row, item: Item, stored: Row, approved: Record<string, number>): void {
  const inherit = raw.modifiers === undefined;
  const value = parseJson(stored.modifiers);
  const envelope = value && !Array.isArray(value) && value.offer ? value : null;
  const mods: Row[] = envelope ? envelope.mods || [] : Array.isArray(value) ? value : [];
  if (inherit) item.modifiers = mods.map((mod) => ({ ...mod }));
  for (const mod of mods) {
    const optionId = Number(mod.optionId || mod.option_id || 0);
    const productId = Number(mod.productId || mod.componentProductId || mod.component_product_id || 0);
    const key = optionId > 0 ? `option:${optionId}` : productId > 0 ? `product:${productId}` : '';
    if (key && mod.price != null) approved[key] = Number(mod.price);
  }
  const offer = envelope?.offer;
  if (!offer) return;
  if (raw.originalPrice === undefined && offer.originalPrice) item.originalPrice = Number(offer.originalPrice);
  if (raw.offerDiscount === undefined && offer.offerDiscount) item.offerDiscount = Number(offer.offerDiscount);
  if (raw.offerName === undefined && offer.offerName) item.offerName = String(offer.offerName);
}

export function fillOmittedFieldsFromStoredSale(params: {
  payload: UpsertSaleDto;
  normalized: NormalizedSalePayload;
  sale: Row;
  storedItems: Row[];
  moneyDigits: 2 | 3;
}): StoredSaleCarryOver {
  const { normalized, sale, storedItems, moneyDigits } = params;
  const raw = params.payload as unknown as Row;
  const sameCustomer = Number(sale.customer_id || 0) === Number(normalized.customerId || 0);

  if (raw.deliveryFee === undefined) normalized.deliveryFee = Number(sale.delivery_fee || 0);
  if (raw.tipAmount === undefined) normalized.tipAmount = Number(sale.tip_amount || 0);
  if (raw.serviceCharge === undefined) normalized.serviceCharge = Number(sale.service_charge || 0);
  if (raw.orderType === undefined) normalized.orderType = sale.order_type || null;
  if (raw.tableNumber === undefined) normalized.tableNumber = sale.table_number || null;
  if (raw.collectionStatus === undefined) normalized.collectionStatus = sale.collection_status || undefined;
  if (raw.deliveryFeeMode === undefined) normalized.deliveryFeeMode = sale.delivery_fee_mode || undefined;
  if (raw.storeCreditUsed === undefined && sameCustomer) {
    normalized.storeCreditUsed = Number(sale.store_credit_used || 0);
  }

  const approved: Record<string, number> = {};
  const rawItems = (raw.items || []) as Row[];
  const matches = matchStoredLines(rawItems, normalized.items, storedItems);
  normalized.items.forEach((item, index) => {
    const stored = matches[index];
    const rawItem = rawItems[index] || {};
    if (!stored) return;
    inheritModifiers(rawItem, item, stored, approved);
    if (rawItem.notes === undefined && stored.notes) item.notes = String(stored.notes);
    if (rawItem.serials === undefined && near(stored.qty, item.qty)) {
      const serials = parseJson(stored.serials);
      if (Array.isArray(serials) && serials.length) item.serials = serials;
    }
    if (rawItem.lineDiscount === undefined && Number(stored.line_discount || 0) > 0) {
      const oldQty = Number(stored.qty || 0);
      const ratio = oldQty > 0 ? Math.min(1, item.qty / oldQty) : 0;
      const modsTotal = (item.modifiers || []).reduce(
        (sum: number, mod: Row) => sum + Number(mod.price || 0) * Number(mod.qty || 1),
        0,
      );
      // Never above the new gross line: the edit screen could not correct it.
      const scaled = Math.min(Number(stored.line_discount) * ratio, item.qty * (item.price + modsTotal));
      item.lineDiscount = roundMoney(scaled, moneyDigits);
    }
  });

  return {
    customerPhone:
      raw.customerPhone === undefined && sameCustomer ? sale.customer_phone || null : raw.customerPhone || null,
    customerAddress:
      raw.customerAddress === undefined && sameCustomer ? sale.customer_address || null : raw.customerAddress || null,
    approvedModifierPrices: Object.keys(approved).length ? approved : undefined,
  };
}

/** Same stored shape as createSale: offer metadata travels in an envelope. */
export function serializeSaleLineModifiers(item: {
  modifiers?: unknown;
  originalPrice?: number;
  offerDiscount?: number;
  offerName?: string;
}): string {
  if (item.originalPrice || item.offerDiscount || item.offerName) {
    return JSON.stringify({
      mods: Array.isArray(item.modifiers) ? item.modifiers : [],
      offer: { originalPrice: item.originalPrice, offerDiscount: item.offerDiscount, offerName: item.offerName },
    });
  }
  return item.modifiers ? JSON.stringify(item.modifiers) : '[]';
}
