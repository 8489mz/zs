// Cart pricing for the van sale: every price a cart line carries comes
// from resolveVanLinePrice, the phone's mirror of the sale writer.
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  VanActiveTripResponse,
  VanStockItem,
} from "@/features/delivery-reps/api/van-sales.api";
import type { CartItem } from "@/features/delivery-reps/components/VanSaleTab";
import { refreshStoredBonusPrice } from "@/features/delivery-reps/components/van-sale/van-sale-bonus";
import {
  resolveVanLinePrice,
  type VanLinePrice,
} from "@/features/delivery-reps/utils/van-line-price.utils";

type PricingCustomer = {
  id: number;
  customer_type?: string | null;
  priceListId?: number | null;
};

/** A new price keeps the line discount amount, capped at the line gross; a bonus line stays free. */
export function applyLinePrice(line: CartItem, price: VanLinePrice): CartItem {
  if (line.isBonus) return refreshStoredBonusPrice(line, price.unitPrice);
  return {
    ...line,
    unitPrice: price.unitPrice,
    originalPrice: price.originalPrice,
    offerBadge: price.offerBadge,
    lineDiscount: line.lineDiscount
      ? Math.min(line.lineDiscount, line.qty * price.unitPrice) || undefined
      : undefined,
  };
}

/** Charged total, pre-discount subtotal and the difference, for one price set. */
export function cartTotals(lines: CartItem[]) {
  let total = 0;
  let subtotal = 0;
  for (const c of lines) {
    if (c.isBonus) continue;
    total += c.qty * c.unitPrice - (c.lineDiscount || 0);
    subtotal +=
      c.qty *
      (c.originalPrice && c.originalPrice > c.unitPrice
        ? c.originalPrice
        : c.unitPrice);
  }
  return {
    cart: lines,
    total,
    subtotal,
    discount: Math.max(0, subtotal - total),
  };
}

const samePrice = (a: CartItem, b: CartItem) =>
  Math.abs(a.unitPrice - b.unitPrice) <= 0.0001 &&
  a.originalPrice === b.originalPrice &&
  a.offerBadge === b.offerBadge &&
  a.priceBeforeBonus === b.priceBeforeBonus;

export function useVanCartPricing({
  data,
  customers,
  selectedCustomer,
  setCart,
  now,
}: {
  data: VanActiveTripResponse | undefined;
  customers: PricingCustomer[];
  selectedCustomer: PricingCustomer | null;
  setCart: Dispatch<SetStateAction<CartItem[]>>;
  /** Server-corrected clock, for the offer windows. */
  now: () => Date;
}) {
  const nowRef = useRef(now);
  nowRef.current = now;

  const priceLine = useCallback(
    (
      item: VanStockItem,
      qty: number,
      multiplier: number,
      paymentMethod: "cash" | "credit" = "cash",
      customer: PricingCustomer | null = selectedCustomer,
    ) =>
      resolveVanLinePrice({
        item,
        customer,
        paymentMethod,
        qty,
        multiplier,
        priceLists: data?.priceLists,
        now: nowRef.current(),
        timezone: data?.serverTimezone,
      }),
    [selectedCustomer, data?.priceLists, data?.serverTimezone],
  );

  const repriceLines = useCallback(
    (
      lines: CartItem[],
      paymentMethod: "cash" | "credit",
      customer: PricingCustomer | null = selectedCustomer,
    ) =>
      lines.map((line) => {
        const item = data?.inventory?.find(
          (it) => it.productId === line.productId,
        );
        if (!item) return line;
        const mult = Number(line.unitMultiplier || 1);
        return applyLinePrice(
          line,
          priceLine(item, line.qty, mult, paymentMethod, customer),
        );
      }),
    [data?.inventory, priceLine, selectedCustomer],
  );

  /** Lines opened from a loaded customer order price for THAT customer. */
  const priceOrderLines = (lines: CartItem[], customerId: number) =>
    repriceLines(
      lines,
      "cash",
      customers.find((c) => Number(c.id) === customerId) || null,
    );

  // Reprice existing cart lines whenever the customer (and therefore the
  // price tier/list) or the trip inventory changes.
  useEffect(() => {
    if (!data?.inventory?.length) return;
    setCart((prev) => {
      const next = repriceLines(prev, "cash");
      return next.every((line, i) => samePrice(line, prev[i])) ? prev : next;
    });
  }, [repriceLines, data?.inventory, setCart]);

  return { priceLine, repriceLines, priceOrderLines };
}
