import { useMemo } from 'react';
import type { PrototypeLine } from '../newPurchaseOrder.types';

// INV-PURCHASE-UNIT-BONUS-DISCOUNT: the percent discount shown on screen is
// converted to a money amount here, once, and submit sends this amount —
// never the raw percent number.
export function purchaseDiscountAmount(subtotal: number, discountMode: 'percent' | 'value', discount: number): number {
  const raw = discountMode === 'percent' ? (subtotal * discount) / 100 : discount;
  return Math.round((Number.isFinite(raw) ? raw : 0) * 100) / 100;
}

export interface UsePurchaseOrderMoneyArgs {
  lines: PrototypeLine[];
  discountMode: 'percent' | 'value';
  discount: number;
  taxRate: number;
}

export function usePurchaseOrderMoney({ lines, discountMode, discount, taxRate }: UsePurchaseOrderMoneyArgs) {
  const subtotal = useMemo(() => lines.reduce((acc, line) => acc + line.qty * line.unitPrice, 0), [lines]);
  const discountAmount = purchaseDiscountAmount(subtotal, discountMode, discount);
  const taxableBase = Math.max(subtotal - discountAmount, 0);
  const tax = useMemo(() => (taxableBase * taxRate) / 100, [taxableBase, taxRate]);
  const total = taxableBase + tax;
  return { subtotal, discountAmount, tax, total };
}
