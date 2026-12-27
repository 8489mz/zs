import { calcCartLineTotal } from '@/features/pos/lib/pos-modifier-totals';
import { roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import type { Product } from '@/types/domain';
import type { PosItem } from '@/features/pos/types/pos.types';
import { safeUnits, getMinimumSaleQuantity, getResolvedStockLimit, normalizeSaleQuantity, roundQuantity } from '@/features/pos/lib/pos-domain/pos-domain-helpers';
import { getProductItemCode, getSaleUnit, repriceCartLine, UNBOUNDED_STOCK_LIMIT } from '@/features/pos/lib/pos-domain/pos-domain-pricing';
import { buildPosLineKey, isServiceProduct, posLineNotesMatch, uniquePosLineKey, type AddPosItemOptions } from '@/features/pos/lib/pos-domain/pos-domain-line-keys';
import { isWeightedSaleUnit } from '@/features/pos/lib/pos-domain/pos-domain-sync-units';
import { invertedBaseUnitMessage } from '@/shared/utils/unit-name';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

export function addPosItem(cart: PosItem[], product: Product, options: AddPosItemOptions) {
  // INV-REST-FNB-TRUTH-2 (R-I11): 86 is enforced at the add, not at
  // checkout — the server rejects the line at submit anyway, but the
  // cashier must be stopped here, with the item named.
  if (options.eightySixedProductIds?.some((id) => String(id) === String(product.id))) {
    throw new Error(`الصنف ${product.name} غير متاح حالياً (86) — تم استبعاده من البيع.`);
  }
  const units = safeUnits(product);
  const unit = units.find((entry) => entry.id === options.unitId) || getSaleUnit(product);
  // R11 D2: refuse a smaller-than-base unit before any stock check,
  // naming the inverted base data instead of a stock shortage.
  const invertedMessage = invertedBaseUnitMessage(units, unit);
  if (invertedMessage) throw new Error(invertedMessage);
  // SPICE-PKG3 (b): derive weighed from the SELECTED SALE UNIT, not
  // from the entry path — tile taps, text search and quick-add never
  // pass isWeighted, so a kg line was treated as a piece line and
  // 0.500 rounded to 1 at every layer. An explicit caller flag
  // (weighted barcode) still wins; the unit derivation covers the rest.
  const isWeighted = options.isWeighted === true || isWeightedSaleUnit(unit.name);
  const minQty = getMinimumSaleQuantity(isWeighted);
  const requestedQty = normalizeSaleQuantity(options.quantity ?? 1, isWeighted);
  const isService = isServiceProduct(product);
  const stockLimit = (options.allowNegativeStockSales || isService) ? UNBOUNDED_STOCK_LIMIT : getResolvedStockLimit(product, unit, isWeighted);
  if (stockLimit < minQty) {
    // R10 D2: stock exists here but no whole unit of the picked
    // size fits in it (floor(stock / multiplier) = 0) — that is
    // not a branch-availability refusal, so do not say it is.
    if (stockLimit <= 0 && Number(product.stock || 0) > 0) {
      throw new Error('المخزون المتاح لا يكفي لوحدة كاملة من هذه الوحدة.');
    }
    const globalStock = Number((product as any).globalStock || 0);
    if (globalStock >= minQty && stockLimit <= 0) {
      throw new Error('الصنف موجود، لكنه غير متاح في مخزون هذا الفرع.');
    }
    throw new Error('الصنف غير متاح للبيع حاليًا.');
  }
  if (requestedQty > stockLimit) {
    throw new Error('الكمية المطلوبة أكبر من المخزون المتاح');
  }
  const unitMultiplier = Number.isFinite(Number(unit.multiplier)) && Number(unit.multiplier) > 0 ? Number(unit.multiplier) : 1;
  const priceType = options.priceType;
  const incomingModifiers = options.modifiers;
  const incomingNotes = options.notes;
  const baseLineKey = buildPosLineKey({
    productId: product.id,
    unitId: unit.id || unit.name,
    priceType,
    modifiers: incomingModifiers,
    seatNumber: options.seatNumber,
    course: options.course,
  });
  // The suffix is an explicit override: combo instances and separate-line
  // scans keep unique-per-instance keys even for identical items.
  const lineKey = options.lineKeySuffix
    ? `${baseLineKey}::${options.lineKeySuffix}`
    : baseLineKey;
  const existing = options.separateLine
    ? undefined
    : cart.find((item) => item.lineKey === lineKey && posLineNotesMatch(item.notes, incomingNotes));
  const incomingSerial = options.serialNumber || product.matchedSerialNumber || undefined;
  const isSerialized = Boolean(product.trackSerials || incomingSerial);

  if (incomingSerial) {
    const cleanIncoming = incomingSerial.trim().toLowerCase();
    const alreadyInCart = cart.some((item) =>
      (item.serials || []).some((serial) => serial.trim().toLowerCase() === cleanIncoming),
    );
    if (alreadyInCart) {
      throw new Error('تمت إضافة هذا السيريال إلى السلة بالفعل');
    }
  }

  // Enforce branch stock across ALL sibling lines of the same product so
  // separate-line scans (or mixed units / notes / combos) never oversell.
  if (!options.allowNegativeStockSales && !isService) {
    const otherLinesBaseQty = cart
      .filter((item) => String(item.productId) === String(product.id) && (!existing || item.lineKey !== existing.lineKey))
      .reduce((sum, item) => {
        const mult = Number.isFinite(Number(item.unitMultiplier)) && Number(item.unitMultiplier) > 0 ? Number(item.unitMultiplier) : 1;
        return sum + exactBaseQty(Number(item.qty || 0), mult);
      }, 0);
    const nextLineQty = existing ? roundQuantity(Number(existing.qty || 0) + requestedQty) : requestedQty;
    const totalBaseRequired = roundQuantity(otherLinesBaseQty + exactBaseQty(nextLineQty, unitMultiplier));
    if (totalBaseRequired > roundQuantity(Number(product.stock || 0)) + 1e-6) {
      throw new Error('الكمية المطلوبة أكبر من المخزون المتاح');
    }
  }

  if (existing) {
    const nextQty = roundQuantity(Number(existing.qty || 0) + requestedQty);
    if (nextQty > stockLimit) throw new Error('الكمية المطلوبة أكبر من المخزون المتاح');
    const existingSerials = existing.serials || [];
    const nextSerials = incomingSerial && !existingSerials.includes(incomingSerial)
      ? [...existingSerials, incomingSerial]
      : existingSerials;

    return cart.map((item) => item.lineKey === lineKey
      ? repriceCartLine({
          ...item,
          isWeighted: item.isWeighted === true || isWeighted ? true : undefined,
          sourceBarcode: options.sourceBarcode || item.sourceBarcode,
          stockLimit,
          trackSerials: isSerialized || item.trackSerials,
          serials: nextSerials.length > 0 ? nextSerials : undefined,
          quantityChunks: (item.isWeighted === true || isWeighted) && options.sourceBarcode
            ? [...(item.quantityChunks || [Number(item.qty || 0)]), requestedQty]
            : item.quantityChunks,
        }, product, nextQty, options.digits)
      : item);
  }
  const newItem: PosItem = {
    lineKey: uniquePosLineKey(cart, lineKey, options.separateLine ? 'line' : 'note'),
    productId: product.id,
    name: product.name,
    nameEn: (product as any).nameEn || (product as any).name_en || undefined,
    name_en: (product as any).name_en || (product as any).nameEn || undefined,
    itemCode: getProductItemCode(product, unit),
    imageUrl: product.imageUrl || (product as any)?.metadata?.imageUrl || undefined,
    icon: product.icon || (product as any)?.metadata?.icon || undefined,
    unitId: unit.id,
    unitName: unit.name,
    unitMultiplier,
    price: 0,
    costPrice: Number((product as any).costPrice || 0),
    qty: requestedQty,
    stockLimit,
    currentStock: Number(product.stock || 0),
    minStock: Number(product.minStock || 0),
    priceType,
    modifiers: incomingModifiers && incomingModifiers.length > 0 ? [...incomingModifiers] : undefined,
    notes: incomingNotes ? String(incomingNotes) : undefined,
    seatNumber: options.seatNumber != null ? Number(options.seatNumber) : undefined,
    course: options.course ? String(options.course) : undefined,
    isWeighted: isWeighted ? true : undefined,
    sourceBarcode: options.sourceBarcode || undefined,
    quantityChunks: isWeighted && options.sourceBarcode ? [requestedQty] : undefined,
    trackSerials: isSerialized ? true : undefined,
    serials: incomingSerial ? [incomingSerial] : undefined,
  };

  return [...cart, repriceCartLine(newItem, product, requestedQty, options.digits)];
}

export function updatePosItemNotes(cart: PosItem[], lineKey: string, notes: string) {
  return cart.map((item) => {
    if (item.lineKey !== lineKey) return item;
    return { ...item, notes };
  });
}

export interface ChangePosLineUnitOptions {
  digits: MoneyDigits;
  allowNegativeStockSales?: boolean;
  eightySixedProductIds?: Array<number | string>;
}

/* INV-POS-LINE-UNIT-PICKER: switch one cart line to another of the
 * product's sale units, keeping the qty number and repricing in the
 * new unit — the same semantics as the rep portal's changeCartItemUnit.
 * The re-add through addPosItem merges into an existing line of the
 * target unit and enforces the stock limit in the new unit, so a
 * switch the branch cannot fill is refused, never silently cut. A
 * combo-instance line, a serial-tracked line, a weighted line and a
 * line carrying a per-line discount refuse: a combo instance must
 * stay distinct, serials count base pieces, a scale weight is its
 * own unit, and a discount amount belongs to the old unit's gross.
 * A held-line price freeze is dropped on the switched line — the
 * switch is a deliberate reprice, and the price-list effect
 * re-resolves any applied price-list price from the new unit
 * multiplier. The picker only selects a unit; no price is ever typed
 * or edited here. */
export function changePosLineUnit(
  cart: PosItem[],
  lineKey: string,
  product: Product,
  nextUnitId: string,
  options: ChangePosLineUnitOptions,
): { cart: PosItem[]; lineKey: string } {
  const line = cart.find((item) => item.lineKey === lineKey);
  if (!line) throw new Error('السطر غير موجود في السلة.');
  const units = safeUnits(product);
  const nextUnit = units.find((entry) => String(entry.id || entry.name || '') === String(nextUnitId || ''));
  if (!nextUnit) throw new Error('الوحدة غير متاحة لهذا الصنف.');
  // R11 D2: same inverted-base refusal on the switch path, before
  // the re-add reaches its stock check.
  const invertedMessage = invertedBaseUnitMessage(units, nextUnit);
  if (invertedMessage) throw new Error(invertedMessage);
  if (String(line.unitId || line.unitName || '') === String(nextUnit.id || nextUnit.name || '')) return { cart, lineKey };
  if (/::combo-[^:]+$/.test(String(line.lineKey || ''))) {
    throw new Error('لا يمكن تغيير وحدة صنف ضمن وجبة مجمعة — احذف السطر وأعد إضافته بالوحدة المطلوبة.');
  }
  if (line.trackSerials || (line.serials && line.serials.length > 0)) {
    throw new Error('لا يمكن تغيير وحدة صنف له سيريال — احذف السطر وأعد إضافته بالوحدة المطلوبة.');
  }
  if (line.isWeighted === true) {
    throw new Error('لا يمكن تغيير وحدة سطر الوزن — احذف السطر وأعد مسح استيكر الميزان.');
  }
  if (Number(line.lineDiscount || 0) > 0) {
    throw new Error('أزل خصم الصنف أولًا قبل تغيير الوحدة.');
  }
  const rest = cart.filter((item) => item.lineKey !== lineKey);
  const moved = addPosItem(rest, product, {
    priceType: line.priceType,
    digits: options.digits,
    unitId: nextUnit.id,
    allowNegativeStockSales: options.allowNegativeStockSales,
    quantity: line.qty,
    isWeighted: false,
    sourceBarcode: line.sourceBarcode,
    modifiers: line.modifiers,
    notes: line.notes,
    seatNumber: line.seatNumber,
    course: line.course,
    eightySixedProductIds: options.eightySixedProductIds,
  });
  const targetKey = buildPosLineKey({
    productId: product.id,
    unitId: nextUnit.id || nextUnit.name,
    priceType: line.priceType,
    modifiers: line.modifiers,
    seatNumber: line.seatNumber,
    course: line.course,
  });
  const target = moved.find((item) => item.lineKey === targetKey || item.lineKey.startsWith(`${targetKey}::note-`) || item.lineKey.startsWith(`${targetKey}::line-`))
    || moved.find((item) => item.productId === product.id && String(item.unitId || item.unitName || '') === String(nextUnit.id || nextUnit.name || ''));
  if (!target) throw new Error('تعذّر تغيير الوحدة.');
  const nextCart = moved.map((item) => {
    if (item.lineKey !== target.lineKey || item.priceHeldAt == null) return item;
    const { priceHeldAt: _dropped, ...kept } = item;
    return kept;
  });
  return { cart: nextCart, lineKey: target.lineKey };
}

/* INV-POS-LINE-DISCOUNT: set (or clear, with 0) the per-line TOTAL
 * discount on one cart line. The amount is rounded at book digits and
 * clamped to the line gross, so the cart can never hold a discount
 * the backend would refuse (INVALID_DISCOUNT): a discount above the
 * gross is cut to the gross, never kept. A zero discount clears the
 * field (undefined) so the payload carries no line discount at all. */
export function updatePosItemLineDiscount(cart: PosItem[], lineKey: string, discount: number, digits: MoneyDigits) {
  return cart.map((item) => {
    if (item.lineKey !== lineKey) return item;
    const gross = calcCartLineTotal(item);
    const rounded = roundMoneyValue(Math.max(0, Number(discount || 0)), digits);
    const clamped = Math.min(rounded, Math.max(0, gross));
    return { ...item, lineDiscount: clamped > 0 ? clamped : undefined };
  });
}
