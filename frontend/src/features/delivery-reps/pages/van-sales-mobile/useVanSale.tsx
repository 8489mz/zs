// Sale tab for the van sales mobile page — pure move of the cart state,
// the cart handlers and memos, the execute-sale mutation, the sale,
// pre-sales and sales-history tabs, and the checkout and receipt modals.
// The facade calls the hook once and passes hook values as props; the
// tabs and modals take the trip data and the visit and router values
// as props.
import { useTranslation } from 'react-i18next';
import React, { useState, useMemo, useRef, useEffect, type Dispatch, type SetStateAction } from 'react';
import { useMutation, type QueryClient } from '@tanstack/react-query';
import { vanSalesApi, VanActiveTripResponse, VanStockItem, VanCustomerItineraryItem } from '@/features/delivery-reps/api/van-sales.api';
import { useServerClock } from '@/shared/hooks/use-server-clock';
import { captureVanGps } from '@/features/delivery-reps/utils/van-gps-cache';
import { correctedNowIso, getVanClockOffsetMs } from '@/features/delivery-reps/utils/van-clock';
import { vanOfflineDb } from '@/features/delivery-reps/offline/van-sales-offline.db';
import { applySaleToTripCache } from '@/features/delivery-reps/pages/van-sales-mobile/van-trip-kpi';
import { convertCartQtyOnUnitSwitch, maxQtyInSaleUnit } from '@/features/delivery-reps/components/van-sale/van-cart-unit';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { formatCurrency } from '@/lib/format';
import { Button } from '@/shared/ui/button';
import { ReceiptIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { VanSaleTab, CartItem } from '@/features/delivery-reps/components/VanSaleTab';
import {
  hasActiveBogoPromotion,
  toggleBonusLine,
} from '@/features/delivery-reps/components/van-sale/van-sale-bonus';
import { VanPreSalesTab } from '@/features/delivery-reps/components/VanPreSalesTab';
import { VanSalesHistoryTab } from '@/features/delivery-reps/components/VanSalesHistoryTab';
import { VanSaleCheckoutModal } from '@/features/delivery-reps/components/VanSaleCheckoutModal';
import { VanSalesReceiptModal } from '@/features/delivery-reps/components/VanSalesReceiptModal';
import { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';
import { buildVanPriceProof } from '@/features/delivery-reps/utils/van-price-proof.utils';
import { applyLinePrice, cartTotals, useVanCartPricing } from '@/features/delivery-reps/pages/van-sales-mobile/useVanCartPricing';
import { recordOfflineSaleFallback } from '@/features/delivery-reps/pages/van-sales-mobile/van-sale-offline-fallback';
import { vanSaleTerms } from '@/features/delivery-reps/utils/van-line-price.utils';
import { isVanOfflineQueueableError } from '@/features/delivery-reps/utils/van-queueable-error';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

export type VanMobileTabKey = 'cockpit' | 'itinerary' | 'inventory' | 'sale' | 'pre-sales' | 'sales-history' | 'collection' | 'fleet' | 'settle' | 'requisitions';

export interface UseVanSaleDeps {
  session: { token: string; rep: DriverPortalUser } | null;
  queryClient: QueryClient;
  setPendingSyncCount: Dispatch<SetStateAction<number>>;
  showAlert: (type: 'success' | 'error' | 'warning' | 'info', message: string) => void;
  data: VanActiveTripResponse | undefined;
  itinerary: VanCustomerItineraryItem[];
  activeVisit: {
    customerId: number;
    customerName: string;
    startedAt: number;
    startedTimeStr?: string;
    latitude?: number;
    longitude?: number;
    visitId?: number;
  } | null;
  handleEndVisit: () => void;
}

export function useVanSale({
  session,
  queryClient,
  setPendingSyncCount,
  showAlert,
  data,
  itinerary,
  activeVisit,
  handleEndVisit,
}: UseVanSaleDeps) {
  const [checkoutModalOpen, setCheckoutModalOpen] = useState(false);

  const [saleNotes, setSaleNotes] = useState('');
  const [deliveryProofPhoto, setDeliveryProofPhoto] = useState('');
  const [cartonsCount, setCartonsCount] = useState('');

  const [selectedCustomerId, setSelectedCustomerId] = useState<number | ''>('');
  const [newCustomerName, setNewCustomerName] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'credit' | 'card' | 'split'>('cash');
  const [cart, setCart] = useState<CartItem[]>([]);

  // INV-VAN-BONUS-PRICE-RESTORE: the cart promotion evaluation lives
  // in VanSaleTab, but the checkout modal (a sibling) needs it to waive
  // the bonus PIN when an active BOGO covers the cart — the tab lifts
  // each evaluation up through onPromoEvaluationChange.
  const [promoEvaluation, setPromoEvaluation] = useState<{
    appliedPromotions: any[];
    bonusItemsToAdd: any[];
    totalPromotionalDiscount: number;
    upsellNudges: any[];
  } | null>(null);

  const [lastSaleReceipt, setLastSaleReceipt] = useState<any | null>(null);

  // INV-VAN-OFFLINE-TIMESTAMPS: the receipt date comes from the
  // server clock anchored on the active-trip response, never the
  // raw device clock (a device clock set days off must not move a
  // printed receipt date).
  const serverClock = useServerClock(data?.serverTime, data?.serverTimezone);

  const [isCheckoutProcessing, setIsCheckoutProcessing] = useState<boolean>(false);
  const isCheckoutProcessingRef = useRef<boolean>(false);
  const pendingAutoShareWhatsAppRef = useRef<boolean>(false);
  const customerSelectedAtRef = useRef<string | null>(null);

  useEffect(() => {
    if (selectedCustomerId || newCustomerName.trim() || cart.length > 0) {
      customerSelectedAtRef.current ??= correctedNowIso();
    } else {
      customerSelectedAtRef.current = null;
    }
  }, [selectedCustomerId, newCustomerName, cart.length]);

  const allAvailableCustomers = useMemo(() => {
    const map = new Map<number, any>();
    if (data?.customers && Array.isArray(data.customers)) {
      for (const c of data.customers) {
        map.set(c.id, c);
      }
    }
    if (itinerary && Array.isArray(itinerary)) {
      for (const it of itinerary) {
        if (!map.has(it.customerId)) {
          map.set(it.customerId, {
            id: it.customerId,
            name: it.customerName,
            phone: it.customerPhone,
            address: it.customerAddress,
            balance: it.balance,
            availableCredit: it.availableCredit,
            creditLimit: it.creditLimit,
            creditUnlimited: it.creditUnlimited,
            customerCode: it.customerCode,
            route: it.route,
            district: it.district || it.route || '',
            locationUrl: it.locationUrl,
          });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  }, [data?.customers, itinerary]);

  // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: the cart prices by the
  // selected customer's type — a wholesale-typed customer is charged
  // the wholesale price, everyone else retail/credit as before.
  const selectedCustomer = useMemo(
    () => (selectedCustomerId === '' ? null : allAvailableCustomers.find((c) => String(c.id) === String(selectedCustomerId)) || null),
    [allAvailableCustomers, selectedCustomerId],
  );

  const { priceLine, repriceLines, priceOrderLines } = useVanCartPricing({
    data,
    customers: allAvailableCustomers,
    selectedCustomer,
    setCart,
    now: serverClock.now,
  });

  const addToCart = (item: VanStockItem) => {
    // A bonus auto-insert passes a stub item: price from the van row.
    const stockItem = data?.inventory?.find((it) => it.productId === item.productId) || item;
    setCart((prev) => {
      const exists = prev.find((c) => c.productId === item.productId);
      if (exists) {
        const capInSaleUnit = maxQtyInSaleUnit(item.qty, Number(exists.unitMultiplier || 1));
        if (exists.qty >= capInSaleUnit) {
          showAlert('error', `أقصى كمية متوفرة بالسيارة هي ${capInSaleUnit}`);
          return prev;
        }
        return prev.map((c) => {
          if (c.productId !== item.productId) return c;
          const nextQty = c.qty + 1;
          return applyLinePrice({ ...c, qty: nextQty }, priceLine(stockItem, nextQty, Number(c.unitMultiplier || 1)));
        });
      }
      const initialUnit = item.availableUnits?.[0];
      const mult = initialUnit?.multiplier || 1;
      const line: CartItem = {
        productId: item.productId,
        name: item.productName,
        qty: 1,
        unitPrice: 0,
        maxQty: item.qty,
        unitId: initialUnit?.id,
        unitName: initialUnit?.name || (typeof item.packagingUnit === 'string' ? item.packagingUnit : item.packagingUnit?.name) || 'قطعة',
        unitMultiplier: mult,
        availableUnits: item.availableUnits,
        costPrice: Number(item.costPrice || 0) * mult,
        bonusEnabled: Boolean(item.bonusEnabled),
        isBonus: false,
      };
      return [...prev, applyLinePrice(line, priceLine(stockItem, 1, mult))];
    });
  };

  const toggleCartItemBonus = (productId: number) => {
    setCart((prev) =>
      prev.map((c) => {
        if (c.productId === productId) {
          const nextBonus = !c.isBonus;
          if (nextBonus) {
            showAlert('info', 'تم تحديد الصنف كبونص مجاني. البونص مسموح بس ضمن عرض BOGO مفعّل من الإدارة.');
          }
          // INV-VAN-BONUS-PRICE-RESTORE: toggle-on stores the charged
          // price and zeroes the line; toggle-off restores exactly
          // that price (the recompute is the fallback only when
          // nothing was stored — see van-sale-bonus.ts).
          if (nextBonus) return toggleBonusLine(c);
          const stockItem = data?.inventory?.find((it) => it.productId === productId);
          if (!stockItem) return toggleBonusLine(c);
          const price = priceLine(stockItem, c.qty, Number(c.unitMultiplier || 1));
          return applyLinePrice(toggleBonusLine(c, price.unitPrice), price);
        }
        return c;
      }),
    );
  };

  const changeCartItemUnit = (productId: number, unitName: string, multiplier: number) => {
    setCart((prev) =>
      prev.map((c) => {
        if (c.productId === productId) {
          const stockItem = data?.inventory?.find((it) => it.productId === productId);
          const mult = multiplier || 1;
          // INV-VAN-CART-UNIT-CONVERSION: qty converts so the base
          // pieces in the cart survive the switch; a switch the van
          // stock cannot fill even once is refused, line unchanged.
          const convertedQty = convertCartQtyOnUnitSwitch({
            qty: c.qty,
            oldMultiplier: Number(c.unitMultiplier || 1),
            newMultiplier: mult,
            vanPieces: stockItem?.qty ?? c.maxQty,
          });
          if (convertedQty == null) {
            showAlert('error', 'رصيد السيارة لا يكفي لوحدة واحدة من الوحدة المختارة');
            return c;
          }
          const price = stockItem ? priceLine(stockItem, convertedQty, mult) : undefined;
          const fallbackPrice = Math.round((c.originalPrice || c.unitPrice) * mult * 100) / 100;
          const nextLine = {
            ...c,
            qty: convertedQty,
            unitId: c.availableUnits?.find((un) => un.name === unitName && Number(un.multiplier) === mult)?.id,
            unitName,
            unitMultiplier: mult,
            costPrice: stockItem ? Number(stockItem.costPrice || 0) * mult : c.costPrice,
          };
          // INV-VAN-BONUS-PRICE-RESTORE: changing the unit while the
          // line is bonus keeps the stored pre-bonus price honest.
          if (price) return applyLinePrice(nextLine, price);
          return c.isBonus ? nextLine : applyLinePrice(nextLine, { unitPrice: fallbackPrice });
        }
        return c;
      }),
    );
  };

  // INV-VAN-TYPED-QTY: +/- and the typed qty share this one
  // setter — same vehicle-stock cap, same offer/price-tier
  // repricing, qty <= 0 removes the line. A typed qty above the
  // cap lands ON the cap with a clear alert (never silently,
  // never rejected back to the old qty); the +/- path keeps its
  // refuse-and-keep behaviour via clamp=false.
  const setCartQtyInternal = (productId: number, resolve: (line: CartItem) => number, clamp: boolean) => {
    setCart((prev) =>
      prev
        .map((c) => {
          if (c.productId === productId) {
            const capInSaleUnit = maxQtyInSaleUnit(c.maxQty, Number(c.unitMultiplier || 1));
            let next = resolve(c);
            if (next > capInSaleUnit) {
              showAlert('error', `أقصى كمية متوفرة هي ${capInSaleUnit}`);
              if (!clamp) return c;
              next = capInSaleUnit;
            }
            if (next <= 0) return { ...c, qty: next };
            // A qty change can move the offer or the price-list tier; on a
            // bonus line it refreshes the stored pre-bonus price only.
            const stockItem = data?.inventory?.find((it) => it.productId === productId);
            const updated = { ...c, qty: next };
            return stockItem
              ? applyLinePrice(updated, priceLine(stockItem, next, Number(c.unitMultiplier || 1)))
              : updated;
          }
          return c;
        })
        .filter((c) => c.qty > 0),
    );
  };

  const updateCartQty = (productId: number, delta: number) => {
    setCartQtyInternal(productId, (c) => c.qty + delta, false);
  };

  const setCartQty = (productId: number, qty: number) => {
    if (!Number.isFinite(qty)) return;
    setCartQtyInternal(productId, () => qty, true);
  };

  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the per-line discount
  // is a TOTAL amount on the line (POS lineDiscount semantics),
  // clamped to the line's charged gross — the server re-checks it
  // against the tenant cap, this only keeps the cart honest.
  const updateCartLineDiscount = (productId: number, amount: number) => {
    setCart((prev) =>
      prev.map((c) => {
        if (c.productId !== productId || c.isBonus) return c;
        const gross = c.qty * c.unitPrice;
        const next = Math.max(0, Math.min(gross, amount));
        return { ...c, lineDiscount: next > 0 || !Number.isFinite(next) ? next : undefined };
      }),
    );
  };

  // cart carries cash-term prices; creditSale is the same basket as a
  // credit or partial sale charges it.
  const cashSale = useMemo(() => cartTotals(cart), [cart]);
  const creditSale = useMemo(() => cartTotals(repriceLines(cart, 'credit')), [cart, repriceLines]);
  const { total: cartTotal, subtotal: cartSubtotal, discount: cartDiscount } = cashSale;

  // Stable clientTxId (same pattern as useVanSettle's
  // useStableIdempotencyKey): a retry of the SAME basket after a
  // 502/503/504 — where the server may have committed but the
  // gateway lost the response — reuses the exact clientTxId, so the
  // backend deduplicates instead of issuing a second invoice. The
  // key resets only on success (run() clears it, including the
  // offline-queue success) or when the basket/money fingerprint
  // changes; releaseOnClientError stays off so no error path mints a
  // fresh id for the same basket. GPS/PIN/photo are excluded from
  // the fingerprint: they can legitimately differ on a retry of the
  // same sale and must not rotate the id.
  const saleIdempotency = useStableIdempotencyKey();
  const executeSaleAttempt = async (basket: any) => {
    // Attached here, outside the idempotency fingerprint: its issue time
    // changes on every fetch and must not mint a new clientTxId.
    const payload = { ...basket, priceProof: buildVanPriceProof(data, basket) };
    const isActuallyOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    if (isActuallyOffline) {
      return recordOfflineSaleFallback(payload, data);
    }

    try {
      return await vanSalesApi.executeSale(payload);
    } catch (err: any) {
      // Deploy window: the http layer already retried a maintenance
      // 503 for its full budget; if the write still cannot land
      // (maintenance/gateway/network), queue it in the offline
      // outbox under the same clientTxId instead of losing the sale.
      if (isVanOfflineQueueableError(err)) {
        return recordOfflineSaleFallback(payload, data);
      }
      throw err;
    }
  };

  // What was actually sent, for the receipt.
  const soldSaleRef = useRef<any>(null);
  const executeSaleMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (payload: any) => {
      soldSaleRef.current = payload;
      return saleIdempotency.run(
        (key) => executeSaleAttempt({ ...payload, clientTxId: `van_sale_${key}` }),
        {
          scope: `van-sale:${payload.tripId}`,
          fingerprint: JSON.stringify({
            tripId: payload.tripId,
            customerId: payload.customerId,
            customerName: payload.customerName,
            paymentMethod: payload.paymentMethod,
            paidAmount: payload.paidAmount,
            cashDiscountAmount: payload.cashDiscountAmount,
            subtotal: payload.subtotal,
            discount: payload.discount,
            items: payload.items,
          }),
          releaseOnClientError: false,
        },
      );
    },
    onSuccess: (res: any) => {
      const sold = soldSaleRef.current;
      // INV-VAN-PORTAL-KPI-STRIP-LAG: apply the just-completed sale
      // to the cached trip row at once, before the invalidation
      // below — the strip reads that row, and a refetch that misses
      // would otherwise leave it one sale behind for up to 60s.
      // The bump keys on the money the result says moved, so a
      // deduped reply (0/0) and an offline sale (already bumped in
      // the snapshot) change nothing; the bumped row is also written
      // to the offline snapshot, so a refetch that falls back to it
      // still shows the sale. The invalidation that follows
      // refetches and the server row confirms or corrects the bump.
      const prevTrip = queryClient.getQueryData<VanActiveTripResponse>(['van-sales-active-trip']);
      const bumpedTrip = applySaleToTripCache(prevTrip, res);
      if (bumpedTrip && bumpedTrip !== prevTrip) {
        queryClient.setQueryData(['van-sales-active-trip'], bumpedTrip);
        void vanOfflineDb.saveSnapshot(bumpedTrip, session);
      }
      vanOfflineDb.getPendingCount().then(setPendingSyncCount);
      const isOff = res?.isOffline;
      if (isOff) {
        toast.success(`تم حفظ الفاتورة أوفلاين #${res.docNo} بمبلغ ${formatCurrency(res.total)} ${getGlobalCurrencySymbol()} وسيتم ترحيلها آلياً عند عودة الشبكة.`);
        if (res?.stockWarning) toast.warning(res.stockWarning);
      } else {
        showAlert('success', `تم إصدار الفاتورة #${res.docNo} بمبلغ ${formatCurrency(res.total)} ${getGlobalCurrencySymbol()} بنجاح!`);
      }
      if (activeVisit) {
        const durationMins = Math.max(1, Math.round((Date.now() - activeVisit.startedAt) / 60000));
        toast.success(`تم إتمام زيارة المحل "${activeVisit.customerName}" (استغرقت ${durationMins} دقيقة)`);
        handleEndVisit();
      }
      const matchedCustomer = allAvailableCustomers.find((c) => String(c.id) === String(selectedCustomerId));
      setLastSaleReceipt({
        ...res,
        autoShareWhatsApp: pendingAutoShareWhatsAppRef.current,
        // The receipt shows the price set that was actually sold.
        subtotal: res.subtotal ?? sold.subtotal,
        discount: res.discount ?? sold.discount,
        paidAmount: res.cashPaid,
        remainingCredit: res.creditOwed,
        customerTotalBalance: matchedCustomer?.balance != null ? Number(matchedCustomer.balance) : undefined,
        packagingBreakdown: {
          cartonsCount: Number(cartonsCount) || 0,
          piecesCount: cart.reduce((s, it) => s + exactBaseQty(it.qty, it.unitMultiplier || 1), 0),
          itemsCount: cart.length,
        },
        deliveryProofPhoto: deliveryProofPhoto || undefined,
        customerName: res.customerName || matchedCustomer?.name || newCustomerName || 'عميل نقدي',
        customerPhone: matchedCustomer?.phone || '',
        customerCode: matchedCustomer?.customerCode || '',
        customerAddress: matchedCustomer?.address || '',
        items: sold.items.map((c: any) => ({
          productId: c.productId,
          name: cart.find((line) => line.productId === c.productId)?.name,
          qty: c.qty,
          unitPrice: c.unitPrice,
          originalPrice: c.originalPrice,
          lineTotal: c.qty * c.unitPrice,
          unitName: c.unitName,
          unitMultiplier: c.unitMultiplier,
          isBonus: c.isBonus,
          bonusReason: c.bonusReason,
        })),
        repName: data?.trip?.repName || (session?.rep as any)?.name || 'مندوب التوزيع',
        vehiclePlate: data?.assignedVehicle?.plateNumber || data?.trip?.vehiclePlate || '',
        warehouseName: data?.trip?.sourceWarehouseName || '',
        date: serverClock.now().toISOString(),
      });
      setCheckoutModalOpen(false);
      setSaleNotes('');
      setDeliveryProofPhoto('');
      setCartonsCount('');
      setCart([]);
      setSelectedCustomerId('');
      setNewCustomerName('');
      customerSelectedAtRef.current = null;
      queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
      queryClient.invalidateQueries({ queryKey: ['driver-itinerary'] });
      queryClient.invalidateQueries({ queryKey: ['driver-sales-history'] });
    },
    onError: (err: any) => {
      // Prices changed while this cart was open: fetch them at once.
      if (err?.code === 'VAN_PRICES_UPDATED') {
        queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
      }
      showAlert('error', err?.message || 'فشل إصدار الفاتورة');
    },
    onSettled: () => {
      isCheckoutProcessingRef.current = false;
      setIsCheckoutProcessing(false);
    },
  });

  return {
    checkoutModalOpen,
    setCheckoutModalOpen,
    saleNotes,
    setSaleNotes,
    deliveryProofPhoto,
    setDeliveryProofPhoto,
    cartonsCount,
    setCartonsCount,
    selectedCustomerId,
    setSelectedCustomerId,
    newCustomerName,
    setNewCustomerName,
    paymentMethod,
    setPaymentMethod,
    cart,
    setCart,
    lastSaleReceipt,
    setLastSaleReceipt,
    isCheckoutProcessing,
    setIsCheckoutProcessing,
    isCheckoutProcessingRef,
    pendingAutoShareWhatsAppRef,
    customerSelectedAtRef,
    addToCart,
    priceOrderLines,
    toggleCartItemBonus,
    changeCartItemUnit,
    updateCartQty,
    setCartQty,
    updateCartLineDiscount,
    allAvailableCustomers,
    selectedCustomer,
    cartTotal,
    cartSubtotal,
    cartDiscount,
    creditSale,
    promoEvaluation,
    setPromoEvaluation,
    executeSaleMutation,
  };
}

export interface SaleTabProps {
  sale: ReturnType<typeof useVanSale>;
  data: VanActiveTripResponse | undefined;
  startTripMutation: { isPending: boolean; mutate: () => void };
  activeVisit: UseVanSaleDeps['activeVisit'];
  handleStartVisit: (customerId: number, customerName: string, onSuccess?: () => void) => Promise<void>;
  session: UseVanSaleDeps['session'];
  showAlert: UseVanSaleDeps['showAlert'];
  setActiveTab: React.Dispatch<React.SetStateAction<VanMobileTabKey>>;
}

export const SaleTab: React.FC<SaleTabProps> = ({
  sale,
  data,
  startTripMutation,
  activeVisit,
  handleStartVisit,
  session,
  showAlert,
  setActiveTab,
}) => {
  const { t: __t } = useTranslation();
  const {
    allAvailableCustomers,
    selectedCustomerId,
    setSelectedCustomerId,
    newCustomerName,
    setNewCustomerName,
    paymentMethod,
    setPaymentMethod,
    cart,
    updateCartQty,
    setCartQty,
    updateCartLineDiscount,
    toggleCartItemBonus,
    changeCartItemUnit,
    setPromoEvaluation,
    cartTotal,
    addToCart,
    deliveryProofPhoto,
    setDeliveryProofPhoto,
    cartonsCount,
    setCartonsCount,
    executeSaleMutation,
    setCheckoutModalOpen,
  } = sale;
  return (
    <>
            {/* TAB CONTENT: SALE */}
              {data?.hasActiveTrip ? (
                <VanSaleTab
                  customers={allAvailableCustomers}
                  selectedCustomerId={selectedCustomerId}
                  onSelectCustomer={(val) => {
                    if (val) {
                      const cust = allAvailableCustomers.find((c) => c.id === Number(val));
                      if (cust && (!activeVisit || activeVisit.customerId !== Number(val))) {
                        handleStartVisit(Number(val), cust.name, () => {
                          setSelectedCustomerId(val);
                          setNewCustomerName('');
                        });
                        return;
                      }
                      setSelectedCustomerId(val);
                      setNewCustomerName('');
                    } else {
                      setSelectedCustomerId('');
                    }
                  }}
                  newCustomerName={newCustomerName}
                  onNewCustomerNameChange={setNewCustomerName}
                  paymentMethod={paymentMethod}
                  onPaymentMethodChange={setPaymentMethod}
                  cart={cart}
                  onUpdateCartQty={updateCartQty}
                  onSetCartQty={setCartQty}
                  onToggleBonus={toggleCartItemBonus}
                  // INV-VAN-BONUS-PRICE-RESTORE: the tab lifts each
                  // cart promotion evaluation up so the checkout modal
                  // can waive the bonus PIN when an active BOGO
                  // covers the cart.
                  onPromoEvaluationChange={setPromoEvaluation}
                  onChangeUnit={changeCartItemUnit}
                  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the
                  // per-line discount input shows only when the rep
                  // may discount and the tenant cap is above zero.
                  canGiveDiscount={session?.rep?.permissions?.can_give_discount === true}
                  discountCapPercent={data?.discountCapPercent}
                  onLineDiscountChange={updateCartLineDiscount}
                  cartTotal={cartTotal}
                  inventory={data?.inventory || []}
                  onAddToCart={addToCart}
                  deliveryProofPhoto={deliveryProofPhoto}
                  onDeliveryProofPhotoChange={setDeliveryProofPhoto}
                  cartonsCount={cartonsCount}
                  onCartonsCountChange={setCartonsCount}
                  onGoToInventory={() => setActiveTab('inventory')}
                  onGoToSalesHistory={() => setActiveTab('sales-history')}
                  onSubmitSale={() => {
                    if (cart.length === 0) {
                      showAlert('error', __t('delivery_reps.van_sales_mobile_page.s168', __t('delivery_reps.van_sales_mobile_page.s168', "السلة فارغة حالياً. يرجى اختيار صنف واحد على الأقل لإصدار الفاتورة.")));
                      return;
                    }
                    if (selectedCustomerId && (!activeVisit || activeVisit.customerId !== Number(selectedCustomerId))) {
                      const cust = allAvailableCustomers.find((c) => c.id === Number(selectedCustomerId));
                      // INV-VAN-COLLECTION-GUARD-CONTINUATION: the visit is
                      // started with the checkout as its continuation —
                      // discarding it here made the first submit a no-op.
                      // The GPS warning shows only when GPS is actually
                      // mandatory for this rep (flag !== false).
                      if (session?.rep?.permissions?.require_gps_on_visit !== false) {
                        showAlert('warning', `يلزم تفعيل الـ GPS وبدء زيارة العميل "${cust?.name || ''}" أولاً لإصدار الفاتورة.`);
                      }
                      if (cust) {
                        handleStartVisit(Number(selectedCustomerId), cust.name, () => setCheckoutModalOpen(true));
                      }
                      return;
                    }
                    setCheckoutModalOpen(true);
                  }}
                  isSubmitting={executeSaleMutation.isPending}
                />
              ) : (
                <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', border: '1px solid #e2e8f0', padding: '36px 20px', textAlign: 'center' }}>
                  <div style={{ width: '56px', height: '56px', backgroundColor: '#eef2ff', borderRadius: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 12px' }}>
                    <ReceiptIcon size={28} color="#170e5e" />
                  </div>
                  <h3 style={{ fontSize: '16px', fontWeight: 800, color: '#0f172a', margin: '0 0 6px' }}>{__t('delivery_reps.van_sales_mobile_page.s169', __t('delivery_reps.van_sales_mobile_page.s169', "نقطة بيع الفاتورة السريعة"))}</h3>
                  <p style={{ fontSize: '12.5px', color: '#64748b', margin: '0 auto 16px', maxWidth: '380px', lineHeight: 1.5 }}>
                    {__t('delivery_reps.van_sales_mobile_page.s170', __t('delivery_reps.van_sales_mobile_page.s170', "لبدء إضافة الأصناف وإصدار الفواتير للعملاء وإرفاق صور التسليم، يرجى بدء رحلة التوزيع أولاً."))}
                  </p>
                  <Button
                    variant="primary"
                    onClick={() => startTripMutation.mutate()}
                    disabled={startTripMutation.isPending}
            style={{
              backgroundColor: '#170e5e',
              color: '#ffffff',
              fontSize: '12.5px',
              fontWeight: 800,
            }}
                  >
                    {startTripMutation.isPending ? __t('delivery_reps.van_sales_mobile_page.s171', __t('delivery_reps.van_sales_mobile_page.s171', "جاري بدء الرحلة...")) : __t('delivery_reps.van_sales_mobile_page.s172', __t('delivery_reps.van_sales_mobile_page.s172', "بدء رحلة التوزيع الآن"))}
                  </Button>
                </div>
              )}
    </>
  );
};

export interface PreSalesTabProps {
  sale: ReturnType<typeof useVanSale>;
  activeVisit: UseVanSaleDeps['activeVisit'];
  handleStartVisit: (customerId: number, customerName: string, onSuccess?: () => void) => Promise<void>;
  session: UseVanSaleDeps['session'];
}

export const PreSalesTab: React.FC<PreSalesTabProps> = ({
  sale,
  activeVisit,
  handleStartVisit,
  session,
}) => {
  const {
    allAvailableCustomers,
    selectedCustomerId,
    setSelectedCustomerId,
    setNewCustomerName,
  } = sale;
  return (
    <>
            {/* TAB CONTENT: PRE-SALES (Order Booking from Main Warehouse) */}
              <VanPreSalesTab
                customers={allAvailableCustomers}
                selectedCustomerId={selectedCustomerId}
                onSelectCustomer={(val) => {
                  if (val) {
                    const cust = allAvailableCustomers.find((c) => c.id === Number(val));
                    if (cust && (!activeVisit || activeVisit.customerId !== Number(val))) {
                      handleStartVisit(Number(val), cust.name, () => {
                        setSelectedCustomerId(val);
                        setNewCustomerName('');
                      });
                      return;
                    }
                    setSelectedCustomerId(val);
                    setNewCustomerName('');
                  } else {
                    setSelectedCustomerId('');
                  }
                }}
                repId={session!.rep.id}
                repName={session!.rep.name}
              />
    </>
  );
};

export interface SalesHistoryTabProps {
  sale: ReturnType<typeof useVanSale>;
  data: VanActiveTripResponse | undefined;
  setActiveTab: React.Dispatch<React.SetStateAction<VanMobileTabKey>>;
}

export const SalesHistoryTab: React.FC<SalesHistoryTabProps> = ({
  sale,
  data,
  setActiveTab,
}) => {
  const { t: __t } = useTranslation();
  const { allAvailableCustomers, setLastSaleReceipt } = sale;
  return (
    <>
            {/* TAB CONTENT: SALES HISTORY */}
              <VanSalesHistoryTab
                tripId={data?.trip?.id}
                customers={allAvailableCustomers}
                onViewReceipt={(receiptData) => setLastSaleReceipt(receiptData)}
                onGoToNewSale={() => setActiveTab('sale')}
                warehouseName={data?.trip?.sourceWarehouseName}
        isBlindCash={data?.isBlindCash ?? data?.isBlindSettlement ?? false}
              />
    </>
  );
};

export interface SaleCheckoutModalProps {
  sale: ReturnType<typeof useVanSale>;
  data: VanActiveTripResponse | undefined;
  session: UseVanSaleDeps['session'];
  activeVisit?: UseVanSaleDeps['activeVisit'];
  awaitPendingCheckIn?: (maxWaitMs?: number) => Promise<void>;
}

export const SaleCheckoutModal: React.FC<SaleCheckoutModalProps> = ({ sale, data, session, activeVisit, awaitPendingCheckIn }) => {
  const {
    checkoutModalOpen, setCheckoutModalOpen, cart, cartTotal, cartSubtotal, cartDiscount, promoEvaluation,
    cartonsCount, setCartonsCount, deliveryProofPhoto, setDeliveryProofPhoto, saleNotes, setSaleNotes,
    isCheckoutProcessing, setIsCheckoutProcessing, isCheckoutProcessingRef, pendingAutoShareWhatsAppRef,
    customerSelectedAtRef, selectedCustomerId, newCustomerName, allAvailableCustomers, executeSaleMutation,
    creditSale,
  } = sale;
  return (
    <>
      {/* Field Sale Checkout & Payment Modal */}
      {data?.trip && checkoutModalOpen && (
        <VanSaleCheckoutModal
          open={checkoutModalOpen}
          onClose={() => setCheckoutModalOpen(false)}
          cart={cart}
          cartTotal={cartTotal}
          cartSubtotal={cartSubtotal}
          cartDiscount={cartDiscount}
          creditSale={creditSale}
          cartItemsCount={cart.length}
          cartTotalPieces={cart.reduce((s, it) => s + it.qty, 0)}
          customer={allAvailableCustomers.find((c) => String(c.id) === String(selectedCustomerId)) || null}
          newCustomerName={newCustomerName}
          cartonsCount={cartonsCount}
          onCartonsCountChange={setCartonsCount}
          deliveryProofPhoto={deliveryProofPhoto}
          onDeliveryProofPhotoChange={setDeliveryProofPhoto}
          notes={saleNotes}
          onNotesChange={setSaleNotes}
          isSubmitting={isCheckoutProcessing || executeSaleMutation.isPending}
          canGiveDiscount={session?.rep?.permissions?.can_give_discount === true}
          // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the invoice
          // discount section needs the per-rep invoice permission
          // AND the tenant cap (the server enforces both).
          canGiveInvoiceDiscount={session?.rep?.permissions?.can_give_invoice_discount === true}
          // INV-VAN-BONUS-PRICE-RESTORE: the bonus PIN is waived
          // when the cart promotion evaluation shows an active BOGO
          // (the server already waives it in that case); a missing
          // evaluation never waives — the PIN is still demanded.
          hasActiveBogoPromotion={hasActiveBogoPromotion(promoEvaluation?.appliedPromotions)}
          discountCapPercent={data?.discountCapPercent}
          systemCashDiscountPercent={Number(data?.cashDiscountPercent || 0)}
          taxRate={Number(data?.taxRate || 0)} taxMode={data?.taxMode}
          onConfirmCheckout={async (checkoutData) => {
            if (isCheckoutProcessingRef.current || executeSaleMutation.isPending) {
              return;
            }
            isCheckoutProcessingRef.current = true;
            setIsCheckoutProcessing(true);
            pendingAutoShareWhatsAppRef.current = Boolean(checkoutData.autoShareWhatsApp);

            // No clientTxId minted here: executeSaleMutation owns
            // the stable one (reused on a 502/503/504 retry of the
            // same basket, reset only on success/basket change).

            // Wait briefly for an in-flight check-in so the server links the open visit inside the sale tx.
            await awaitPendingCheckIn?.(1200);
            // Reliable GPS: low-accuracy first (Sunmi) -> high-accuracy -> activeVisit -> cache -> ONE honest reason.
            const visitCoords = activeVisit?.latitude != null && activeVisit?.longitude != null
              ? { lat: activeVisit.latitude, lng: activeVisit.longitude }
              : null;
            const { lat: gpsLat, lng: gpsLng, missingReason: gpsMissingReason } = await captureVanGps({ fallbackCoords: visitCoords });
            const visitStartedAt = activeVisit && (!selectedCustomerId || Number(activeVisit.customerId) === Number(selectedCustomerId))
              ? new Date(activeVisit.startedAt + getVanClockOffsetMs()).toISOString()
              : customerSelectedAtRef.current || undefined;

            if (gpsLat != null && gpsLng != null && data.trip?.id) {
              void vanSalesApi.recordBreadcrumb({ tripId: data.trip.id, latitude: gpsLat, longitude: gpsLng }).catch(() => {});
            }
            // The final method picks the price set: credit and partial
            // sales send the credit-term lines and their totals.
            const sold = vanSaleTerms(checkoutData.paymentMethod) === 'credit'
              ? creditSale
              : { cart, subtotal: cartSubtotal, discount: cartDiscount };
            try {
              executeSaleMutation.mutate({
                tripId: data.trip!.id,
                customerId: selectedCustomerId ? Number(selectedCustomerId) : undefined,
                customerName: newCustomerName || undefined,
                paymentMethod: checkoutData.paymentMethod,
                paidAmount: checkoutData.paidAmount,
                cashDiscountAmount: checkoutData.cashDiscountAmount,
                // Smart-discount gate only; the offline fallback
                // refuses to queue a sale carrying it (PIN is
                // verified online, never stored on the device).
                supervisorOverridePin: checkoutData.supervisorOverridePin,
                subtotal: sold.subtotal,
                discount: sold.discount,
                notes: [checkoutData.notes, checkoutData.geofenceWarning].filter(Boolean).join(' — ') || undefined,
                deliveryGpsLat: gpsLat,
                deliveryGpsLng: gpsLng,
                gpsMissingReason,
                visitStartedAt,
                deliveryProofPhoto: checkoutData.deliveryProofPhoto || deliveryProofPhoto || undefined,
                transferReference: checkoutData.transferReference,
                transferReceiptUrl: checkoutData.transferReceiptUrl,
                recipientName: checkoutData.recipientName,
                recipientPhone: checkoutData.recipientPhone,
                recipientRole: checkoutData.recipientRole,
                recipientSignature: checkoutData.recipientSignature,
                packagingBreakdown: checkoutData.cartonsCount
                  ? {
                      cartonsCount: Number(checkoutData.cartonsCount) || 0,
                      piecesCount: cart.reduce((s, it) => s + exactBaseQty(it.qty, it.unitMultiplier || 1), 0),
                      itemsCount: cart.length,
                    }
                  : undefined,
                items: sold.cart.map((c) => ({
                  productId: c.productId,
                  qty: c.qty,
                  unitPrice: c.unitPrice,
                  originalPrice: c.originalPrice,
                  unitId: c.unitId,
                  unitName: c.unitName,
                  unitMultiplier: c.unitMultiplier,
                  isBonus: c.isBonus,
                  bonusReason: c.bonusReason,
                  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the
                  // per-line discount travels with the item — through
                  // the online mutate and the offline outbox alike.
                  lineDiscount: c.lineDiscount,
                })),
              });
            } catch (err) {
              isCheckoutProcessingRef.current = false;
              setIsCheckoutProcessing(false);
            }
          }}
        />
      )}
    </>
  );
};

export interface SalesReceiptModalProps {
  sale: ReturnType<typeof useVanSale>;
  data: VanActiveTripResponse | undefined;
}

export const SalesReceiptModal: React.FC<SalesReceiptModalProps> = ({
  sale,
  data,
}) => {
  const { t: __t } = useTranslation();
  const { lastSaleReceipt, setLastSaleReceipt } = sale;
  return (
    <>
      {/* Sale Receipt Modal */}
      {lastSaleReceipt && (
        <VanSalesReceiptModal
          receipt={lastSaleReceipt}
          onClose={() => setLastSaleReceipt(null)}
          warehouseName={data?.trip?.sourceWarehouseName}
        />
      )}
    </>
  );
};
