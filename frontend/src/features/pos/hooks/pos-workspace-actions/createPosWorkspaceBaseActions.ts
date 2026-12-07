import {
  addPosItem,
  addSerialToPosLine,
  changePosLineUnit,
  isNegativeStockSalesAllowed,
  isServiceProduct,
  isWeightedSaleUnit,
  removePosItem,
  removeSerialFromPosLine,
  rekeyPosLineForPriceType,
  repriceCartLine,
  updatePosItemQtyWithOptions,
  updatePosItemNotes,
  updatePosItemLineDiscount,
  updatePosItemModifiers,
  updatePosItemSeat,
} from '@/features/pos/lib/pos.domain';
import { buildSaleLineKey, matchProductByCode } from '@/features/pos/lib/pos-workspace.helpers';
import {
  formatWeightedBarcodeQuantity,
  matchProductByWeightedCode,
  parseWeightedBarcode,
} from '@/features/pos/lib/weighted-barcode';
import { parseQuantityPrefixQuery } from '@/features/pos/lib/pos-quantity-prefix';
import {
  exportHeldDraftRows,
  findCommittedProductQtyInUnit,
  findLineQty,
  getAddProductErrorMessage,
  resetPosDraftState,
  resolveAvailableQty,
  resolveSaleUnit,
  toMoney,
} from '@/features/pos/hooks/pos-workspace-actions/createPosWorkspaceBaseActions.helpers';
import type { PosPriceType } from '@/features/pos/types/pos.types';
import type { Product } from '@/types/domain';
import type { PosWorkspaceActionParams } from '@/features/pos/hooks/usePosWorkspaceActionGroups';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import { currencyMoneyDigits } from '@/shared/utils/money';
import { isLikelyScannedBarcode, playPosScanErrorBuzz } from '@/features/pos/lib/pos-scan-feedback';
import { invertedBaseUnitMessage } from '@/shared/utils/unit-name';

export interface PosBaseActionSecurityHooks {
  onProductAdded?: (
    product: Product,
    options?: { quantity?: number; isWeighted?: boolean; sourceBarcode?: string },
  ) => void;
  beforeSetQty?: (lineKey: string, nextQty: number) => boolean;
  onUnknownBarcode?: (code: string, reason: string) => void;
}

let separateScanLineSequence = 0;

function nextSeparateScanLineSuffix(): string {
  separateScanLineSequence += 1;
  return `line-${separateScanLineSequence}`;
}

export function createPosWorkspaceBaseActions(
  params: PosWorkspaceActionParams,
  securityHooks?: PosBaseActionSecurityHooks,
) {
  // INV-FE1-FRONTEND-BOOK-DIGITS: cart pricing rounds at the tenant's
  // book digits (settings currency, global system currency fallback).
  const bookDigits = currencyMoneyDigits(params.settings?.currency || getGlobalSystemCurrency());
  function resolveUnitLineKey(product: Product, unitId?: string) {
    const unit = resolveSaleUnit(product, unitId);
    return `${product.id}::${unit?.id || unit?.name || ''}::${params.priceType}`;
  }

  function registerRecentProduct(productId: string) {
    params.setRecentProductIds((current) => {
      if (current[0] === productId) return current;
      return [productId, ...current.filter((id) => id !== productId)].slice(0, 8);
    });
  }

  function selectCartLine(lineKey: string) {
    params.setSelectedLineKey(lineKey);
  }

  function resetPosDraft() {
    resetPosDraftState(params);
  }

  function handleAddProduct(
    product: Product,
    unitId?: string,
    options: { quantity?: number; isWeighted?: boolean; sourceBarcode?: string; serialNumber?: string } = {},
  ) {

    const baseLineKey = unitId ? resolveUnitLineKey(product, unitId) : buildSaleLineKey(product, params.priceType);
    const isSeparateLineMode = params.settings?.posDuplicateScanMode === 'separate_line';
    const separateLineSuffix = isSeparateLineMode ? nextSeparateScanLineSuffix() : undefined;
    const lineKey = separateLineSuffix ? `${baseLineKey}::${separateLineSuffix}` : baseLineKey;
    // INV-SERVICE-STOCK-NO-STOCK-CHECK (spice trial D02): services sell
    // without stock — the same exemption addPosItem already applies.
    // Without it the pre-check refused a 0-stock service before the
    // add ever ran (and the in-updater live-qty check refused the
    // second unit too). Folded in like hasBom: both gates below key
    // off this one flag.
    const allowNegativeStockSales = isNegativeStockSalesAllowed(params.settings) || !!product.hasBom || isServiceProduct(product);
    const unit = resolveSaleUnit(product, unitId);
    // R11 D2 mirror of the domain guard: a smaller-than-base unit
    // on inverted data is refused here, before the available-qty
    // pre-check can dress it up as a stock shortage.
    const invertedMessage = unit ? invertedBaseUnitMessage(product.units || [], unit) : null;
    if (invertedMessage) {
      params.setSubmitMessage(invertedMessage);
      params.setScannerMessage(invertedMessage);
      params.requestBarcodeFocus();
      return false;
    }
    // SPICE-PKG3 (b): derive weighed from the SELECTED SALE UNIT —
    // tile taps, text search and quick-add never pass isWeighted, so
    // a kg line was treated as a piece line (0.500 -> 1) and a
    // 0.750 kg stock floored to 0 available. An explicit caller flag
    // (weighted barcode) still wins.
    const isWeighted = options.isWeighted === true || isWeightedSaleUnit(unit?.name);
    const unitMultiplier = Number(unit?.multiplier || 1);
    const availableQty = allowNegativeStockSales
      ? Number.MAX_SAFE_INTEGER
      : resolveAvailableQty(product, unitMultiplier, isWeighted);
    const requestedQty = Number(options.quantity ?? 1);
    // T13-N2 (INV-REST-WORKSPACE-EXTRAS-RESET, NEW-3): the stock
    // check used to read the render-captured params.cart — but the
    // products panel is memoised and skips re-rendering when only
    // the cart changes, so it can invoke this handler through a
    // stale closure whose cart still holds a deleted line, and the
    // cashier got a phantom "الموجود في السلة 1" refusal for an
    // empty cart. The live quantity is now read inside the setCart
    // updater (the same captured-error pattern this function
    // already uses for addPosItem): the updater runs against the
    // installed cart, so the check sees the cart as it really is.
    // The availableQty <= 0 branch needs no cart read at all — its
    // message is the same whatever the cart holds.
    let liveCurrentQty = 0;
    let stockRefusal = false;

    if (!allowNegativeStockSales && availableQty <= 0) {
      const globalStock = Number((product as any).globalStock || 0);
      // R10 D2: stock exists here but no whole unit of the picked
      // size fits in it — not a branch-availability refusal.
      const friendlyMessage = Number(product.stock || 0) > 0
        ? 'المخزون المتاح لا يكفي لوحدة كاملة من هذه الوحدة.'
        : globalStock > 0
        ? 'الصنف موجود، لكنه غير متاح في مخزون هذا الفرع.'
        : getAddProductErrorMessage(null, product, { availableQty, currentQty: 0, requestedQty, isWeighted });
      params.setSubmitMessage(friendlyMessage);
      params.setScannerMessage(friendlyMessage);
      params.requestBarcodeFocus();
      return false;
    }

    try {
      let caughtError: unknown = null;
      params.setCart((currentCart) => {
        liveCurrentQty = isSeparateLineMode
          ? findCommittedProductQtyInUnit(currentCart, product.id, unitMultiplier)
          : Math.max(
              findLineQty(currentCart, lineKey),
              findCommittedProductQtyInUnit(currentCart, product.id, unitMultiplier),
            );
        if (!allowNegativeStockSales && liveCurrentQty > 0 && liveCurrentQty >= availableQty) {
          stockRefusal = true;
          return currentCart;
        }
        try {
          return addPosItem(currentCart, product, {
            priceType: params.priceType,
            digits: bookDigits,
            unitId,
            allowNegativeStockSales,
            quantity: options.quantity,
            isWeighted,
            sourceBarcode: options.sourceBarcode,
            serialNumber: options.serialNumber,
            eightySixedProductIds: params.eightySixedProductIds,
            separateLine: isSeparateLineMode,
            lineKeySuffix: separateLineSuffix,
          });
        } catch (error) {
          caughtError = error;
          return currentCart;
        }
      });
      if (stockRefusal) {
        const friendlyMessage = getAddProductErrorMessage(null, product, { availableQty, currentQty: liveCurrentQty, requestedQty, isWeighted });
        params.setSubmitMessage(friendlyMessage);
        params.setScannerMessage(friendlyMessage);
        params.requestBarcodeFocus();
        return false;
      }
      if (caughtError) throw caughtError;
      securityHooks?.onProductAdded?.(product, {
        quantity: options.quantity,
        isWeighted,
        sourceBarcode: options.sourceBarcode,
      });
      params.setSelectedLineKey(lineKey);
      params.setLastAddedLineKey(lineKey);
      params.setPostSaleSaleKey('');
      registerRecentProduct(String(product.id));
      params.setSearch('');
      params.setQuickAddCode('');
      params.setScannerMessage(`تمت إضافة ${product.name}`);
      params.requestBarcodeFocus();
      return true;
    } catch (error) {
      const message = getAddProductErrorMessage(error, product, { availableQty, currentQty: liveCurrentQty, requestedQty, isWeighted });
      params.setSubmitMessage(message);
      params.setScannerMessage(message);
      params.requestBarcodeFocus();
      return false;
    }
  }

  function handleQuickAddCodeSubmit(rawCode?: string, productsOverride?: Product[]) {
    const raw = String(rawCode ?? params.quickAddCode).trim();
    const parsed = parseQuantityPrefixQuery(raw, params.settings);
    const code = parsed.cleanQuery || raw;
    const requestedQuantity = parsed.hasPrefix ? parsed.quantity : 1;

    if (parsed.isSuffixQuantityChange) {
      const targetLineKey = params.selectedLineKey || params.lastAddedLineKey || params.cart[0]?.lineKey;
      if (targetLineKey) {
        if (securityHooks?.beforeSetQty && !securityHooks.beforeSetQty(targetLineKey, parsed.quantity)) {
          params.setSearch('');
          params.setQuickAddCode('');
          params.requestBarcodeFocus();
          return false;
        }
        setQty(targetLineKey, parsed.quantity);
        params.setSearch('');
        params.setQuickAddCode('');
        params.setScannerMessage(`تم تعديل الكمية إلى ${parsed.quantity}.`);
        params.requestBarcodeFocus();
        return true;
      }
    }

    if (parsed.hasPrefix && !parsed.cleanQuery) {
      params.setScannerMessage(`الكمية المحددة: ${parsed.quantity} — اضرب الباركود الآن`);
      params.requestBarcodeFocus();
      return true;
    }

    const result = matchProductByCode(productsOverride || params.products || [], code);
    if (result.status === 'empty') {
      params.setScannerMessage('اكتب الباركود أولًا.');
      params.requestBarcodeFocus();
      return false;
    }
    if (result.status === 'not-found') {
      const weightedBarcode = parseWeightedBarcode(code, params.settings);
      if (weightedBarcode) {
        const weightedResult = matchProductByWeightedCode(productsOverride || params.products || [], weightedBarcode.productCode);
        if (weightedResult.status === 'matched') {
          const product = weightedResult.match.product;
          const unitId = weightedResult.match.kind === 'unit' ? weightedResult.match.unitId : undefined;
          let quantity = weightedBarcode.quantity;
          if (weightedBarcode.priceAmount !== undefined) {
            const unit = resolveSaleUnit(product, unitId);
            const basePrice = params.priceType === 'wholesale' ? Number(product.wholesalePrice) : Number(product.retailPrice);
            const unitPrice = basePrice * Number(unit?.multiplier || 1);
            quantity = Number((weightedBarcode.priceAmount / unitPrice).toFixed(3));
            let previewPrice = 0;
            if (Number.isFinite(quantity) && quantity > 0) {
              try {
                previewPrice = Number(addPosItem([], product, {
                  priceType: params.priceType, digits: bookDigits, unitId, allowNegativeStockSales: true, quantity, isWeighted: true,
                })[0]?.price || 0);
              } catch {
                previewPrice = 0;
              }
            }
            if (!Number.isFinite(quantity) || quantity <= 0 ||
                Math.abs(quantity * unitPrice - weightedBarcode.priceAmount) > 0.01 ||
                Math.abs(quantity * previewPrice - weightedBarcode.priceAmount) > 0.01) {
              const priceMismatchMessage = 'السعر المشفر لا يطابق سعر الصنف الحالي؛ راجع إعدادات الميزان والعروض.';
              params.setSubmitMessage(priceMismatchMessage);
              params.setScannerMessage(priceMismatchMessage);
              params.requestBarcodeFocus();
              return false;
            }
          }
          const added = handleAddProduct(
            product,
            unitId,
            { quantity, isWeighted: true, sourceBarcode: weightedBarcode.rawCode },
          );
          if (!added) return false;
          params.setSearch('');
          params.setQuickAddCode('');
          params.setScannerMessage(`تمت إضافة ${product.name} بكمية ${formatWeightedBarcodeQuantity(quantity)}.`);
          return true;
        }
        if (weightedResult.status === 'ambiguous') {
          const ambiguousMessage = `كود الميزان ${weightedBarcode.productCode} مرتبط بأكثر من صنف أو وحدة. راجع كود الصنف أولًا.`;
          playPosScanErrorBuzz();
          securityHooks?.onUnknownBarcode?.(code, ambiguousMessage);
          params.setSubmitMessage(ambiguousMessage);
          params.setScannerMessage(ambiguousMessage);
          params.requestBarcodeFocus();
          return false;
        }
        const missingWeightedMsg = `باركود ميزان: لم يتم العثور على كود الصنف ${weightedBarcode.productCode}.`;
        playPosScanErrorBuzz();
        securityHooks?.onUnknownBarcode?.(code, missingWeightedMsg);
        params.setScannerMessage(missingWeightedMsg);
        params.requestBarcodeFocus();
        return false;
      }
      const notFoundMsg = `تنبيه: الباركود (${code}) غير مسجل بالنظام — لم يُضف للسلة.`;
      if (isLikelyScannedBarcode(code)) {
        playPosScanErrorBuzz();
        securityHooks?.onUnknownBarcode?.(code, notFoundMsg);
        params.setSearch('');
        params.setQuickAddCode('');
      }
      params.setScannerMessage(isLikelyScannedBarcode(code) ? notFoundMsg : 'لا يوجد صنف أو وحدة بهذا الباركود.');
      params.requestBarcodeFocus();
      return false;
    }
    if (result.status === 'ambiguous') {
      playPosScanErrorBuzz();
      params.setScannerMessage('هذا الباركود غير واضح أو مرتبط بأكثر من نتيجة. راجع الصنف أو الوحدة أولًا.');
      params.requestBarcodeFocus();
      return false;
    }
    const added = handleAddProduct(
      result.match.product,
      result.match.kind === 'unit' ? result.match.unitId : undefined,
      { quantity: requestedQuantity },
    );
    if (!added) return false;
    params.setSearch('');
    params.setQuickAddCode('');
    params.setScannerMessage(
      requestedQuantity > 1
        ? `تمت إضافة ${result.match.product.name} (عدد ${requestedQuantity}).`
        : result.match.kind === 'unit' && result.match.unitName
          ? `تمت إضافة ${result.match.product.name} بوحدة ${result.match.unitName}.`
          : `تمت إضافة ${result.match.product.name} إلى السلة.`,
    );
    return true;
  }

  function exportHeldDrafts() {
    exportHeldDraftRows(params);
  }

  function applyPriceType(nextPriceType: PosPriceType) {
    const selectedLine = params.cart.find((item) => item.lineKey === params.selectedLineKey);
    params.setPriceType(nextPriceType);
    params.setCart((current) => current.map((item) => {
      const product = (params.products || []).find((entry) => entry.id === item.productId);
      if (!product) return item;
      return repriceCartLine({
        ...item,
        priceType: nextPriceType,
        lineKey: rekeyPosLineForPriceType(item, nextPriceType),
      }, product, item.qty, bookDigits);
    }));
    if (selectedLine) {
      params.setSelectedLineKey(rekeyPosLineForPriceType(selectedLine, nextPriceType));
    }
    params.requestBarcodeFocus();
  }

  function setQty(lineKey: string, qty: number, options: { quantityChunks?: number[] | null } = {}) {
    try {
      const nextCart = updatePosItemQtyWithOptions(params.cart, lineKey, qty, params.products || [], {
        allowNegativeStockSales: isNegativeStockSalesAllowed(params.settings),
        quantityChunks: options.quantityChunks,
        digits: bookDigits,
      });
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
      params.setSubmitMessage('');
      params.setPostSaleSaleKey('');
    } catch (error) {
      params.setSubmitMessage(error instanceof Error ? error.message : 'تعذر تعديل الكمية.');
    }
  }

  function setItemNote(lineKey: string, notes: string) {
    try {
      const nextCart = updatePosItemNotes(params.cart, lineKey, notes);
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
      params.requestBarcodeFocus();
    } catch (error) {
      params.setSubmitMessage('تعذر تعديل الملاحظات.');
      params.requestBarcodeFocus();
    }
  }

  /* INV-POS-LINE-DISCOUNT: per-line TOTAL discount (amount) for one
   * cart line. updatePosItemLineDiscount clamps to the line gross at
   * book digits, so the cart can never hold a discount the backend
   * would refuse. */
  function setLineDiscount(lineKey: string, discount: number) {
    try {
      const nextCart = updatePosItemLineDiscount(params.cart, lineKey, discount, bookDigits);
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
      params.setSubmitMessage('');
    } catch (error) {
      params.setSubmitMessage(error instanceof Error ? error.message : 'تعذر تعديل خصم الصنف.');
    }
  }

  /* INV-POS-LINE-UNIT-PICKER: switch one cart line to another sale
   * unit (piece / box / carton). The pure helper keeps the qty number
   * and reprices in the new unit; the action only re-points the
   * selection at the switched line (its key carries the unit) and
   * surfaces a refusal through the submit message. No price is typed
   * or edited anywhere on this path. */
  function setLineUnit(lineKey: string, unitId: string) {
    try {
      const line = params.cart.find((item) => item.lineKey === lineKey);
      if (!line) {
        params.setSubmitMessage('السطر غير موجود في السلة.');
        return;
      }
      const product = (params.products || []).find((entry) => String(entry.id) === String(line.productId));
      if (!product) {
        params.setSubmitMessage('تعذّر تغيير الوحدة: الصنف غير موجود في الكتالوج.');
        return;
      }
      const { cart: nextCart, lineKey: nextLineKey } = changePosLineUnit(params.cart, lineKey, product, unitId, {
        digits: bookDigits,
        allowNegativeStockSales: isNegativeStockSalesAllowed(params.settings),
        eightySixedProductIds: params.eightySixedProductIds,
      });
      params.setSelectedLineKey(nextLineKey);
      params.setCart(nextCart);
      params.setSubmitMessage('');
      params.setPostSaleSaleKey('');
      params.requestBarcodeFocus();
    } catch (error) {
      params.setSubmitMessage(error instanceof Error ? error.message : 'تعذّر تغيير الوحدة.');
      params.requestBarcodeFocus();
    }
  }

  function setItemModifiers(lineKey: string, modifiers: any[]) {
    try {
      const nextCart = updatePosItemModifiers(params.cart, lineKey, modifiers);
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
      params.requestBarcodeFocus();
    } catch (error) {
      params.setSubmitMessage('تعذر تعديل الإضافات.');
      params.requestBarcodeFocus();
    }
  }

  function setItemSeat(lineKey: string, seatNumber?: number) {
    try {
      const nextCart = updatePosItemSeat(params.cart, lineKey, seatNumber);
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
      params.requestBarcodeFocus();
    } catch (error) {
      params.setSubmitMessage('تعذر تعديل رقم المقعد.');
      params.requestBarcodeFocus();
    }
  }

  /* LF-P3: serial entry on a cart line. The pure helper throws a specific
   * message (duplicate, line full, not a serial-tracked line); surfacing it
   * through the submit message keeps the cashier on the cart with the reason
   * in front of them. The live lookup check already ran in the entry UI. */
  function addLineSerial(lineKey: string, serial: string) {
    try {
      const nextCart = addSerialToPosLine(params.cart, lineKey, serial);
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
      params.setSubmitMessage('');
    } catch (error) {
      params.setSubmitMessage(error instanceof Error ? error.message : 'تعذّرت إضافة السيريال.');
      throw error;
    }
  }

  function removeLineSerial(lineKey: string, serial: string) {
    try {
      const nextCart = removeSerialFromPosLine(params.cart, lineKey, serial);
      params.setSelectedLineKey(lineKey);
      params.setCart(nextCart);
    } catch (error) {
      params.setSubmitMessage('تعذّر حذف السيريال.');
    }
  }

  /* T11-A (INV-REST-COMBO-SUBMIT-TRUTH, G3) / T13-N2
   * (INV-REST-WORKSPACE-EXTRAS-RESET, NEW-2) / T14-A
   * (INV-REST-WORKSPACE-EXTRAS-LIVE-RESET, K1 + NEW (b)): emptying
   * the cart by deleting the line used to leave the mismatch banner
   * (submitMessage), the tip, the redeemed points and the delivery
   * fee standing — the fee is added to the total unconditionally, so
   * an empty cart still totalled the fee (15.00 in Trial 6).
   * T15-A (INV-REST-TRASH-DELETE-EXTRAS-TRUTH, K1): the reaction
   * NO LONGER lives here. T14-A read a flag assigned inside the
   * setCart updater synchronously right after — but React runs a
   * functional updater at re-render, never inside the setState
   * call, so the flag was still false at the check and the branch
   * never fired live (Trial 8: empty cart 25.00). The reaction
   * moved to the empty-cart effect in usePosWorkspaceEffects, which
   * runs after render against the installed cart and covers every
   * empty-cart path (trash, stepper-to-zero, clear). removeItem
   * only removes the line; it never zeroes extras, clears the
   * banner, or resets createSale itself — and it never detaches
   * the customer (no setCustomerId): emptying the cart is not
   * starting a new sale. */
  function removeItem(lineKey: string) {
    params.setCart((current) => removePosItem(current, lineKey));
    if (params.selectedLineKey === lineKey) params.setSelectedLineKey('');
    params.setPostSaleSaleKey('');
    params.requestBarcodeFocus();
  }

  function fillPaidAmount() {
    if (params.paymentType === 'credit') return;
    const total = toMoney(params.totals.total);
    if (params.paymentChannel === 'wallet' || params.paymentChannel === 'instapay') {
      params.setCashAmount(0);
      params.setCardAmount(0);
      params.setTransferAmount(total);
      params.requestBarcodeFocus();
      return;
    }
    if (params.paymentChannel === 'card') {
      params.setCashAmount(0);
      params.setCardAmount(total);
      params.setTransferAmount(0);
      params.requestBarcodeFocus();
      return;
    }
    if (params.paymentChannel === 'mixed' && (Number(params.cardAmount || 0) > 0 || Number(params.transferAmount || 0) > 0)) {
      // SPICE-PKG8 (INV-THREE-WAY-PAYMENT-SPLIT): the fill used to
      // wipe the transfer leg (setTransferAmount(0)) while topping
      // cash up to the total. Keep every leg already entered and
      // top cash up with only the unpaid remainder.
      const nextCardAmount = Math.min(total, Math.max(0, toMoney(params.cardAmount)));
      const nextTransferAmount = Math.min(Math.max(0, total - nextCardAmount), Math.max(0, toMoney(params.transferAmount)));
      params.setCardAmount(nextCardAmount);
      params.setTransferAmount(nextTransferAmount);
      params.setCashAmount(toMoney(Math.max(0, total - nextCardAmount - nextTransferAmount)));
      params.requestBarcodeFocus();
      return;
    }
    params.setCashAmount(total);
    params.setCardAmount(0);
    params.setTransferAmount(0);
    params.requestBarcodeFocus();
  }

  function setPaymentPreset(
    preset: 'cash' | 'card' | 'wallet' | 'instapay' | 'credit',
    options?: { focusBarcode?: boolean },
  ) {
    params.setSubmitMessage('');
    params.setPostSaleSaleKey('');
    if (preset === 'credit') {
      params.setPaymentType('credit');
      params.setPaymentChannel('credit');
      params.setCashAmount(0);
      params.setCardAmount(0);
      params.setTransferAmount(0);
      if (options?.focusBarcode) params.requestBarcodeFocus();
      return;
    }
    const total = toMoney(params.totals.total);
    params.setPaymentType('cash');

    const currentCash = toMoney(params.cashAmount);
    const currentCard = toMoney(params.cardAmount);
    const currentTransfer = toMoney(params.transferAmount);
    const isCurrentTransfer = params.paymentChannel === 'wallet' || params.paymentChannel === 'instapay';

    // SPICE-PKG8 (INV-THREE-WAY-PAYMENT-SPLIT): when a partial split is
    // genuinely in progress (other legs cover > 0 and < total, and the
    // picked leg is currently 0), keep the entered legs and fill only the
    // unpaid remainder. When the other legs already cover the full total
    // (such as the auto-filled cash default on dialog open) or all legs
    // are 0, switch cleanly to full payment on the chosen channel and
    // zero the other legs so two channels never collide.
    if (preset === 'wallet' || preset === 'instapay') {
      const otherSum = toMoney(currentCash + currentCard);
      params.setPaymentChannel(preset);
      if (isCurrentTransfer) {
        // Switching between electronic sub-channels (Wallet <-> InstaPay):
        // Keep cash and transfer distributions untouched unless transfer is 0!
        if (currentTransfer === 0) {
          if (otherSum > 0 && otherSum < total) {
            params.setTransferAmount(toMoney(total - otherSum));
          } else {
            params.setCashAmount(0);
            params.setCardAmount(0);
            params.setTransferAmount(total);
          }
        }
      } else if (otherSum > 0 && otherSum < total && currentTransfer === 0) {
        params.setTransferAmount(toMoney(total - otherSum));
      } else if (currentTransfer > 0 && toMoney(otherSum + currentTransfer) <= total) {
        // Keep existing transfer distribution in a split.
      } else {
        params.setCashAmount(0);
        params.setCardAmount(0);
        params.setTransferAmount(total);
      }
    } else if (preset === 'card') {
      const otherSum = toMoney(currentCash + currentTransfer);
      params.setPaymentChannel('card');
      if (params.paymentChannel === 'card' && currentCard > 0) {
        // Preserve card amount & any split when switching card scheme (e.g. K-NET <-> Visa).
      } else if (otherSum > 0 && otherSum < total && currentCard === 0) {
        params.setCardAmount(toMoney(total - otherSum));
      } else {
        params.setCashAmount(0);
        params.setCardAmount(total);
        params.setTransferAmount(0);
      }
    } else {
      // Preset is 'cash'
      const otherSum = toMoney(currentCard + currentTransfer);
      params.setPaymentChannel('cash');
      if (otherSum > 0 && otherSum < total && currentCash === 0) {
        params.setCashAmount(toMoney(total - otherSum));
      } else {
        params.setCashAmount(total);
        params.setCardAmount(0);
        params.setTransferAmount(0);
      }
    }
    if (options?.focusBarcode) params.requestBarcodeFocus();
  }

  function changeLineQtyByDelta(lineKey: string, delta: number, options?: { focusBarcode?: boolean }) {
    const shouldFocus = options?.focusBarcode !== false;
    const selectedItem = params.cart.find((item) => item.lineKey === lineKey);
    if (!selectedItem) return false;

    if (selectedItem.isWeighted === true && selectedItem.quantityChunks && selectedItem.quantityChunks.length > 0) {
      const chunks = [...selectedItem.quantityChunks];
      if (delta > 0) {
        const lastChunk = chunks[chunks.length - 1] || 0.001;
        chunks.push(lastChunk);
        const nextQty = Number(chunks.reduce((sum, chunk) => sum + chunk, 0).toFixed(3));
        if (!isNegativeStockSalesAllowed(params.settings) && nextQty > selectedItem.stockLimit) {
          params.setSubmitMessage('الكمية المطلوبة أكبر من المخزون المتاح.');
          if (shouldFocus) params.requestBarcodeFocus();
          return false;
        }
        setQty(lineKey, nextQty, { quantityChunks: chunks });
        if (shouldFocus) params.requestBarcodeFocus();
        return true;
      } else if (delta < 0) {
        chunks.pop();
        if (chunks.length === 0) {
          removeItem(lineKey);
          return true;
        }
        const nextQty = Number(chunks.reduce((sum, chunk) => sum + chunk, 0).toFixed(3));
        setQty(lineKey, nextQty, { quantityChunks: chunks });
        if (shouldFocus) params.requestBarcodeFocus();
        return true;
      }
    }

    const step = selectedItem.isWeighted === true ? 0.001 : 1;
    const nextQty = selectedItem.isWeighted === true
      ? Number((Number(selectedItem.qty || 0) + (delta > 0 ? step : -step)).toFixed(3))
      : Number(selectedItem.qty || 1) + (delta > 0 ? step : -step);
    
    if (nextQty <= 0) {
      removeItem(lineKey);
      return true;
    }
    setQty(lineKey, nextQty);
    if (shouldFocus) params.requestBarcodeFocus();
    return true;
  }

  function changeSelectedQty(delta: number) {
    if (!params.selectedLineKey) return false;
    return changeLineQtyByDelta(params.selectedLineKey, delta, { focusBarcode: false });
  }

  function editSelectedQty() {
    const selectedItem = params.cart.find((item) => item.lineKey === params.selectedLineKey);
    if (!selectedItem || typeof window === 'undefined') return false;
    const rawValue = window.prompt(`أدخل الكمية الجديدة للصنف: ${selectedItem.name}`, String(selectedItem.qty));
    if (rawValue == null) {
      params.requestBarcodeFocus();
      return false;
    }
    const nextQty = Number(rawValue || 0);
    if (!Number.isFinite(nextQty) || nextQty <= 0) {
      params.setSubmitMessage('الكمية يجب أن تكون أكبر من صفر.');
      params.requestBarcodeFocus();
      return false;
    }
    setQty(selectedItem.lineKey, selectedItem.isWeighted === true ? Number(nextQty.toFixed(3)) : Math.round(nextQty), { quantityChunks: null });
    params.requestBarcodeFocus();
    return true;
  }

  function removeSelectedItem() {
    if (!params.selectedLineKey) return false;
    removeItem(params.selectedLineKey);
    params.requestBarcodeFocus();
    return true;
  }

  function selectAdjacentCartLine(direction: 'next' | 'prev') {
    if (!params.cart.length) return false;
    const currentIndex = params.cart.findIndex((item) => item.lineKey === params.selectedLineKey);
    const baseIndex = currentIndex >= 0 ? currentIndex : 0;
    const offset = direction === 'next' ? 1 : -1;
    const nextIndex = (baseIndex + offset + params.cart.length) % params.cart.length;
    params.setSelectedLineKey(params.cart[nextIndex]?.lineKey || '');
    return true;
  }

  return {
    resetPosDraft,
    handleAddProduct,
    handleQuickAddCodeSubmit,
    exportHeldDrafts,
    applyPriceType,
    registerRecentProduct,
    selectCartLine,
    setQty,
    setItemNote,
    setLineDiscount,
    setLineUnit,
    setItemModifiers,
    setItemSeat,
    addLineSerial,
    removeLineSerial,
    removeItem,
    fillPaidAmount,
    setPaymentPreset,
    changeLineQtyByDelta,
    changeSelectedQty,
    editSelectedQty,
    removeSelectedItem,
    selectAdjacentCartLine,
  };
}
