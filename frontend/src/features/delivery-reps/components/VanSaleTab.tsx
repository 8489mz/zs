import React, { useState, useEffect, useMemo, useRef } from 'react';
import { VanStockItem, vanSalesApi } from '../api/van-sales.api';
import { toast } from '@/shared/components/system-alert';
import { VanCustomerStatementModal } from './VanCustomerStatementModal';
import type { CartItem, CustomerOption } from './van-sale/van-sale-types';
export type { CartItem } from './van-sale/van-sale-types';
import { SaleHeader } from './van-sale/sale-header';
import { SaleCustomerCard } from './van-sale/sale-customer-card';
import { SaleCustomerForm } from './van-sale/sale-customer-form';
import { SaleProducts } from './van-sale/sale-products';
import { SaleCheckout } from './van-sale/sale-checkout';
import { SalePickerDialog } from './van-sale/sale-picker-dialog';
import { useVanSalePromoEvaluation } from './van-sale/use-promo-evaluation';
import { convertCartQtyOnUnitSwitch } from './van-sale/van-cart-unit';



interface VanSaleTabProps {
  customers: CustomerOption[];
  selectedCustomerId: number | '';
  onSelectCustomer: (val: number | '') => void;
  newCustomerName: string;
  onNewCustomerNameChange: (val: string) => void;
  paymentMethod?: 'cash' | 'credit' | 'card' | 'split';
  onPaymentMethodChange?: (val: any) => void;
  cart: CartItem[];
  onUpdateCartQty: (productId: number, delta: number) => void;
  onSetCartQty?: (productId: number, qty: number) => void;
  onToggleBonus?: (productId: number) => void;
  // INV-VAN-BONUS-PRICE-RESTORE: the checkout modal needs the cart
  // promotion evaluation to waive the bonus PIN when an active BOGO
  // covers the cart, so the tab lifts each evaluation up to the hook
  // that owns both the tab and the modal. Optional: callers that do
  // not render the modal (specs) pass nothing and nothing changes.
  onPromoEvaluationChange?: (
    evaluation: {
      appliedPromotions: any[];
      bonusItemsToAdd: any[];
      totalPromotionalDiscount: number;
      upsellNudges: any[];
    } | null,
  ) => void;
  onChangeUnit?: (productId: number, unitName: string, multiplier: number) => void;
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the per-line discount
  // input shows only when the rep may discount and the tenant cap
  // is above zero (cap absent = server default 5).
  canGiveDiscount?: boolean;
  discountCapPercent?: number;
  onLineDiscountChange?: (productId: number, amount: number) => void;
  cartTotal: number;
  onGoToInventory: () => void;
  onSubmitSale: () => void;
  isSubmitting: boolean;
  inventory?: VanStockItem[];
  onAddToCart?: (item: VanStockItem) => void;
  deliveryProofPhoto?: string;
  onDeliveryProofPhotoChange?: (photo: string) => void;
  cartonsCount?: string;
  onCartonsCountChange?: (count: string) => void;
  onGoToSalesHistory?: () => void;
}

export const VanSaleTab: React.FC<VanSaleTabProps> = ({
  customers,
  selectedCustomerId,
  onSelectCustomer,
  newCustomerName,
  onNewCustomerNameChange,
  paymentMethod: _paymentMethod,
  onPaymentMethodChange: _onPaymentMethodChange,
  cart,
  onUpdateCartQty,
  onSetCartQty,
  onToggleBonus,
  onPromoEvaluationChange,
  onChangeUnit,
  canGiveDiscount,
  discountCapPercent,
  onLineDiscountChange,
  cartTotal,
  onGoToInventory,
  onSubmitSale,
  isSubmitting,
  inventory = [],
  onAddToCart,
  deliveryProofPhoto: _deliveryProofPhoto = '',
  onDeliveryProofPhotoChange: _onDeliveryProofPhotoChange,
  cartonsCount: _cartonsCount = '',
  onCartonsCountChange: _onCartonsCountChange,
  onGoToSalesHistory,
}) => {
  const selectedCustomer = customers.find((c) => c.id === selectedCustomerId);
  const totalPieces = cart.reduce((sum, it) => sum + it.qty, 0);

  const cartSubtotal = useMemo(() => {
    return cart.reduce((sum, it) => {
      const orig = it.originalPrice && it.originalPrice > it.unitPrice ? it.originalPrice : it.unitPrice;
      return sum + it.qty * orig;
    }, 0);
  }, [cart]);

  const cartDiscount = useMemo(() => {
    return Math.max(0, cartSubtotal - cartTotal);
  }, [cartSubtotal, cartTotal]);

  const [isPickerOpen, setIsPickerOpen] = useState(false);
  // INV-VAN-CUSTOMER-SALE-OPENS-VEHICLE-GOODS: choosing a customer
  // for a new (empty-cart) sale opens the vehicle-goods list
  // directly instead of landing on an empty cart with a button to
  // open it. Only the customer change triggers it — returning to
  // the tab with items in the cart, or emptying the cart, never
  // forces the list open, and closing it stays closed.
  const cartLengthRef = useRef(cart.length);
  cartLengthRef.current = cart.length;
  useEffect(() => {
    if (selectedCustomerId && cartLengthRef.current === 0) {
      setIsPickerOpen(true);
    }
  }, [selectedCustomerId]);
  const [pickerSearch, setPickerSearch] = useState('');
  const [lastPricesMap, setLastPricesMap] = useState<Record<number, { lastPrice: number; lastSaleDate: string; lastDocNo: string }>>({});
  const [isLoadingSuggested, setIsLoadingSuggested] = useState(false);
  const [statementModalOpen, setStatementModalOpen] = useState(false);

  useEffect(() => {
    if (selectedCustomerId) {
      vanSalesApi.getCustomerLastSoldPrices(Number(selectedCustomerId)).then((res) => {
        if (res && res.lastPrices) {
          setLastPricesMap(res.lastPrices);
        }
      }).catch(() => {});
    } else {
      setLastPricesMap({});
    }
  }, [selectedCustomerId]);

  const visiblePromoEvaluation = useVanSalePromoEvaluation({
    cart,
    cartSubtotal,
    selectedCustomerId,
    selectedCustomer,
    onPromoEvaluationChange,
  });

  const handleAutoInsertBonuses = () => {
    if (!visiblePromoEvaluation?.bonusItemsToAdd || !onAddToCart) return;
    let inserted = 0;
    let skippedNotEnabled = 0;
    for (const b of visiblePromoEvaluation.bonusItemsToAdd) {
      const alreadyBonusInCart = cart.find((c) => c.productId === b.productId && c.isBonus);
      if (!alreadyBonusInCart) {
        const invItem = inventory.find((i) => i.productId === b.productId);
        // Per-item bonus permission: a promotion alone never inserts
        // a bonus the admin did not enable on the item — the server
        // would refuse the whole sale at submit.
        if (!invItem?.bonusEnabled) {
          skippedNotEnabled++;
          continue;
        }
        onAddToCart({
          productId: b.productId,
          productName: b.productName || invItem?.productName || `بونص صنف #${b.productId}`,
          barcode: invItem?.barcode || '',
          qty: invItem?.qty || 999,
          costPrice: invItem?.costPrice || 0,
          retailPrice: 0,
          bonusEnabled: true,
        });
        if (onToggleBonus) {
          setTimeout(() => onToggleBonus(b.productId), 60);
        }
        if (b.qty > 1) {
          setTimeout(() => onUpdateCartQty(b.productId, b.qty - 1), 80);
        }
        inserted++;
      }
    }
    if (inserted > 0) {
      toast.success(`تم إدراج ${inserted} أصناف بونص ترويجي مجاني بالسلة`);
    } else if (skippedNotEnabled > 0) {
      toast.info('البونص غير مفعّل لهذا الصنف من الإدارة — فعّله من بيانات الصنف أولاً');
    } else {
      toast.info('تم إدراج البونص الترويجي بالفعل');
    }
  };

  const handleLoadSuggestedOrder = async () => {
    if (!selectedCustomerId) return;
    setIsLoadingSuggested(true);
    try {
      const res = await vanSalesApi.getCustomerSuggestedOrder(Number(selectedCustomerId));
      if (!res || !res.items || res.items.length === 0) {
        toast.info('لا توجد طلبيات سابقة مسجلة لهذا العميل');
        return;
      }
      let addedCount = 0;
      let missingStockCount = 0;
      // Every outcome of this button must speak: a press that adds
      // nothing because the usual order is already in the cart, and
      // each line the van cannot fill (named, with the van qty),
      // instead of a silent no-op or a bare missing count.
      const missingStockLines: string[] = [];
      for (const item of res.items) {
        const invItem = inventory.find((inv) => inv.productId === item.productId);
        if (invItem && invItem.qty > 0 && onAddToCart) {
          // INV-VAN-SUGGESTED-ORDER-UNIT: the suggested qty is
          // expressed in the previous order's sale unit, while van
          // stock is counted in pieces — the cap must compare both
          // in the sale unit, and the cart line must keep the
          // previous unit and its conversion factor instead of the
          // default unit the add lands in.
          const mult = Number(item.unitMultiplier || 1);
          const maxInSaleUnit = Math.floor(invItem.qty / mult);
          if (maxInSaleUnit <= 0) {
            missingStockCount++;
            missingStockLines.push(`${item.productName || invItem.productName} (متاح بالسيارة: ${invItem.qty})`);
            continue;
          }
          const qtyToAdd = Math.min(maxInSaleUnit, item.suggestedQty || 1);
          const alreadyInCart = cart.find((c) => c.productId === item.productId);
          if (!alreadyInCart) {
            onAddToCart(invItem);
            if (onChangeUnit && item.unitName) {
              onChangeUnit(item.productId, item.unitName, mult);
            }
            // The unit switch converts the just-added qty to preserve
            // pieces, so top up from the converted qty — not from 1 —
            // to land exactly on the suggested qty in the sale unit.
            const initialMult = Number(invItem.availableUnits?.[0]?.multiplier || 1);
            const convertedQty = item.unitName
              ? convertCartQtyOnUnitSwitch({ qty: 1, oldMultiplier: initialMult, newMultiplier: mult, vanPieces: invItem.qty }) ?? 1
              : 1;
            if (qtyToAdd > convertedQty) {
              onUpdateCartQty(item.productId, qtyToAdd - convertedQty);
            }
            addedCount++;
          }
        } else if (!invItem || invItem.qty <= 0) {
          missingStockCount++;
          missingStockLines.push(`${item.productName || `صنف #${item.productId}`} (متاح بالسيارة: ${invItem?.qty ?? 0})`);
        }
      }
      if (addedCount > 0) {
        toast.success(`تم إدراج ${addedCount} أصناف من الطلب المعتاد للعميل بالسلة بنجاح`);
      }
      if (missingStockCount > 0) {
        toast.warning(`يوجد ${missingStockCount} أصناف من الطلب المعتاد غير متوفرة في سيارة التوزيع حالياً: ${missingStockLines.join('، ')}`);
      }
      if (addedCount === 0 && missingStockCount === 0) {
        toast.info('الطلب المعتاد موجود بالسلة بالفعل');
      }
    } catch (err: any) {
      toast.error(err?.message || 'تعذر جلب الطلب المعتاد للعميل');
    } finally {
      setIsLoadingSuggested(false);
    }
  };

  const availableInventory = useMemo(() => {
    return inventory.filter((item) => item.qty > 0);
  }, [inventory]);

  const filteredPickerInventory = useMemo(() => {
    if (!pickerSearch.trim()) return availableInventory;
    const q = pickerSearch.toLowerCase();
    return availableInventory.filter(
      (item) => item.productName.toLowerCase().includes(q) || item.barcode.toLowerCase().includes(q),
    );
  }, [availableInventory, pickerSearch]);

  const inventorySelectOptions = useMemo(() => {
    return [
      { value: '', label: '-- ابحث أو اختر صنفاً من السيارة --' },
      ...availableInventory.map((item) => {
        const inCart = cart.find((c) => c.productId === item.productId);
        const remaining = item.qty - (inCart ? inCart.qty : 0);
        return {
          value: String(item.productId),
          label: `${item.productName} (متاح: ${remaining}) - ${item.retailPrice.toFixed(2)} ج.م`,
          hint: item.barcode ? `باركود: ${item.barcode}` : undefined,
        };
      }),
    ];
  }, [availableInventory, cart]);

  const handleQuickSelectProduct = (val: string) => {
    if (!val) return;
    const item = availableInventory.find((p) => p.productId === Number(val));
    if (item && onAddToCart) {
      onAddToCart(item);
    }
  };

  return (
    <div
      style={{
        backgroundColor: '#ffffff',
        borderRadius: '12px',
        border: '1px solid #e2e8f0',
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <SaleHeader
        cart={cart}
        customerName={selectedCustomer?.name}
        onGoToSalesHistory={onGoToSalesHistory}
      />

      {/* Selected Customer Compact Card OR Customer Selection Form */}
      {selectedCustomer ? (
        <SaleCustomerCard
          selectedCustomer={selectedCustomer}
          handleLoadSuggestedOrder={handleLoadSuggestedOrder}
          isLoadingSuggested={isLoadingSuggested}
          onSelectCustomer={onSelectCustomer}
          setStatementModalOpen={setStatementModalOpen}
        />
      ) : (
        <SaleCustomerForm
          customers={customers}
          newCustomerName={newCustomerName}
          onNewCustomerNameChange={onNewCustomerNameChange}
          onSelectCustomer={onSelectCustomer}
        />
      )}

      {/* Invoice Products Section */}
      <SaleProducts
        availableInventory={availableInventory}
        cart={cart}
        handleAutoInsertBonuses={handleAutoInsertBonuses}
        handleQuickSelectProduct={handleQuickSelectProduct}
        inventorySelectOptions={inventorySelectOptions}
        onGoToInventory={onGoToInventory}
        onUpdateCartQty={onUpdateCartQty}
        onSetCartQty={onSetCartQty}
        promoEvaluation={visiblePromoEvaluation}
        setIsPickerOpen={setIsPickerOpen}
        totalPieces={totalPieces}
        canGiveDiscount={canGiveDiscount}
        discountCapPercent={discountCapPercent}
        onAddToCart={onAddToCart}
        onChangeUnit={onChangeUnit}
        onLineDiscountChange={onLineDiscountChange}
        onToggleBonus={onToggleBonus}
      />

      {cart.length > 0 && (
        <SaleCheckout
          cart={cart}
          cartDiscount={cartDiscount}
          cartSubtotal={cartSubtotal}
          cartTotal={cartTotal}
          isSubmitting={isSubmitting}
          onSubmitSale={onSubmitSale}
          totalPieces={totalPieces}
        />
      )}

      {/* Quick Item Picker Modal - StandardDialog */}
      <SalePickerDialog
        availableInventory={availableInventory}
        cart={cart}
        cartTotal={cartTotal}
        filteredPickerInventory={filteredPickerInventory}
        isPickerOpen={isPickerOpen}
        lastPricesMap={lastPricesMap}
        onUpdateCartQty={onUpdateCartQty}
        onSetCartQty={onSetCartQty}
        pickerSearch={pickerSearch}
        setIsPickerOpen={setIsPickerOpen}
        setPickerSearch={setPickerSearch}
        totalPieces={totalPieces}
        customerName={selectedCustomer?.name}
        onAddToCart={onAddToCart}
      />

      {/* Field Customer Statement Modal */}
      {selectedCustomerId && (
        <VanCustomerStatementModal
          open={statementModalOpen}
          onClose={() => setStatementModalOpen(false)}
          customerId={Number(selectedCustomerId)}
          customerName={selectedCustomer?.name}
        />
      )}
    </div>
  );
};
