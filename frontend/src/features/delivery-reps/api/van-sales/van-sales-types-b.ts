import type { AppSettings } from '@/types/domain';
import type {
  RepTargetMetrics,
  VanAssignedVehicle,
  VanLoadReservedHold,
  VanStockItem,
  VanTripSummary,
} from './van-sales-types-a';

export interface VanActiveTripResponse {
  hasActiveTrip: boolean;
  // INV-VAN-OFFLINE-TIMESTAMPS: server clock anchor for useServerClock
  // — the receipt date and every displayed date derive from this.
  serverTime?: string;
  serverTimezone?: string;
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the tenant rep
  // discount cap % (default 5) — the checkout gates on this.
  discountCapPercent?: number;
  cashDiscountPercent?: number;
  // INV-VAN-TAX-CASH-PAID-TOTAL: tenant tax for the driver checkout.
  taxRate?: number;
  taxMode?: 'inclusive' | 'exclusive';
  // Week-1 feature lock flags (default off server-side).
  vanFeatures?: { preSales: boolean; bogo: boolean; autoCommission: boolean };
  // Whitelisted shop-identity/print settings for the rep receipt —
  // merged into the settings cache on every active-trip load (the
  // rep device cannot read the settings endpoint itself).
  receiptSettings?: Partial<AppSettings>;
  /** Signed header of the delivered prices; open trips only. */
  priceProof?: {
    priceVersion: string;
    issuedAt: string;
    listIds: number[];
    defaultListId: number | null;
    sig: string;
  };
  priceLists?: Array<{
    id: number;
    name: string;
    type: string;
    defaultDiscountPercent: number;
    isDefault: boolean;
    priceSig?: string;
    items: Array<{
      productId: number | null;
      categoryId: number | null;
      minQuantity: number;
      fixedPrice: number | null;
      discountPercent: number | null;
    }>;
  }>;
  trip?: VanTripSummary;
  assignedVehicle?: VanAssignedVehicle | null;
  vanLocation?: { id: number; name: string };
  inventory: VanStockItem[];
  customers: {
    id: number;
    name: string;
    phone?: string;
    address?: string;
    balance: number;
    availableCredit?: number | null;
    /** Legacy snapshot total — derivation only, never displayed. */
    totalCompanyBalance?: number | null;
    creditLimit?: number;
    creditUnlimited?: boolean;
    customerCode?: string;
    route?: string;
    locationUrl?: string;
    // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: the rep cart prices by
    // customer type ('wholesale' charges wholesale_price).
    customer_type?: string;
    priceListId?: number | null;
  }[];
  recentSales: {
    id: number;
    docNo: string;
    total: number;
    paymentMethod: string;
    createdAt: string;
    customerName?: string;
  }[];
  sales?: {
    id: number;
    docNo: string;
    total: number;
    subtotal?: number;
    discount?: number;
    paymentMethod: string;
    createdAt: string;
    customerName?: string;
    customerPhone?: string;
  }[];
  collections?: {
    id: number;
    amount: number;
    createdAt: string;
    customerName: string;
    note?: string;
    gpsLat?: number;
    gpsLng?: number;
  }[];
  returns?: {
    id: number;
    docNo: string;
    totalAmount: number;
    returnReason: string;
    refundMethod?: 'credit' | 'cash' | 'account';
    status: string;
    createdAt: string;
    customerName?: string;
  }[];
  swaps?: {
    id: number;
    damagedProductId: number;
    damagedProductName: string;
    damagedQty: number;
    damageReason: string;
    replacementProductId: number;
    replacementProductName: string;
    replacementQty: number;
    priceDifference: number;
    notes?: string | null;
    createdAt: string;
    customerName?: string;
  }[];
  targetMetrics?: RepTargetMetrics;
  isBlindSettlement?: boolean;
  isBlindCount?: boolean;
  pendingDeferredCount?: {
    tripId: number;
    deferredAt: string;
    items: { productId: number; productName: string; expectedQty?: number }[];
  } | null;
  isBlindCash?: boolean;
  showRepTargets?: boolean;
}

export interface DriverSaleHistoryItem {
  id: number;
  docNo: string;
  total: number;
  subtotal: number;
  discount: number;
  paymentMethod: 'cash' | 'credit' | 'card' | 'split';
  paymentChannel?: string;
  paidAmount?: number;
  remainingCredit?: number;
  createdAt: string;
  packagingBreakdown?: {
    cartonsCount?: number;
    piecesCount?: number;
    itemsCount?: number;
  } | null;
  deliveryProofPhoto?: string | null;
  customerId?: number | null;
  customerName: string;
  customerPhone?: string | null;
  customerCode?: string | null;
  customerAddress?: string | null;
  customerCurrentBalance?: number | null;
  customerTotalBalance?: number | null;
  repName?: string;
  vehiclePlate?: string | null;
  tripId?: number | null;
  itemsCount: number;
  items: Array<{
    productId: number;
    name: string;
    qty: number;
    // INV-VAN-PIECE-COUNT-BASIS: sale-unit multiplier so the
    // no-breakdown fallback can count pieces (qty x multiplier).
    unitMultiplier?: number;
    unitPrice: number;
    lineTotal: number;
  }>;
}

export interface CustomerEligibleSaleItem {
  saleItemId: number;
  productId: number;
  productName: string;
  soldQty: number;
  alreadyReturnedQty: number;
  remainingReturnableQty: number;
  unitPrice: number;
  netUnitPrice: number;
  // INV-VAN-ELIGIBLE-SALES-NET-PRICE-PARITY: exact net value of the
  // whole line (net of invoice + late discounts and fees), so the
  // form total for a full-qty return is exact, never rounded-unit
  // x qty.
  netLineTotal?: number;
  // INV-VAN-FIELD-RETURN-CARTON-QTY: the sale unit the qty is in —
  // without it a carton return posts its raw qty as pieces.
  unitMultiplier?: number;
  unitName?: string;
}

export interface CustomerEligibleSale {
  id: number;
  docNo: string;
  createdAt: string;
  total: number;
  discount: number;
  // INV-VAN-RETURN-REFUND-METHOD-DEFAULT: the source invoice's
  // payment type — the return form defaults the settlement from it
  // ('credit' for a credit sale, 'cash' for any other method).
  paymentType?: string;
  paidAmount?: number;
  remainingAmount?: number;
  // Aggregated supervisor late discount on this invoice and the
  // exact amount still returnable (goods cap minus prior returns,
  // rounding-adjusted the same way the server adjusts a closing
  // return).
  lateDiscountAmount?: number;
  remainingReturnableAmount?: number;
  items: CustomerEligibleSaleItem[];
}

export interface VanFieldReturnRecord {
  id: number;
  docNo: string;
  tripId: number;
  repId: number;
  repName: string;
  customerId: number;
  customerName: string;
  saleId?: number;
  saleDocNo?: string;
  status: 'pending_approval' | 'approved' | 'rejected';
  returnReason?: 'damaged' | 'expired' | 'manufacturing_defect' | 'stagnant' | 'order_mismatch' | 'customer_request';
  refundMethod?: 'credit' | 'cash' | 'account';
  customerBalance?: number;
  customerStoreCredit?: number;
  totalAmount: number;
  items: Array<{ productId: number; productName?: string; qty: number; unitPrice: number; saleItemId?: number }>;
  notes?: string;
  rejectionReason?: string;
  approvedByName?: string;
  approvedAt?: string;
  createdAt: string;
}

export interface VanDamagedSwapRecord {
  id: number;
  tripId: number;
  repId: number;
  repName: string;
  customerId?: number | null;
  customerName?: string;
  damagedProductId: number;
  damagedProductName: string;
  damagedQty: number;
  damageReason: string;
  replacementProductId: number;
  replacementProductName: string;
  replacementQty: number;
  priceDifference: number;
  status: 'pending_approval' | 'approved' | 'rejected';
  approvedByUserId?: number | null;
  approvedAt?: string | null;
  rejectedReason?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface CustomerRepBalanceItem {
  repId: number;
  repName: string;
  balance: number;
  totalDebit: number;
  totalCredit: number;
  lastSaleAt?: string | null;
  lastCollectionAt?: string | null;
}

export interface SupervisorCustomerRouteItem {
  customerId: number;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  customerCode: string;
  route: string;
  routes?: string[];
  routeSequence: number;
  visitDays: string[];
  visitDay?: string;
  assignedRepId: number | null;
  assignedRepIds?: number[];
  assignedRepNames?: string[];
  assignedRepName: string | null;
  gpsLat?: number | null;
  gpsLng?: number | null;
  gpsLocationSource?: string | null;
  gpsObservationCount?: number;
  locationUrl?: string;
  balance: number;
  repBalances?: CustomerRepBalanceItem[];
  unassignedBalance?: number;
  creditLimit: number;
}


export interface RequisitionItemRecord {
  productId: number;
  productName: string;
  barcode?: string;
  retailPrice?: number;
  qty: number;
  unit?: string;
  unitName?: string;
  cartonMultiplier?: number;
  packagingUnitName?: string;
  packagingUnit?: { name: string; multiplier: number };
  packagingUnits?: { name: string; multiplier: number; isSaleUnitDefault?: boolean }[];
  isWeight?: boolean;
  cartons?: number;
  pieces?: number;
  packingText?: string;
  warehouseAvailQty?: number;
  /** On-hand qty at the source warehouse (Money-5: the first of the three labelled numbers). */
  onHandQty?: number;
  /** Reserved qty at the source warehouse. */
  reservedQty?: number;
  /** Orders still holding part of the reserved qty (display only). */
  reservedHolds?: VanLoadReservedHold[];
  sourceWarehouseId?: number;
  sourceWarehouseName?: string;
}

export interface VanLoadRequisitionRecord {
  id: number;
  docNo: string;
  repId: number;
  repName: string;
  vehiclePlate: string;
  sourceWarehouseId: number;
  sourceWarehouseName: string;
  status: 'pending' | 'approved' | 'rejected' | 'dispatched';
  requestedItems: RequisitionItemRecord[];
  approvedItems: RequisitionItemRecord[];
  returnedItems?: { productId: number; qty: number }[];
  notes?: string;
  customerId?: number | null;
  customerName?: string;
  rejectionReason?: string;
  tripId?: number;
  vanLocationName?: string;
  reviewedByName?: string;
  reviewedAt?: string;
  createdAt: string;
}

export interface DriverWarehouse {
  id: number;
  name: string;
  code: string;
  locationType: string;
}

export interface DriverProductStock {
  warehouseId: number;
  warehouseName: string;
  qty: number;
  /** Reserved qty at this warehouse (F10: the gate nets it off). */
  reservedQty?: number;
  /** Canonical available at this warehouse (F10: on-hand minus reserved, capped by the global leg). */
  availableQty?: number;
}

export interface VanLoadPendingHold {
  docNo: string;
  repId?: number;
  repName?: string;
  qty: number;
  sourceWarehouseId?: number;
}

export interface DriverAvailableProduct {
  id: number;
  name: string;
  barcode: string;
  sku: string;
  retailPrice: number;
  unit: string;
  totalStock: number;
  /** Canonical available for a load (F10) — the number the form clamp, the pre-check and the gate all use. */
  availableQty?: number;
  /** On-hand qty at the requested scope (same number as totalStock, named so the two stay distinguishable). */
  onHandQty?: number;
  /** Reserved qty at the requested scope. */
  reservedQty?: number;
  /** Pending load permits that will draw from the same stock (informational — they reserve nothing). */
  pendingHolds?: VanLoadPendingHold[];
  /** Orders still holding part of the reserved qty (display only — Money-5). */
  reservedHolds?: VanLoadReservedHold[];
  warehouseStocks: DriverProductStock[];
  packagingUnit?: { name: string; multiplier: number };
  packagingUnits?: { name: string; multiplier: number; isSaleUnitDefault?: boolean }[];
  /** Every unit with its imported base/sale/purchase flags (load screen order). */
  units?: {
    name: string;
    multiplier: number;
    isBaseUnit?: boolean;
    isSaleUnitDefault?: boolean;
    isPurchaseUnitDefault?: boolean;
  }[];
  isWeight?: boolean;
  supplierId?: number;
  supplierName?: string;
  categoryId?: number;
  categoryName?: string;
  earliestExpiryDate?: string | null;
  batchNumber?: string | null;
  expiryStatus?: 'expired' | 'near_expiry' | 'valid' | 'no_expiry';
  daysToExpiry?: number | null;
}

// INV-VAN-PAYMENT-REVERSAL-AUDIT: one reversals list row.
export interface VanReversalItem {
  kind: 'invoice_cancel' | 'field_return' | 'payment_reversal' | 'late_discount';
  id: number;
  docNo: string;
  amount: number;
  at: string | null;
  originalAt?: string | null;
  gapMinutes?: number | null;
  reason: string;
  repName: string;
  customerName: string;
  actorName: string;
}

export interface VanReversibleCollection {
  id: number;
  amount: number;
  channel: string;
  receiptNo: string;
  createdAt: string | null;
  tripId: number;
  customerName: string;
  repName: string;
}

// INV-VAN-LATE-DISCOUNT-ADJUSTMENT: open-trip invoice the
// supervisor may still grant a missed discount on.
export interface VanDiscountableInvoice {
  id: number;
  docNo: string;
  total: number;
  granted: number;
  remaining: number;
  paymentType: string;
  paymentChannel?: string;
  createdAt: string | null;
  tripId: number;
  customerName: string;
  repName: string;
}

// INV-VAN-SUPERVISOR-VEHICLE-STOCK: what is physically in each
// vehicle, its open trip and any pending morning count.
export interface VanVehicleStockItem {
  productId: number;
  productName: string;
  qty: number;
  costPrice: number;
  retailPrice: number;
}

export interface VanVehicleStockRecord {
  repId: number;
  repName: string;
  repActive?: boolean;
  vehiclePlate: string;
  vanLocationId: number | null;
  vanLocationName: string | null;
  openTrip: { tripId: number; openedAt: string | null } | null;
  pendingApprovals?: { returns: number; swaps: number };
  pendingDeferredCount: {
    tripId: number;
    deferredAt: string | null;
    deferredAgeDays?: number;
    isOverdue?: boolean;
    alertThresholdDays?: number;
    sourceWarehouseId: number | null;
    items: { productId: number; productName: string; expectedQty: number }[];
  } | null;
  items: VanVehicleStockItem[];
  totalQty: number;
  totalRetailValue: number;
}
