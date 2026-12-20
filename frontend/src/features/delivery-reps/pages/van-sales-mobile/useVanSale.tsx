// Sale tab for the van sales mobile page — pure move of the cart state,
// the cart handlers and memos, the execute-sale mutation, the sale,
// pre-sales and sales-history tabs, and the checkout and receipt modals.
// The facade calls the hook once and passes hook values as props; the
// tabs and modals take the trip data and the visit and router values
// as props.
import { useTranslation } from 'react-i18next';
import React, { useState, useMemo, useRef, useEffect, useCallback, type Dispatch, type SetStateAction } from 'react';
import { useMutation, type QueryClient } from '@tanstack/react-query';
import { vanSalesApi, VanActiveTripResponse, VanStockItem, VanCustomerItineraryItem } from '@/features/delivery-reps/api/van-sales.api';
import { useServerClock } from '@/shared/hooks/use-server-clock';
import { vanOfflineDb } from '@/features/delivery-reps/offline/van-sales-offline.db';
import { assertNoSupervisorPinForOffline } from '@/features/delivery-reps/offline/van-offline-serializers';
import { applySaleToTripCache } from '@/features/delivery-reps/pages/van-sales-mobile/van-trip-kpi';
import { convertCartQtyOnUnitSwitch, maxQtyInSaleUnit } from '@/features/delivery-reps/components/van-sale/van-cart-unit';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { Button } from '@/shared/ui/button';
import { ReceiptIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { VanSaleTab, CartItem } from '@/features/delivery-reps/components/VanSaleTab';
import {
  hasActiveBogoPromotion,
  refreshStoredBonusPrice,
  toggleBonusLine,
} from '@/features/delivery-reps/components/van-sale/van-sale-bonus';
import { VanPreSalesTab } from '@/features/delivery-reps/components/VanPreSalesTab';
import { VanSalesHistoryTab } from '@/features/delivery-reps/components/VanSalesHistoryTab';
import { VanSaleCheckoutModal } from '@/features/delivery-reps/components/VanSaleCheckoutModal';
import { VanSalesReceiptModal } from '@/features/delivery-reps/components/VanSalesReceiptModal';
import { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';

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
            creditLimit: it.creditLimit,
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

  // Mirror server price-list resolution (resolveListEffectivePrice) locally so the rep sees
  // the exact customer price-list price BEFORE checkout instead of being surprised on submit.
  const resolvePreviewBasePiecePrice = useCallback(
    (item: VanStockItem | undefined, baseQtyPieces: number): number => {
      if (!item) return 0;
      const isWholesaleCust = selectedCustomer?.customer_type === 'wholesale';
      const isCreditCust = selectedCustomer?.customer_type === 'credit';
      const basePrice =
        isWholesaleCust && item.wholesalePrice != null && Number(item.wholesalePrice) > 0
          ? Number(item.wholesalePrice)
          : isCreditCust && item.creditPrice != null && Number(item.creditPrice) > 0
          ? Number(item.creditPrice)
          : Number(item.retailPrice || 0);

      const lists = data?.priceLists || [];
      if (!lists.length) return basePrice;
      const assignedId = selectedCustomer?.priceListId != null ? Number(selectedCustomer.priceListId) : null;
      const activeList =
        (assignedId ? lists.find((pl) => pl.id === assignedId) : undefined) ||
        lists.find((pl) => pl.isDefault);
      if (!activeList) return basePrice;

      const qtyPieces = Math.max(1, Number(baseQtyPieces || 1));
      const matchingProdRule = activeList.items
        .filter((r) => r.productId === item.productId && r.minQuantity <= qtyPieces)
        .sort((a, b) => b.minQuantity - a.minQuantity)[0];
      const matchingCatRule =
        !matchingProdRule && item.categoryId != null
          ? activeList.items
              .filter((r) => r.productId == null && r.categoryId === item.categoryId && r.minQuantity <= qtyPieces)
              .sort((a, b) => b.minQuantity - a.minQuantity)[0]
          : undefined;
      const matched = matchingProdRule || matchingCatRule;
      const isMarkupCost = activeList.type === 'markup_cost';
      const unitCost = Math.max(0, Number(item.costPrice || 0));

      if (matched) {
        if (matched.fixedPrice != null && matched.fixedPrice >= 0) {
          return Number(matched.fixedPrice);
        }
        if (matched.discountPercent != null && matched.discountPercent > 0) {
          if (isMarkupCost && unitCost > 0) {
            return Math.round(unitCost * (1 + matched.discountPercent / 100) * 100) / 100;
          }
          return Math.round(Math.max(0, basePrice * (1 - matched.discountPercent / 100)) * 100) / 100;
        }
      }
      if (activeList.defaultDiscountPercent > 0) {
        if (isMarkupCost && unitCost > 0) {
          return Math.round(unitCost * (1 + activeList.defaultDiscountPercent / 100) * 100) / 100;
        }
        return Math.round(Math.max(0, basePrice * (1 - activeList.defaultDiscountPercent / 100)) * 100) / 100;
      }
      return basePrice;
    },
    [selectedCustomer, data?.priceLists],
  );

  // Reprice existing cart lines whenever the selected customer (and therefore price tier/list) changes.
  useEffect(() => {
    if (!data?.inventory?.length) return;
    setCart((prev) => {
      if (!prev.length) return prev;
      let changed = false;
      const next = prev.map((c) => {
        if (c.isBonus) return c;
        const stockItem = data.inventory.find((it) => it.productId === c.productId);
        if (!stockItem) return c;
        const mult = Number(c.unitMultiplier || 1);
        const piecePrice = resolvePreviewBasePiecePrice(stockItem, c.qty * mult);
        const nextPrice = Math.round(piecePrice * mult * 100) / 100;
        if (Math.abs(nextPrice - c.unitPrice) > 0.001) {
          changed = true;
          return { ...c, unitPrice: nextPrice };
        }
        return c;
      });
      return changed ? next : prev;
    });
  }, [selectedCustomerId, resolvePreviewBasePiecePrice, data?.inventory]);

  const addToCart = (item: VanStockItem) => {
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
          const mult = Number(c.unitMultiplier || 1);
          const nextPrice = c.isBonus ? 0 : Math.round(resolvePreviewBasePiecePrice(item, nextQty * mult) * mult * 100) / 100;
          return { ...c, qty: nextQty, unitPrice: nextPrice };
        });
      }
      const initialUnit = item.availableUnits?.[0];
      const mult = initialUnit?.multiplier || 1;
      const startUnitPrice = Math.round(resolvePreviewBasePiecePrice(item, mult) * mult * 100) / 100;
      return [
        ...prev,
        {
          productId: item.productId,
          name: item.productName,
          qty: 1,
          unitPrice: startUnitPrice,
          originalPrice: item.originalPrice,
          offerBadge: item.offerBadge,
          maxQty: item.qty,
          unitId: initialUnit?.id,
          unitName: initialUnit?.name || (typeof item.packagingUnit === 'string' ? item.packagingUnit : item.packagingUnit?.name) || 'قطعة',
          unitMultiplier: mult,
          availableUnits: item.availableUnits,
          isBonus: false,
        },
      ];
    });
  };

  const toggleCartItemBonus = (productId: number) => {
    setCart((prev) =>
      prev.map((c) => {
        if (c.productId === productId) {
          const nextBonus = !c.isBonus;
          if (nextBonus) {
            showAlert('info', 'تم تحديد الصنف كبونص مجاني. سيتطلب اعتماد المشرف برمز PIN عند إتمام الفاتورة ما لم يتوفر عرض ترويجي نشط.');
          }
          // INV-VAN-BONUS-PRICE-RESTORE: toggle-on stores the charged
          // price and zeroes the line; toggle-off restores exactly
          // that price (the recompute is the fallback only when
          // nothing was stored — see van-sale-bonus.ts).
          if (nextBonus) return toggleBonusLine(c);
          const stockItem = data?.inventory?.find((it) => it.productId === productId);
          const mult = Number(c.unitMultiplier || 1);
          const recomputed = stockItem
            ? Math.round(resolvePreviewBasePiecePrice(stockItem, c.qty * mult) * mult * 100) / 100
            : undefined;
          return toggleBonusLine(c, recomputed);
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
          const basePrice = stockItem
            ? resolvePreviewBasePiecePrice(stockItem, convertedQty * mult)
            : (c.originalPrice || c.unitPrice);
          const newUnitPrice = c.isBonus ? 0 : Math.round(basePrice * mult * 100) / 100;
          const nextLine = {
            ...c,
            qty: convertedQty,
            unitId: c.availableUnits?.find((un) => un.name === unitName && Number(un.multiplier) === mult)?.id,
            unitName,
            unitMultiplier: mult,
            unitPrice: newUnitPrice,
            lineDiscount: c.lineDiscount
              ? Math.min(c.lineDiscount, convertedQty * newUnitPrice) || undefined
              : undefined,
          };
          // INV-VAN-BONUS-PRICE-RESTORE: changing the unit while the
          // line is bonus keeps the stored pre-bonus price honest —
          // otherwise toggle-off restores the old unit's price.
          return c.isBonus && stockItem
            ? refreshStoredBonusPrice(nextLine, Math.round(basePrice * mult * 100) / 100)
            : nextLine;
        }
        return c;
      }),
    );
  };

  const updateCartQty = (productId: number, delta: number) => {
    setCart((prev) =>
      prev
        .map((c) => {
          if (c.productId === productId) {
            const next = c.qty + delta;
            const capInSaleUnit = maxQtyInSaleUnit(c.maxQty, Number(c.unitMultiplier || 1));
            if (next > capInSaleUnit) {
              showAlert('error', `أقصى كمية متوفرة هي ${capInSaleUnit}`);
              return c;
            }
            if (next <= 0) return { ...c, qty: next };
            const stockItem = data?.inventory?.find((it) => it.productId === productId);
            const mult = Number(c.unitMultiplier || 1);
            const nextPrice =
              !c.isBonus && stockItem
                ? Math.round(resolvePreviewBasePiecePrice(stockItem, next * mult) * mult * 100) / 100
                : c.unitPrice;
            const updated = { ...c, qty: next, unitPrice: nextPrice };
            // INV-VAN-BONUS-PRICE-RESTORE: a qty change while the
            // line is bonus refreshes the stored pre-bonus price
            // (tier prices can move with qty); the charged price
            // stays 0 until toggle-off.
            return c.isBonus && stockItem
              ? refreshStoredBonusPrice(
                  updated,
                  Math.round(resolvePreviewBasePiecePrice(stockItem, next * mult) * mult * 100) / 100,
                )
              : updated;
          }
          return c;
        })
        .filter((c) => c.qty > 0),
    );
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
        const next = Math.max(0, Math.min(gross, Number(amount) || 0));
        return { ...c, lineDiscount: next > 0 ? next : undefined };
      }),
    );
  };

  const cartTotal = useMemo(() => cart.reduce((sum, c) => sum + (c.isBonus ? 0 : c.qty * c.unitPrice - (c.lineDiscount || 0)), 0), [cart]);

  const cartSubtotal = useMemo(() => {
    return cart.reduce((sum, c) => {
      if (c.isBonus) return sum;
      const orig = (c.originalPrice && c.originalPrice > c.unitPrice) ? c.originalPrice : c.unitPrice;
      return sum + c.qty * orig;
    }, 0);
  }, [cart]);

  const cartDiscount = useMemo(() => {
    return Math.max(0, cartSubtotal - cartTotal);
  }, [cartSubtotal, cartTotal]);

  const recordOfflineSaleFallback = async (payload: Parameters<typeof vanSalesApi.executeSale>[0]) => {
    assertNoSupervisorPinForOffline(payload); // supervisor PIN is online-only
    const offRes = await vanOfflineDb.recordOfflineSale({
      tripId: payload.tripId,
      clientTxId: payload.clientTxId,
      customerId: payload.customerId,
      customerName: payload.customerName,
      customerPhone: payload.customerPhone,
      items: payload.items.map((it) => ({ ...it, unitPrice: Number(it.unitPrice ?? 0) })),
      paymentMethod: payload.paymentMethod,
      paidAmount: payload.paidAmount,
      cashDiscountAmount: payload.cashDiscountAmount,
      systemCashDiscountPercent: Number(data?.cashDiscountPercent || 0),
      taxRate: Number(data?.taxRate || 0), taxMode: data?.taxMode,
      subtotal: payload.subtotal,
      discount: payload.discount,
      notes: payload.notes,
      deliveryGpsLat: payload.deliveryGpsLat,
      deliveryGpsLng: payload.deliveryGpsLng,
      gpsMissingReason: payload.gpsMissingReason,
      deliveryProofPhoto: payload.deliveryProofPhoto,
      cartonsCount: payload.packagingBreakdown?.cartonsCount,
      packagingBreakdown: payload.packagingBreakdown,
      supervisorOverrideReason: payload.supervisorOverrideReason,
      transferReference: payload.transferReference,
      transferReceiptUrl: payload.transferReceiptUrl,
      recipientName: payload.recipientName,
      recipientPhone: payload.recipientPhone,
      recipientRole: payload.recipientRole,
      recipientSignature: payload.recipientSignature,
    });
    const cashPaid =
      offRes.cashPaid ??
      (payload.paymentMethod === 'cash'
        ? offRes.total
        : payload.paymentMethod === 'split'
          ? Number(payload.paidAmount || 0)
          : 0);
    const creditOwed =
      offRes.creditAmount ??
      (payload.paymentMethod === 'credit'
        ? offRes.total
        : payload.paymentMethod === 'split'
          ? Math.max(0, offRes.total - cashPaid)
          : 0);
    return {
      ok: true,
      saleId: -Date.now(),
      docNo: offRes.docNo,
      total: offRes.total,
      subtotal: offRes.subtotal,
      discount: offRes.discount,
      paymentMethod: payload.paymentMethod,
      customerName: payload.customerName || 'عميل نقدي',
      itemsCount: payload.items.length,
      cashPaid,
      creditOwed,
      isOffline: true,
      stockWarning: offRes.stockWarning,
    };
  };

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
  const executeSaleAttempt = async (payload: any) => {
    const isActuallyOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    if (isActuallyOffline) {
      return recordOfflineSaleFallback(payload);
    }

    try {
      return await vanSalesApi.executeSale(payload);
    } catch (err: any) {
      const isNetworkErr =
        !err?.status ||
        err?.status === 0 ||
        err?.message?.toLowerCase().includes('failed to fetch') ||
        err?.message?.includes('NetworkError');

      if (isNetworkErr) {
        return recordOfflineSaleFallback(payload);
      }
      throw err;
    }
  };

  const executeSaleMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (payload: any) =>
      saleIdempotency.run(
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
      ),
    onSuccess: (res: any) => {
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
        toast.success(`تم حفظ الفاتورة أوفلاين #${res.docNo} بمبلغ ${res.total} ${getGlobalCurrencySymbol()} وسيتم ترحيلها آلياً عند عودة الشبكة.`);
        if (res?.stockWarning) toast.warning(res.stockWarning);
      } else {
        showAlert('success', `تم إصدار الفاتورة #${res.docNo} بمبلغ ${res.total} ${getGlobalCurrencySymbol()} بنجاح!`);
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
        subtotal: res.subtotal ?? cartSubtotal,
        discount: res.discount ?? cartDiscount,
        paidAmount: res.cashPaid,
        remainingCredit: res.creditOwed,
        customerTotalBalance: matchedCustomer?.balance != null ? Number(matchedCustomer.balance) : undefined,
        packagingBreakdown: {
          cartonsCount: Number(cartonsCount) || 0,
          piecesCount: cart.reduce((s, it) => s + it.qty * (it.unitMultiplier || 1), 0),
          itemsCount: cart.length,
        },
        deliveryProofPhoto: deliveryProofPhoto || undefined,
        customerName: res.customerName || matchedCustomer?.name || newCustomerName || 'عميل نقدي',
        customerPhone: matchedCustomer?.phone || '',
        customerCode: matchedCustomer?.customerCode || '',
        customerAddress: matchedCustomer?.address || '',
        items: cart.map((c) => ({
          productId: c.productId,
          name: c.name,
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
      queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
      queryClient.invalidateQueries({ queryKey: ['driver-itinerary'] });
      queryClient.invalidateQueries({ queryKey: ['driver-sales-history'] });
    },
    onError: (err: any) => showAlert('error', err?.message || 'فشل إصدار الفاتورة'),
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
    addToCart,
    toggleCartItemBonus,
    changeCartItemUnit,
    updateCartQty,
    updateCartLineDiscount,
    allAvailableCustomers,
    selectedCustomer,
    cartTotal,
    cartSubtotal,
    cartDiscount,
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
                    style={{ backgroundColor: '#170e5e', color: '#ffffff', fontSize: '12.5px', fontWeight: 800 }}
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
                storeName={data?.trip?.sourceWarehouseName || __t('delivery_reps.van_sales_mobile_page.s173', __t('delivery_reps.van_sales_mobile_page.s173', "مبيعات التوزيع الميداني"))}
              />
    </>
  );
};

export interface SaleCheckoutModalProps {
  sale: ReturnType<typeof useVanSale>;
  data: VanActiveTripResponse | undefined;
  session: UseVanSaleDeps['session'];
}

export const SaleCheckoutModal: React.FC<SaleCheckoutModalProps> = ({
  sale,
  data,
  session,
}) => {
  const {
    checkoutModalOpen,
    setCheckoutModalOpen,
    cart,
    cartTotal,
    cartSubtotal,
    cartDiscount,
    promoEvaluation,
    cartonsCount,
    setCartonsCount,
    deliveryProofPhoto,
    setDeliveryProofPhoto,
    saleNotes,
    setSaleNotes,
    isCheckoutProcessing,
    setIsCheckoutProcessing,
    isCheckoutProcessingRef,
    pendingAutoShareWhatsAppRef,
    selectedCustomerId,
    newCustomerName,
    allAvailableCustomers,
    executeSaleMutation,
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

            let gpsLat: number | undefined;
            let gpsLng: number | undefined;
            // INV-VAN-OFFLINE-TIMESTAMPS: a failed fix is explicit,
            // never silent — the reason travels with the sale (and
            // with the offline record) instead of vanishing into
            // `catch {}`. The sale is NOT blocked: a dead fix in a
            // basement must not refuse real merchant work.
            let gpsMissingReason: 'timeout' | 'denied' | 'unavailable' | undefined;
            if (typeof navigator !== 'undefined' && navigator.geolocation) {
              try {
                const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
                  navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 3500, enableHighAccuracy: true });
                });
                gpsLat = pos.coords.latitude;
                gpsLng = pos.coords.longitude;
              } catch (err: any) {
                const code = Number(err?.code);
                gpsMissingReason = code === 1 ? 'denied' : code === 2 ? 'unavailable' : 'timeout';
              }
            } else {
              gpsMissingReason = 'unavailable';
            }

            try {
              executeSaleMutation.mutate({
                tripId: data.trip!.id,
                customerId: selectedCustomerId ? Number(selectedCustomerId) : undefined,
                customerName: newCustomerName || undefined,
                paymentMethod: checkoutData.paymentMethod,
                paidAmount: checkoutData.paidAmount,
                cashDiscountAmount: checkoutData.cashDiscountAmount,
                subtotal: cartSubtotal,
                discount: cartDiscount,
                notes: checkoutData.notes,
                deliveryGpsLat: gpsLat,
                deliveryGpsLng: gpsLng,
                gpsMissingReason,
                deliveryProofPhoto: checkoutData.deliveryProofPhoto || deliveryProofPhoto || undefined,
                supervisorOverridePin: checkoutData.supervisorOverridePin,
                supervisorOverrideReason: checkoutData.supervisorOverrideReason,
                transferReference: checkoutData.transferReference,
                transferReceiptUrl: checkoutData.transferReceiptUrl,
                recipientName: checkoutData.recipientName,
                recipientPhone: checkoutData.recipientPhone,
                recipientRole: checkoutData.recipientRole,
                recipientSignature: checkoutData.recipientSignature,
                packagingBreakdown: checkoutData.cartonsCount
                  ? {
                      cartonsCount: Number(checkoutData.cartonsCount) || 0,
                      piecesCount: cart.reduce((s, it) => s + it.qty * (it.unitMultiplier || 1), 0),
                      itemsCount: cart.length,
                    }
                  : undefined,
                items: cart.map((c) => ({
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
          storeName={data?.trip?.sourceWarehouseName || __t('delivery_reps.van_sales_mobile_page.s183', __t('delivery_reps.van_sales_mobile_page.s183', "مبيعات التوزيع الميداني"))}
        />
      )}
    </>
  );
};
