export interface CartItem {
  productId: number;
  name: string;
  qty: number;
  unitPrice: number;
  maxQty: number;
  originalPrice?: number;
  // INV-VAN-BONUS-PRICE-RESTORE: the charged unit price the line had
  // before it was toggled to bonus — restored on toggle-off, because
  // originalPrice exists only when an offer discount is active and
  // restoring `originalPrice || unitPrice` came back 0 for ordinary
  // items. Undefined while the line was never a bonus.
  priceBeforeBonus?: number;
  offerBadge?: string;
  unitId?: number;
  unitName?: string;
  unitMultiplier?: number;
  isBonus?: boolean;
  // Per-item bonus permission from the product dashboard toggle:
  // +بونص shows only on enabled items (BOGO entitlement still binds).
  bonusEnabled?: boolean;
  bonusReason?: string;
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: per-line TOTAL
  // discount amount (POS lineDiscount semantics).
  lineDiscount?: number;
  // Smart-discount cost floor preview (never displayed): frozen
  // cost per charged unit, from the rep inventory payload.
  costPrice?: number;
  availableUnits?: { id: number; name: string; multiplier: number; isBase: boolean }[];
}

export interface CustomerOption {
  id: number;
  name: string;
  phone?: string;
  balance: number;
  availableCredit?: number | null;
  creditLimit?: number;
  creditUnlimited?: boolean;
  customerCode?: string;
  route?: string;
  locationUrl?: string;
}
