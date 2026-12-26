export type ExecuteFieldSaleInternalPayload = {
  tripId: number;
  customerId?: number;
  customerName?: string;
  customerPhone?: string;
  paymentMethod: 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash';
  paidAmount?: number;
  transferReference?: string;
  transferReceiptUrl?: string;
  recipientName?: string;
  recipientPhone?: string;
  recipientRole?: string;
  recipientSignature?: string;
  items: {
    productId: number;
    qty: number;
    unitPrice?: number;
    unitId?: number;
    unitName?: string;
    unitMultiplier?: number;
    isBonus?: boolean;
    bonusReason?: string;
    originalPrice?: number;
    // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: per-line TOTAL
    // discount amount (POS lineDiscount semantics: subtracted
    // from this line's gross total, not a per-unit amount).
    // Deliberately NOT named `discount`: conversion payloads
    // historically sent a per-item `discount` that
    // normalizeSalePayload drops.
    lineDiscount?: number;
  }[];
  notes?: string;
  deliveryGpsLat?: number;
  deliveryGpsLng?: number;
  // INV-VAN-OFFLINE-TIMESTAMPS: why no GPS fix was captured at
  // submit time ('timeout' | 'denied' | 'unavailable'). Recorded,
  // never a block: a dead fix in a basement must not refuse a sale.
  gpsMissingReason?: 'timeout' | 'denied' | 'unavailable';
  deliveryProofPhoto?: string;
  packagingBreakdown?: { cartonsCount?: number; piecesCount?: number; itemsCount?: number };
  clientTxId?: string;
  cashDiscountAmount?: number;
  /** The signed prices the phone priced this cart with (van-price-proof). */
  priceProof?: string;
  // Smart-discount gate (owner decision 2026-12-24): supervisor
  // code for a discount above the tenant cap % or below the item's
  // frozen cost. Verified online only, never stored.
  supervisorOverridePin?: string;
  supervisorOverrideReason?: string;
  // INV-VAN-OFFLINE-TIMESTAMPS: the instant the sale was made
  // offline (outbox createdAt, ISO with offset). Absent on the
  // online path, where the server clock stamps the row instead.
  offlineCreatedAt?: string;
  /** When the rep arrived/selected the customer before issuing the sale (ISO). */
  visitStartedAt?: string;
};

/**
 * Compile-time guard, types only (no runtime effect). Adding a method
 * to `paymentMethod` above fails typecheck here until it is listed.
 * Neither if/else chain in execute-field-sale-internal.ts has a final
 * else, so before listing it, handle it in BOTH:
 *   1. the cash/credit split (`cashPaid` / `creditOwed`);
 *   2. the trip counters update (`van_sales_trips` + customer ledger).
 * Otherwise the invoice posts with zero cash and zero credit.
 * Check the `payment_channel` values there too.
 */
type HandledVanSalePaymentMethod = 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash';
type AssertNever<T extends never> = T;
export type UnhandledVanSalePaymentMethods = AssertNever<
  Exclude<ExecuteFieldSaleInternalPayload['paymentMethod'], HandledVanSalePaymentMethod>
>;

export type ListDriverSalesFilters = {
  dateScope?: 'today' | 'yesterday' | 'week' | 'all';
  customerId?: number;
  paymentMethod?: string;
  search?: string;
  tripId?: number;
  discountedOnly?: boolean;
  limit?: number;
};
