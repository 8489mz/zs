/*
 * Prices the cart from the customer's (or default) price list before
 * checkout, and lets a submit wait for that pricing instead of sending
 * catalogue prices while it is still in flight.
 */
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import { useQuery } from '@tanstack/react-query';
import { posApi } from '@/features/pos/api/pos.api';
import { isNetworkOrOfflineError } from '@/features/pos/hooks/usePosSaleMutation';
import { applyPriceListPreview, type PriceListPreview } from '@/features/pos/lib/pos-domain/pos-domain-price-list';
import { getTierUnitPrice } from '@/features/pos/lib/pos-domain/pos-domain-pricing';
import type { PosItem } from '@/features/pos/types/pos.types';
import { isCloudSaasOfflineEligible } from '@/lib/runtime-environment';
import type { MoneyDigits } from '@/shared/utils/money';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';
import type { Product } from '@/types/domain';

/**
 * 'updated' means the cart changed while waiting: the cashier reviews the total first.
 * 'busy' means an earlier press is still waiting: only that one may go on.
 */
export type ListPricingResult = 'ready' | 'updated' | 'failed' | 'busy';

type PricingRun = {
  key: string;
  result: Promise<ListPricingResult>;
  settled?: ListPricingResult;
};

type Params = {
  cart: PosItem[];
  setCart: Dispatch<SetStateAction<PosItem[]>>;
  customerId: string | number | null | undefined;
  customer: unknown;
  paymentType: string;
  products: Product[];
  digits: MoneyDigits;
};

type CustomerFields = {
  priceListId?: number;
  price_list_id?: number;
  customerType?: string;
  type?: string;
};

// Offline receipts sell at the catalogue price and are judged on sync.
const sellsOffline = (error: unknown) => isCloudSaasOfflineEligible() && isNetworkOrOfflineError(error);

export function usePosPriceListPricing(params: Params) {
  const { cart, setCart, customerId, paymentType, products, digits } = params;
  const customer = params.customer as CustomerFields | null | undefined;

  const listsQuery = useQuery({
    queryKey: ['pos-price-lists'],
    queryFn: posApi.listPriceLists,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const customerListId = Number(customer?.priceListId ?? customer?.price_list_id ?? 0);
  const hasList = useCallback(
    (lists: Awaited<ReturnType<typeof posApi.listPriceLists>> | undefined) =>
      (Array.isArray(lists) ? lists : []).some(
        (list) => list && list.is_active !== false && (Boolean(list.is_default) || Number(list.id) === customerListId),
      ),
    [customerListId],
  );
  const listApplies = hasList(listsQuery.data);

  const signature = useMemo(
    () =>
      cart
        .map(
          (it) =>
            `${it.lineKey}:${it.productId}:${it.qty}:${it.unitMultiplier}:${it.priceType}:${it.priceHeldAt ?? ''}`,
        )
        .join('|'),
    [cart],
  );
  const requestKey = `${signature}#${customerId ?? ''}#${paymentType}#${listApplies}#${listsQuery.status}`;

  const latest = useRef({
    cart,
    products,
    customer,
    listApplies,
    listsQuery,
    requestKey,
  });
  latest.current = {
    cart,
    products,
    customer,
    listApplies,
    listsQuery,
    requestKey,
  };
  const run = useRef<PricingRun | null>(null);
  const tokenRef = useRef(0);
  const waiting = useRef(false);

  const priceCart = useCallback(
    async (token: number): Promise<ListPricingResult> => {
      const { listsQuery: lists } = latest.current;
      let applies = latest.current.listApplies;
      if (lists.data === undefined) {
        const fetched = await lists.refetch();
        // A plan or role without price lists answers 403: nothing to preview.
        const status = (fetched.error as { status?: number } | null)?.status;
        if (fetched.error && status !== 403) return sellsOffline(fetched.error) ? 'ready' : 'failed';
        applies = hasList(fetched.data);
      }
      const { cart: snapshot, products: catalog } = latest.current;
      const productOf = (item: PosItem) => catalog.find((p) => String(p.id) === String(item.productId));
      const previews = new Map<string, PriceListPreview | null>();
      let failed = false;
      const customerType = String(latest.current.customer?.customerType || latest.current.customer?.type || 'cash');
      const paymentTerms = customerType !== 'wholesale' && paymentType === 'credit' ? 'credit' : 'cash';
      await Promise.all(
        snapshot.map(async (item) => {
          const product = productOf(item);
          if (item.priceHeldAt != null || !product) return;
          if (!applies) {
            previews.set(item.lineKey, null);
            return;
          }
          try {
            previews.set(
              item.lineKey,
              await posApi.calculatePriceListPrice({
                customerId: Number(customerId) > 0 ? Number(customerId) : null,
                productId: Number(item.productId),
                quantity: exactBaseQty(Number(item.qty || 1), Number(item.unitMultiplier) > 0 ? Number(item.unitMultiplier) : 1),
                basePrice: getTierUnitPrice(product, item.priceType, 1, digits),
                paymentTerms,
              }),
            );
          } catch (error) {
            if (!sellsOffline(error)) failed = true;
          }
        }),
      );
      // A newer run owns the cart now.
      if (token !== tokenRef.current) return 'updated';
      const apply = (item: PosItem) =>
        previews.has(item.lineKey)
          ? applyPriceListPreview(item, productOf(item), previews.get(item.lineKey) ?? null, digits)
          : item;
      const changed = snapshot.some((item) => apply(item) !== item);
      if (changed) {
        setCart((prev) => {
          const next = prev.map(apply);
          return next.some((item, index) => item !== prev[index]) ? next : prev;
        });
      }
      if (failed) return 'failed';
      return changed ? 'updated' : 'ready';
    },
    [customerId, paymentType, digits, setCart, hasList],
  );

  const start = useCallback(() => {
    const token = ++tokenRef.current;
    const entry: PricingRun = {
      key: latest.current.requestKey,
      result: priceCart(token).catch((): ListPricingResult => 'failed'),
    };
    void entry.result.then((settled) => {
      entry.settled = settled;
    });
    run.current = entry;
    return entry;
  }, [priceCart]);

  useEffect(() => {
    if (!latest.current.cart.length || latest.current.listsQuery.status === 'pending') return;
    start();
  }, [requestKey, customer, products, start]);

  const ensureListPricing = useCallback(async (): Promise<ListPricingResult> => {
    if (!latest.current.cart.length) return 'ready';
    // A second press during the wait would otherwise submit a second sale.
    if (waiting.current) return 'busy';
    let entry = run.current;
    // A failed run asks the server again on the next press.
    if (!entry || entry.key !== latest.current.requestKey || entry.settled === 'failed') entry = start();
    // Already finished before this press: the cashier is looking at its prices.
    if (entry.settled) return 'ready';
    waiting.current = true;
    try {
      return await entry.result;
    } finally {
      waiting.current = false;
    }
  }, [start]);

  return { ensureListPricing };
}

export const LIST_PRICING_FAILED_MESSAGE = 'تعذر تحديث الأسعار من قائمة الأسعار. تحقق من الاتصال ثم أعد المحاولة.';
export const LIST_PRICING_UPDATED_MESSAGE = 'تم تحديث الأسعار حسب قائمة الأسعار. راجع الإجمالي ثم أعد التأكيد.';
