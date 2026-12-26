export interface VanStockOffer {
  offerType: string;
  value: number;
  minQty: number;
  startDate: string | null;
  endDate: string | null;
  bogoBuyQty: number | null;
  bogoGetQty: number | null;
  bogoDiscountPercent: number | null;
  happyHourStart: string | null;
  happyHourEnd: string | null;
  daysOfWeek: string | null;
}

export interface VanStockItem {
  productId: number;
  productName: string;
  barcode: string;
  qty: number;
  mainWarehouseQty?: number;
  costPrice: number;
  retailPrice: number;
  // INV-VAN-SETTLE-COUNT-CEILING: the physical ceiling for the
  // counted qty at settle time (opening van qty + qty loaded on
  // this trip). The settle UI blocks above it; the settle service
  // enforces the same ceiling with 422, so the two can never
  // disagree. Absent on older payloads: the UI then shows no
  // ceiling and the server stays the backstop.
  ceilingQty?: number;
  // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: raw wholesale price (same
  // exposure as the already-exposed costPrice); the rep cart uses it
  // for wholesale-typed customers, the writer stays authoritative.
  wholesalePrice?: number;
  // Phone-side pricing inputs. Absent on an older server or snapshot:
  // the line then prices from retailPrice with no offer logic.
  baseRetailPrice?: number;
  halfWholesalePrice?: number;
  offers?: VanStockOffer[];
  /** Server signature of these prices, returned with a sale. */
  priceSig?: string;
  creditPrice?: number | null;
  consumerPrice?: number | null;
  categoryId?: number | null;
  unitName?: string;
  // INV-VAN-PIECE-COUNT-BASIS: base unit name for the stock balance
  // (qty is in pieces); unitName stays the packaging name.
  stockUnitName?: string;
  originalPrice?: number;
  discountPerUnit?: number;
  hasActiveOffer?: boolean;
  // Per-item bonus permission from the product dashboard toggle.
  bonusEnabled?: boolean;
  offerBadge?: string;
  packagingUnit?: { name: string; multiplier: number };
  availableUnits?: { id: number; name: string; multiplier: number; isBase: boolean }[];
  earliestExpiryDate?: string | null;
  batchNumber?: string | null;
  expiryStatus?: 'expired' | 'near_expiry' | 'valid' | 'no_expiry';
  daysToExpiry?: number | null;
}

export interface VanTripExpense {
  id: number;
  tripId: number;
  expenseType: 'fuel' | 'toll' | 'maintenance' | 'tips' | 'meals' | 'other' | string;
  amount: number;
  notes: string;
  receiptPhotoUrl?: string | null;
  createdAt: string;
  createdByName?: string | null;
}

export interface VanPackagingMovement {
  id: number;
  packageType: string;
  deliveredQty: number;
  returnedQty: number;
  netBalance: number;
  notes: string;
  createdAt: string;
  customerId?: number | null;
  customerName?: string | null;
}

export interface CustomerPackagingBalance {
  packageType: string;
  totalDelivered: number;
  totalReturned: number;
  netOwedToCompany: number;
}

/** A sales order still holding reserved stock for a product (Money-5). */
export interface VanLoadReservedHold {
  docNo: string;
  qty: number;
  status: string;
  customerName?: string;
  orderSource?: string;
  warehouseLocationId?: number | null;
}

export interface PreSalesCatalogItem {
  id: number;
  name: string;
  barcode: string;
  categoryName?: string;
  categoryId?: number | null;
  supplierId?: number | null;
  supplierName?: string | null;
  packagingUnit?: { name: string; multiplier: number } | null;
  retailPrice: number;
  warehouseStock: number;
  warehouseReserved: number;
  warehouseAvailable: number;
  /** Orders still holding part of the reserved qty (display only). */
  reservedHolds?: VanLoadReservedHold[];
  units: Array<{
    id: number;
    name: string;
    multiplier: number;
    isBase: boolean;
    isSaleDefault: boolean;
  }>;
  offers: Array<{
    id: number;
    offerType: string;
    value: number;
    minQty: number;
  }>;
}

export interface PreSalesOrderItemInput {
  productId: number;
  unitName?: string;
  quantity: number;
  unitMultiplier?: number;
  unitPrice?: number;
}

export interface PreSalesOrderRecord {
  id: number;
  orderNumber: string;
  orderSource: string;
  status: string;
  paymentTerms: 'cash' | 'credit';
  repId: number;
  repName?: string;
  repPhone?: string;
  customerId: number;
  customerName?: string;
  customerPhone?: string;
  warehouseLocationId?: number;
  warehouseLocationName?: string;
  totalAmount: number;
  subtotalAmount: number;
  discountAmount?: number;
  itemsCount: number;
  notes?: string;
  deliveryDate?: string;
  supervisorApprovedAt?: string;
  supervisorApprovedByName?: string;
  supervisorRejectionReason?: string;
  createdAt: string;
  items?: Array<{
    id: number;
    productId: number;
    productName: string;
    unitName: string;
    quantity: number;
    deliveredQuantity?: number;
    rejectedQuantity?: number;
    unitMultiplier: number;
    unitPrice: number;
    consumerPrice?: number | null;
    pricingTierType: 'cash' | 'credit' | 'offer';
    unitOfferSavings?: number | null;
    lineTotal: number;
  }>;
}

export interface VanTripSummary {
  id: number;
  repId: number;
  repName: string;
  vehicleId?: number;
  vehiclePlate?: string;
  vehicleModel?: string;
  shiftName?: string;
  startOdometer?: number;
  endOdometer?: number;
  vanLocationId: number;
  vanLocationName: string;
  sourceWarehouseId: number;
  sourceWarehouseName: string;
  status: 'open' | 'settled';
  openedAt: string;
  closedAt?: string;
  loadedAmount: number;
  salesAmount: number;
  cashCollected: number;
  creditSales: number;
  returnsAmount: number;
  cashRefunds?: number;
  tripExpenses?: number;
  expectedCashToRemit?: number;
  totalInstapaySales?: number;
  totalInstapayCollections?: number;
  variance: number;
  notes?: string;
}

// INV-MONEY-4-INDICATORS (4b): server-side KPI for the van-center
// cards. The scope is explicit — open trips ONLY, summed on the server
// over the whole tenant, never over the fetched (status-filtered,
// 50-row-capped) list. Mirrors the backend OpenTripsCashKpi.
export interface OpenTripsCashKpi {
  scope: 'open-trips-only';
  openTripsCount: number;
  cashCollected: number;
  salesAmount: number;
  loadedAmount: number;
}

// INV-MONEY-4-INDICATORS (4d): the second van-center KPI, over ALL
// trips (open plus settled) — the total beside the open-only cards,
// so a settled fleet never reads as "no van sales" when the open KPI
// drops to 0.00. Mirrors the backend AllTripsCashKpi.
export interface AllTripsCashKpi {
  scope: 'all-trips';
  tripsCount: number;
  settledTripsCount: number;
  cashCollected: number;
  salesAmount: number;
  loadedAmount: number;
}

export interface VanDayCashKpi { scope:'tenant-today'; businessDay:string; posSalesTotal:number; posCashTotal:number; openingCash:number; vanCashCollected:number; dayCashTotal:number; reps?:Array<{repName:string;sales:number;cash:number;credit:number;transfer:number;remainingVehicle:number}>; }
export interface FleetVehicle {
  id: number;
  plateNumber: string;
  modelName?: string;
  vehicleType: string;
  vinChassis?: string;
  vanLocationId: number;
  vanLocationName: string;
  branchId?: number;
  currentOdometer: number;
  fuelType: string;
  licenseExpiresAt?: string;
  status: 'available' | 'assigned' | 'maintenance' | 'retired';
  assignedRepId?: number | null;
  assignedRepName?: string;
  assignedRepPhone?: string;
  notes?: string;
  createdAt: string;
}

export interface RepTargetMetrics {
  periodMonth: string;
  targetAmount: number;
  actualSalesMTD: number;
  achievementRate: number;
  remainingTarget: number;
  isTargetAchieved: boolean;
  totalDaysInMonth: number;
  currentDayOfMonth: number;
  remainingDaysTotal: number;
  remainingWorkingDays: number;
  requiredDailyTarget: number;
  excludedFridaysCount: number;
  excludedHolidaysCount: number;
  todaySales?: number;
  collectionTarget?: number | null;
  actualCollectionsMTD?: number;
  todayCollections?: number;
  collectionAchievementRate?: number | null;
  remainingCollection?: number;
  requiredDailyCollection?: number;
  isCollectionAchieved?: boolean;
  visitsTarget?: number | null;
  actualVisitsMTD?: number;
  todayVisits?: number;
  visitsAchievementRate?: number | null;
  remainingVisits?: number;
  requiredDailyVisits?: number;
  isVisitsAchieved?: boolean;
  salesCommissionRate?: number;
  collectionCommissionRate?: number;
  targetBonusRate?: number;
  salesCommissionEarned?: number;
  collectionCommissionEarned?: number;
  targetBonusEarned?: number;
  totalCommissionEarned?: number;
  paidCommissionAmount?: number;
  remainingCommissionPayable?: number;
  isCommissionSettled?: boolean;
}

export interface VanAssignedVehicle {
  id: number;
  plateNumber: string;
  modelName?: string;
  vehicleType: string;
  currentOdometer: number;
  fuelType: string;
  licenseExpiresAt?: string;
  status: string;
}
