/**
 * Shared types & constants for the Unified Smart Replenishment & Multi-Warehouse Co-Load Engine.
 * Pure TypeScript, ZERO I/O, ZERO module imports.
 */

export const NON_OPERATIONAL_LOCATION_TYPES = new Set<string>(['damaged', 'in_transit', 'quarantine', 'van_stock']);

export const RESERVE_WAREHOUSE_LOCATION_TYPES = new Set<string>(['internal_warehouse', 'external_warehouse']);

/** Positive inbound stock movement types proving a product was genuinely tracked/stocked. */
export const INBOUND_SUPPLY_MOVEMENT_TYPES = [
  'opening_balance',
  'opening_stock',
  'purchase',
  'purchase_receipt',
  'goods_receipt',
  'import_receipt',
  'add',
  'adjust',
  'stock_count_gain',
  'transfer_receive',
  'stock_assign',
  'manufacturing_production',
  'manufacturing_byproduct',
  'tradein_in',
] as const;

export interface OperationalLocationInput {
  id: number;
  name: string;
  code?: string | null;
  branchId: number | null;
  locationType: string;
  isActive: boolean;
}

export interface ActiveBranchInput {
  id: number;
  name: string;
  defaultStockLocationId: number | null;
  isActive: boolean;
}

export interface ClassifiedLocations {
  shopLocations: OperationalLocationInput[];
  reserveWarehouses: OperationalLocationInput[];
  operationalLocationIds: Set<number>;
  shopLocationIds: Set<number>;
  reserveWarehouseIds: Set<number>;
}

export interface PackagingUnitInfo {
  name: string;
  multiplier: number;
}

export interface SmartReplenishmentProductInput {
  productId: number;
  productName: string;
  barcode?: string | null;
  categoryName?: string | null;
  itemType?: string | null;
  isActive?: boolean;
  /** Global product stock column — used ONLY when the product has no location stock rows. */
  globalStockQty: number;
  globalReservedQty?: number;
  minStockQty: number;
  costPrice: number;
  retailPrice?: number;
  defaultLocationId?: number | null;
  supplierId?: number | null;
  supplierName?: string | null;
  supplierPhone?: string | null;
  supplierLeadTimeDays?: number | null;
  lastPurchaseCost?: number | null;
  /** Available qty per operational location (already `max(0, qty - reserved)` or raw passed with reserved). */
  locationStocks: Array<{ locationId: number; qty: number; reservedQty?: number }>;
  /** Optional active reordering rule overrides (min/max/multiple). */
  reorderingRule?: {
    minQty: number;
    maxQty: number;
    qtyMultiple?: number;
    warehouseId?: number | null;
  } | null;
  /** Open incoming PO quantity (confirmed / pending_approval / partially_received). */
  incomingPoQty?: number;
  /** Gross units sold in the analysis window (posted sales). */
  grossSoldInWindow: number;
  /** Units returned in the analysis window (sale returns). */
  returnedInWindow?: number;
  /** Optional carton / largest packaging unit for rounding. */
  packUnit?: PackagingUnitInfo | null;
  /** True when the product has a prior positive inbound movement (opening/purchase/positive adjust/transfer-in). */
  hasPriorSupply?: boolean;
}

export interface SmartReplenishmentOptions {
  /** Velocity lookback window in days (default: 14). */
  windowDays?: number;
  /** Shop runway <= this triggers urgent internal replenishment (default: 1.5 days). */
  urgentDaysThreshold?: number;
  /** Shop runway > urgent and <= this is eligible for Smart Co-Load in already-opened warehouses (default: 3 days). */
  coLoadDaysThreshold?: number;
  /** Target days of shop cover when pulling from reserve warehouses (default: 4 days). */
  targetCoverDays?: number;
  /** Target days of enterprise cover when generating external supplier POs (default: 30 days). */
  purchaseTargetCoverDays?: number;
  /** Default supplier lead time in days when supplier has no custom lead time (default: 3 days). */
  defaultLeadTimeDays?: number;
  /** Enterprise runway <= this triggers imminent out-of-stock watch (default: 5 days). */
  imminentDaysThreshold?: number;
  /** Book decimal digits for currency rounding (2 or 3, default: 2). */
  moneyDigits?: 2 | 3;
  /** Optional explicit shop location ID filter (when inspecting a specific shop/branch). */
  focusShopLocationId?: number | null;
  /** Opt-in flag (default false) to include untracked zero/negative stock items for manual review. */
  includeUntrackedZeroStock?: boolean;
  /** Optional tenant-wide hint when active reordering_rules exist outside filtered product subsets. */
  hasAnyActiveReorderingRule?: boolean;
}

export interface VelocityMetrics {
  netSold: number;
  dailyVelocity: number;
  /** `null` when dailyVelocity === 0 and stock > 0 (display as `—`, never `365`). */
  daysOfCover: number | null;
  hoursOfCover: number | null;
}

export interface WarehouseTripItem {
  productId: number;
  productName: string;
  barcode: string;
  shopLocationId: number;
  shopLocationName: string;
  sourceWarehouseId: number;
  sourceWarehouseName: string;
  reason: 'urgent' | 'co_load';
  shopAvailQty: number;
  shopMinQty: number;
  sourceAvailQty: number;
  dailyVelocity: number;
  shopDaysOfCover: number | null;
  shopHoursOfCover: number | null;
  suggestedQty: number;
  coversDays: number | null;
  cartonName?: string;
  cartonMultiplier?: number;
  cartonsCount?: number;
  isSplitAcrossWarehouses: boolean;
  /** True when the shop shelf is literally at 0 (for optional fast alert). */
  isShopZero: boolean;
}

export interface WarehouseTripPlan {
  sourceWarehouseId: number;
  sourceWarehouseName: string;
  targetShopLocationId: number;
  targetShopLocationName: string;
  urgentItems: WarehouseTripItem[];
  coLoadItems: WarehouseTripItem[];
  totalItemsCount: number;
  totalSuggestedQty: number;
}

export interface ExternalPurchaseItem {
  productId: number;
  productName: string;
  barcode: string;
  categoryName: string;
  currentOperationalStock: number;
  shopAvailStock: number;
  reserveAvailStock: number;
  incomingPoQty: number;
  forecastedStock: number;
  minStock: number;
  reorderPoint: number;
  safetyStock: number;
  leadTimeDays: number;
  leadTimeDemand: number;
  netSoldInWindow: number;
  dailyVelocity: number;
  /** `null` when zero velocity and stock > 0 (display `—`, never `365`). */
  daysRemaining: number | null;
  urgency: 'out_of_stock' | 'critical' | 'warning' | 'healthy' | 'overstocked';
  needsReorder: boolean;
  suggestedQty: number;
  coversDays: number | null;
  unitCost: number;
  retailPrice: number;
  estimatedTotalCost: number;
  supplierId: number | null;
  supplierName: string;
  supplierPhone: string;
  defaultLocationId: number | null;
  isTracked: boolean;
  isUntrackedZeroStock: boolean;
}

export interface SupplierPurchaseGroup {
  supplierId: number | null;
  supplierName: string;
  supplierPhone: string;
  leadTimeDays: number;
  itemsCount: number;
  criticalCount: number;
  totalSuggestedQty: number;
  totalEstimatedCost: number;
  items: ExternalPurchaseItem[];
}

export interface ImminentOutItem {
  productId: number;
  productName: string;
  barcode: string;
  operationalStock: number;
  shopAvailStock: number;
  reserveAvailStock: number;
  dailyVelocity: number;
  daysRemaining: number;
  hoursRemaining: number;
}

export interface SmartReplenishmentPlanResult {
  inventoryMode: 'tracked' | 'untracked_inventory_mode';
  untrackedInventoryMode: boolean;
  classifiedLocations: ClassifiedLocations;
  warehouseTrips: WarehouseTripPlan[];
  externalPurchases: ExternalPurchaseItem[];
  supplierGroups: SupplierPurchaseGroup[];
  allEvaluatedProducts: ExternalPurchaseItem[];
  imminentWatch: ImminentOutItem[];
  summary: {
    untrackedInventoryMode: boolean;
    excludedUntrackedZeroCount: number;
    totalMonitoredProducts: number;
    warehouseTripsCount: number;
    urgentTransferItemsCount: number;
    coLoadTransferItemsCount: number;
    totalTransferQty: number;
    needsReorderCount: number;
    outOfStockCount: number;
    criticalCount: number;
    warningCount: number;
    healthyCount: number;
    overstockedCount: number;
    imminentCount: number;
    totalEstimatedProcurementCost: number;
    suppliersCount: number;
    windowDays: number;
    targetCoverDays: number;
    purchaseTargetCoverDays: number;
  };
}
