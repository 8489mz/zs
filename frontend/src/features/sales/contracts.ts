import type { Sale, SaleItem } from '@/types/domain';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits, roundMoneyValue } from '@/shared/utils/money';

export function buildSaleCancelReason(docNo?: string) {
  return `إلغاء فاتورة البيع ${docNo || ''}`.trim();
}

/* INV-SALE-EDIT-KEEP-LINE-DATA: the backend keeps the stored value of any
 * OMITTED field, so line extras are carried only when the loaded sale item
 * actually had them, and a key is never sent as a made-up default. */
export interface SaleEditItem {
  productId: string;
  qty: number;
  price: number;
  unitName: string;
  unitMultiplier: number;
  priceType: string;
  originalPrice?: number;
  offerDiscount?: number;
  offerName?: string;
  lineDiscount?: number;
  modifiers?: SaleItem['modifiers'];
  serials?: string[];
}

export type SaleEditDraftItem = SaleEditItem & { name: string; originalQty: number };

export function toSaleEditDraftItem(item: SaleItem, fallbackUnitName: string): SaleEditDraftItem {
  const qty = Number(item.qty || 0);
  return {
    productId: String(item.productId),
    name: item.name,
    qty,
    originalQty: qty,
    price: Number(item.price || 0),
    unitName: item.unitName || fallbackUnitName,
    unitMultiplier: Number(item.unitMultiplier || 1),
    priceType: item.priceType || 'retail',
    ...(item.originalPrice != null ? { originalPrice: Number(item.originalPrice) } : {}),
    ...(item.offerDiscount != null ? { offerDiscount: Number(item.offerDiscount) } : {}),
    ...(item.offerName != null ? { offerName: item.offerName } : {}),
    ...(item.lineDiscount != null ? { lineDiscount: Number(item.lineDiscount) } : {}),
    ...(item.modifiers != null ? { modifiers: item.modifiers } : {}),
    ...(item.serials != null ? { serials: item.serials } : {}),
  };
}

/* A changed qty scales the line discount down (never up) and drops the
 * serials, which no longer match the line. */
export function toSaleEditItem(draft: SaleEditDraftItem, digits: Parameters<typeof roundMoneyValue>[1]): SaleEditItem {
  const { name: _name, originalQty, serials, lineDiscount, ...rest } = draft;
  const qty = Number(draft.qty || 0);
  const qtyChanged = qty !== originalQty;
  const ratio = qtyChanged && originalQty > 0 ? Math.min(1, Math.max(0, qty / originalQty)) : 1;
  return {
    ...rest,
    qty,
    price: Number(draft.price || 0),
    ...(lineDiscount !== undefined
      ? { lineDiscount: qtyChanged ? roundMoneyValue(lineDiscount * ratio, digits) : lineDiscount }
      : {}),
    ...(serials !== undefined && !qtyChanged ? { serials } : {}),
  };
}

/* Line value as the server computes it: qty x (price + modifiers) - line discount. */
export function saleEditLineTotal(item: SaleEditItem): number {
  const modifiersTotal = (item.modifiers || []).reduce(
    (sum, mod) => sum + Number(mod.price || 0) * Number(mod.qty || 1),
    0,
  );
  return Math.max(0, item.qty * (item.price + modifiersTotal) - (item.lineDiscount || 0));
}

export function buildSaleUpdatePayload(sale: Sale, payload: {
  paymentType: string;
  paymentChannel: string;
  discount: number;
  note: string;
  editReason: string;
  managerPin: string;
  items: SaleEditItem[];
}) {
  // INV-SALE-EDIT-NO-PAIDAMOUNT: this payload must contain ONLY fields
  // UpsertSaleDto declares. The global requestValidationPipe runs with
  // whitelist + forbidNonWhitelisted, so ANY extra key is a 400 before
  // the service runs. The builder used to emit paidAmount (always 0),
  // subTotal, taxAmount and total — none of them is a DTO field, so
  // EVERY invoice edit was rejected with "paidAmount غير مسموح إرساله",
  // not just payment-channel changes.
  // INV-VAN-RETURN-LINKAGE-PAYMENT-LOCK: the backend never reads the
  // payment fields for the legs anymore — updateSale derives paidAmount
  // from the STORED sale_payments rows and leaves them byte-identical,
  // and recomputes the totals server-side. paymentType/paymentChannel
  // still travel in the payload (the dialog sends the sale's stored
  // values verbatim) but they change nothing; a money correction goes
  // through POST /api/sales/:id/payment-adjustment instead.
  // The discount still rounds at the tenant's book digits (global
  // system currency; this flow carries no settings object).
  const digits = currencyMoneyDigits(getGlobalSystemCurrency());
  const discount = roundMoneyValue(Math.max(0, payload.discount || 0), digits);
  const taxRate = Number(sale.taxRate || 0);
  const { storeCreditUsed } = sale;

  return {
    customerId: sale.customerId ? Number(sale.customerId) : null,
    paymentType: payload.paymentType === 'credit' ? 'credit' : 'cash',
    paymentChannel: payload.paymentType === 'credit'
      ? 'credit'
      : payload.paymentChannel === 'card'
        ? 'card'
        : payload.paymentChannel === 'wallet'
          ? 'wallet'
          : payload.paymentChannel === 'instapay'
            ? 'instapay'
            : 'cash',
    discount,
    note: payload.note || '',
    editReason: String(payload.editReason || '').trim(),
    managerPin: String(payload.managerPin || '').trim(),
    // undefined is dropped by JSON.stringify, so the backend keeps the stored value.
    storeCreditUsed: storeCreditUsed === undefined ? undefined : Number(storeCreditUsed),
    taxRate,
    pricesIncludeTax: Boolean(sale.pricesIncludeTax),
    branchId: sale.branchId ? Number(sale.branchId) : null,
    locationId: sale.locationId ? Number(sale.locationId) : null,
    items: payload.items.map((item) => ({
      productId: Number(item.productId),
      qty: Number(item.qty),
      unitName: item.unitName,
      unitMultiplier: Number(item.unitMultiplier || 1),
      price: Number(item.price),
      priceType: ['wholesale', 'half_wholesale', 'credit'].includes(item.priceType) ? item.priceType : 'retail',
      ...(item.originalPrice !== undefined ? { originalPrice: item.originalPrice } : {}),
      ...(item.offerDiscount !== undefined ? { offerDiscount: item.offerDiscount } : {}),
      ...(item.offerName !== undefined ? { offerName: item.offerName } : {}),
      ...(item.lineDiscount !== undefined ? { lineDiscount: item.lineDiscount } : {}),
      ...(item.modifiers !== undefined ? { modifiers: item.modifiers } : {}),
      ...(item.serials !== undefined ? { serials: item.serials } : {})
    }))
  };
}
