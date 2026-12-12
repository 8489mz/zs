/**
 * Single Source of Truth: Unified Smart Replenishment & Multi-Warehouse Co-Load Engine
 * (محرك الإمداد الذكي الموحد — مصدر الحقيقة الواحد للويب وتليجرام والمخازن)
 *
 * Pure TypeScript, ZERO I/O, ZERO module imports — placed in `src/common/utils/` so
 * `modules/purchases`, `modules/inventory`, and `core/owner-alerts` share 100% identical
 * numbers with ZERO new edges in `module-boundary.spec.ts`.
 */

export const NON_OPERATIONAL_LOCATION_TYPES = new Set<string>(['damaged', 'in_transit', 'quarantine', 'van_stock']);

export const RESERVE_WAREHOUSE_LOCATION_TYPES = new Set<string>(['internal_warehouse', 'external_warehouse']);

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
  classifiedLocations: ClassifiedLocations;
  warehouseTrips: WarehouseTripPlan[];
  externalPurchases: ExternalPurchaseItem[];
  supplierGroups: SupplierPurchaseGroup[];
  allEvaluatedProducts: ExternalPurchaseItem[];
  imminentWatch: ImminentOutItem[];
  summary: {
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

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor;
}

function safeNonNegative(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Automatically classifies tenant stock locations into shop/POS locations vs reserve warehouses,
 * strictly excluding `damaged`, `in_transit`, `quarantine`, and `van_stock`.
 */
export function classifyOperationalLocations(
  locations: readonly OperationalLocationInput[],
  branches: readonly ActiveBranchInput[] = [],
): ClassifiedLocations {
  const activeBranchDefaultIds = new Set<number>();
  for (const b of branches) {
    if (b.isActive && b.defaultStockLocationId && Number(b.defaultStockLocationId) > 0) {
      activeBranchDefaultIds.add(Number(b.defaultStockLocationId));
    }
  }

  const operational = locations.filter(
    (loc) => loc.isActive && !NON_OPERATIONAL_LOCATION_TYPES.has(String(loc.locationType || '').trim()),
  );

  const shopLocations: OperationalLocationInput[] = [];
  const reserveWarehouses: OperationalLocationInput[] = [];
  const shopLocationIds = new Set<number>();
  const reserveWarehouseIds = new Set<number>();
  const operationalLocationIds = new Set<number>();

  for (const loc of operational) {
    const id = Number(loc.id);
    operationalLocationIds.add(id);
    const type = String(loc.locationType || '').trim();
    if (type === 'branch_stock' || activeBranchDefaultIds.has(id)) {
      shopLocations.push(loc);
      shopLocationIds.add(id);
    }
  }

  for (const loc of operational) {
    const id = Number(loc.id);
    if (shopLocationIds.has(id)) continue;
    const type = String(loc.locationType || '').trim();
    if (RESERVE_WAREHOUSE_LOCATION_TYPES.has(type)) {
      reserveWarehouses.push(loc);
      reserveWarehouseIds.add(id);
    }
  }

  // Single-location fallback: if the tenant has operational warehouse(s) but no explicit branch_stock,
  // treat the first operational location as the shop so external purchase & imminent alerts still work.
  if (shopLocations.length === 0 && operational.length === 1) {
    const sole = operational[0];
    const id = Number(sole.id);
    shopLocations.push(sole);
    shopLocationIds.add(id);
    reserveWarehouseIds.delete(id);
    const idx = reserveWarehouses.findIndex((w) => Number(w.id) === id);
    if (idx >= 0) reserveWarehouses.splice(idx, 1);
  }

  return {
    shopLocations,
    reserveWarehouses,
    operationalLocationIds,
    shopLocationIds,
    reserveWarehouseIds,
  };
}

/** Computes net sales velocity and days/hours of cover (`null` when velocity === 0 and stock > 0). */
export function computeVelocityMetrics(
  availableQty: number,
  grossSoldInWindow: number,
  returnedInWindow: number,
  windowDays: number,
): VelocityMetrics {
  const safeDays = Math.max(1, Number(windowDays || 14));
  const avail = Math.max(0, Number(availableQty || 0));
  const netSold = Math.max(0, roundTo(safeNonNegative(grossSoldInWindow) - safeNonNegative(returnedInWindow), 3));
  const dailyVelocity = roundTo(netSold / safeDays, 2);

  if (avail <= 0) {
    return { netSold, dailyVelocity, daysOfCover: 0, hoursOfCover: 0 };
  }
  if (dailyVelocity <= 0) {
    return { netSold, dailyVelocity: 0, daysOfCover: null, hoursOfCover: null };
  }
  const daysOfCover = roundTo(avail / dailyVelocity, 1);
  const hoursOfCover = Math.max(1, Math.round((avail / dailyVelocity) * 24));
  return { netSold, dailyVelocity, daysOfCover, hoursOfCover };
}

/** Rounds a transfer quantity up to a packaging/carton multiple while strictly staying within warehouse stock. */
export function applyPackagingRounding(
  rawNeeded: number,
  sourceAvailQty: number,
  packUnit?: PackagingUnitInfo | null,
): { qty: number; cartonsCount?: number; cartonName?: string; cartonMultiplier?: number } {
  const avail = Math.max(0, Number(sourceAvailQty || 0));
  if (avail <= 0) return { qty: 0 };
  const needed = Math.max(1, Math.ceil(Number(rawNeeded || 1)));

  if (packUnit && packUnit.multiplier > 1) {
    const mult = Math.trunc(packUnit.multiplier);
    const neededCartons = Math.ceil(needed / mult);
    const roundedUp = neededCartons * mult;
    if (roundedUp <= avail) {
      return {
        qty: roundedUp,
        cartonsCount: neededCartons,
        cartonName: packUnit.name,
        cartonMultiplier: mult,
      };
    }
    const maxFullCartons = Math.floor(avail / mult);
    if (maxFullCartons >= 1 && maxFullCartons * mult >= needed) {
      return {
        qty: maxFullCartons * mult,
        cartonsCount: maxFullCartons,
        cartonName: packUnit.name,
        cartonMultiplier: mult,
      };
    }
    const capped = Math.min(needed, avail);
    return {
      qty: capped,
      cartonsCount: capped % mult === 0 ? capped / mult : undefined,
      cartonName: packUnit.name,
      cartonMultiplier: mult,
    };
  }

  return { qty: Math.min(needed, avail) };
}

interface InternalNeedCandidate {
  product: SmartReplenishmentProductInput;
  shopLocationId: number;
  shopLocationName: string;
  shopAvailQty: number;
  shopMinQty: number;
  dailyVelocity: number;
  shopDaysOfCover: number | null;
  shopHoursOfCover: number | null;
  rawNeeded: number;
  reason: 'urgent' | 'co_load';
  isShopZero: boolean;
}

/**
 * Unified evaluator producing:
 * 1) Multi-warehouse internal pickup trip plans (grouped by source warehouse, with Smart Co-Load).
 * 2) External supplier purchase suggestions (excluding needs satisfied internally when enterprise stock is healthy).
 * 3) Imminent out-of-stock watch list (runway <= imminentDaysThreshold).
 */
export function buildSmartReplenishmentPlan(
  products: readonly SmartReplenishmentProductInput[],
  locations: readonly OperationalLocationInput[],
  branches: readonly ActiveBranchInput[] = [],
  options: SmartReplenishmentOptions = {},
): SmartReplenishmentPlanResult {
  const windowDays = Math.max(1, Number(options.windowDays ?? 14));
  const urgentDaysThreshold = Math.max(0.1, Number(options.urgentDaysThreshold ?? 1.5));
  const coLoadDaysThreshold = Math.max(urgentDaysThreshold, Number(options.coLoadDaysThreshold ?? 3));
  const targetCoverDays = Math.max(1, Number(options.targetCoverDays ?? 4));
  const purchaseTargetCoverDays = Math.max(1, Number(options.purchaseTargetCoverDays ?? 30));
  const defaultLeadTimeDays = Math.max(1, Number(options.defaultLeadTimeDays ?? 3));
  const imminentDaysThreshold = Math.max(1, Number(options.imminentDaysThreshold ?? 5));
  const moneyDigits: 2 | 3 = options.moneyDigits === 3 ? 3 : 2;

  const classified = classifyOperationalLocations(locations, branches);
  const warehouseNameById = new Map<number, string>();
  for (const w of classified.reserveWarehouses) warehouseNameById.set(Number(w.id), w.name);

  const targetShops = options.focusShopLocationId
    ? classified.shopLocations.filter((s) => Number(s.id) === Number(options.focusShopLocationId))
    : classified.shopLocations;

  const activePhysicalProducts = products.filter(
    (p) => p.isActive !== false && (!p.itemType || p.itemType === 'product'),
  );

  // Remaining mutable availability per reserve warehouse (so multi-shop allocation never over-promises)
  const reserveAvailByProduct = new Map<number, Map<number, number>>();
  const urgentCandidates: InternalNeedCandidate[] = [];
  const coLoadCandidates: InternalNeedCandidate[] = [];
  const allEvaluatedProducts: ExternalPurchaseItem[] = [];
  const imminentWatch: ImminentOutItem[] = [];

  for (const product of activePhysicalProducts) {
    const pid = Number(product.productId);
    const hasLocRows = Array.isArray(product.locationStocks) && product.locationStocks.length > 0;
    const availByLoc = new Map<number, number>();
    const hasRowAtLoc = new Set<number>();

    for (const row of product.locationStocks || []) {
      const locId = Number(row.locationId);
      if (!classified.operationalLocationIds.has(locId)) continue;
      hasRowAtLoc.add(locId);
      const avail = Math.max(0, Number(row.qty || 0) - safeNonNegative(row.reservedQty));
      availByLoc.set(locId, (availByLoc.get(locId) || 0) + avail);
    }

    let shopTotalAvail = 0;
    for (const shop of classified.shopLocations) {
      shopTotalAvail += availByLoc.get(Number(shop.id)) || 0;
    }

    let reserveTotalAvail = 0;
    const whMap = new Map<number, number>();
    for (const wh of classified.reserveWarehouses) {
      const wid = Number(wh.id);
      const qty = availByLoc.get(wid) || 0;
      if (qty > 0) {
        whMap.set(wid, qty);
        reserveTotalAvail += qty;
      }
    }
    reserveAvailByProduct.set(pid, whMap);

    // INVARIANT: only fall back to global stock column when product has NO location stock rows at all.
    const operationalTotalAvail = hasLocRows
      ? roundTo(shopTotalAvail + reserveTotalAvail, 3)
      : roundTo(Math.max(0, Number(product.globalStockQty || 0) - safeNonNegative(product.globalReservedQty)), 3);

    const effectiveMin =
      product.reorderingRule && product.reorderingRule.minQty > 0
        ? Number(product.reorderingRule.minQty)
        : safeNonNegative(product.minStockQty);
    const ruleMax =
      product.reorderingRule && product.reorderingRule.maxQty > 0 ? Number(product.reorderingRule.maxQty) : 0;

    const enterpriseVel = computeVelocityMetrics(
      operationalTotalAvail,
      product.grossSoldInWindow,
      product.returnedInWindow || 0,
      windowDays,
    );

    // 1. Evaluate Internal Shop Replenishment (only when tenant has reserve warehouses with stock)
    if (classified.reserveWarehouses.length > 0 && reserveTotalAvail > 0 && targetShops.length > 0) {
      for (const shop of targetShops) {
        const shopId = Number(shop.id);
        const shopAvail = availByLoc.get(shopId) || 0;
        const shopVel = computeVelocityMetrics(
          shopAvail,
          product.grossSoldInWindow / Math.max(1, classified.shopLocations.length),
          (product.returnedInWindow || 0) / Math.max(1, classified.shopLocations.length),
          windowDays,
        );

        const isShopZero = shopAvail <= 0;
        const isZeroActionable =
          isShopZero && (shopVel.dailyVelocity > 0 || effectiveMin > 0 || hasRowAtLoc.has(shopId));
        const isBelowMin = effectiveMin > 0 && shopAvail <= effectiveMin;
        const isUrgentByRunway = shopVel.daysOfCover !== null && shopVel.daysOfCover <= urgentDaysThreshold;

        const isUrgent = isZeroActionable || isBelowMin || isUrgentByRunway;
        const isCoLoad =
          !isUrgent &&
          shopVel.daysOfCover !== null &&
          shopVel.daysOfCover > urgentDaysThreshold &&
          shopVel.daysOfCover <= coLoadDaysThreshold;

        if (!isUrgent && !isCoLoad) continue;

        const velocityTarget = shopVel.dailyVelocity > 0 ? Math.ceil(shopVel.dailyVelocity * targetCoverDays) : 0;
        const floorTarget = ruleMax > 0 ? ruleMax : effectiveMin > 0 ? effectiveMin * 2 : 6;
        const targetQty = Math.max(velocityTarget, floorTarget);
        const rawNeeded = Math.max(1, Math.ceil(targetQty - shopAvail));

        const candidate: InternalNeedCandidate = {
          product,
          shopLocationId: shopId,
          shopLocationName: shop.name,
          shopAvailQty: roundTo(shopAvail, 2),
          shopMinQty: roundTo(effectiveMin, 2),
          dailyVelocity: shopVel.dailyVelocity,
          shopDaysOfCover: shopVel.daysOfCover,
          shopHoursOfCover: shopVel.hoursOfCover,
          rawNeeded,
          reason: isUrgent ? 'urgent' : 'co_load',
          isShopZero,
        };

        if (isUrgent) urgentCandidates.push(candidate);
        else coLoadCandidates.push(candidate);
      }
    }

    // 2. Evaluate External Supplier Purchase (Enterprise-wide, accounting for incoming POs)
    const incomingPoQty = safeNonNegative(product.incomingPoQty);
    const forecastedStock = roundTo(operationalTotalAvail + incomingPoQty, 3);
    const leadTimeDays =
      product.supplierLeadTimeDays && product.supplierLeadTimeDays > 0
        ? Math.max(1, Math.trunc(product.supplierLeadTimeDays))
        : defaultLeadTimeDays;
    const leadTimeDemand = roundTo(enterpriseVel.dailyVelocity * leadTimeDays, 2);
    const safetyStock =
      effectiveMin > 0
        ? effectiveMin
        : enterpriseVel.dailyVelocity > 0
          ? Math.ceil(enterpriseVel.dailyVelocity * 3)
          : 0;
    const reorderPoint = Math.ceil(leadTimeDemand + safetyStock);

    let urgency: ExternalPurchaseItem['urgency'] = 'healthy';
    if (operationalTotalAvail <= 0 && incomingPoQty <= 0) {
      urgency = 'out_of_stock';
    } else if (
      (enterpriseVel.daysOfCover !== null &&
        enterpriseVel.daysOfCover <= leadTimeDays &&
        forecastedStock <= reorderPoint) ||
      (effectiveMin > 0 && forecastedStock <= effectiveMin)
    ) {
      urgency = 'critical';
    } else if (
      (enterpriseVel.daysOfCover !== null &&
        enterpriseVel.daysOfCover <= leadTimeDays + 7 &&
        forecastedStock <= reorderPoint) ||
      (reorderPoint > 0 && forecastedStock <= reorderPoint)
    ) {
      urgency = 'warning';
    } else if (enterpriseVel.daysOfCover !== null && enterpriseVel.daysOfCover > 60 && operationalTotalAvail > 50) {
      urgency = 'overstocked';
    }

    const needsReorder = urgency === 'out_of_stock' || urgency === 'critical' || urgency === 'warning';

    let suggestedQty = 0;
    if (needsReorder) {
      if (enterpriseVel.dailyVelocity > 0) {
        const targetBuffer = enterpriseVel.dailyVelocity * purchaseTargetCoverDays + safetyStock;
        suggestedQty = Math.max(0, Math.ceil(targetBuffer - forecastedStock));
      } else if (effectiveMin > 0 && forecastedStock < effectiveMin) {
        suggestedQty = Math.max(0, Math.ceil(effectiveMin - forecastedStock));
      } else if (operationalTotalAvail <= 0) {
        suggestedQty = Math.max(1, effectiveMin > 0 ? Math.ceil(effectiveMin) : 1);
      }

      if (suggestedQty === 0) suggestedQty = 1;

      const qtyMultiple =
        product.reorderingRule?.qtyMultiple && product.reorderingRule.qtyMultiple > 1
          ? product.reorderingRule.qtyMultiple
          : 1;
      if (qtyMultiple > 1) {
        suggestedQty = Math.ceil(suggestedQty / qtyMultiple) * qtyMultiple;
      }
    }

    const effectiveCost =
      product.lastPurchaseCost && product.lastPurchaseCost > 0
        ? Number(product.lastPurchaseCost)
        : safeNonNegative(product.costPrice);
    const unitCost = roundTo(effectiveCost, moneyDigits);
    const retailPrice = roundTo(safeNonNegative(product.retailPrice), moneyDigits);
    // Compute total from raw effectiveCost before unit rounding so book-digits rounding
    // matches `roundMoney(qty * costPrice, moneyDigits)` (e.g. 3 * 33.375 -> 100.13 at 2dp).
    const estimatedTotalCost = roundTo(suggestedQty * effectiveCost, moneyDigits);
    const coversDays =
      enterpriseVel.dailyVelocity > 0 && suggestedQty > 0
        ? roundTo((forecastedStock + suggestedQty) / enterpriseVel.dailyVelocity, 1)
        : null;

    const evaluatedItem: ExternalPurchaseItem = {
      productId: pid,
      productName: product.productName || `صنف #${pid}`,
      barcode: String(product.barcode || ''),
      categoryName: String(product.categoryName || ''),
      currentOperationalStock: roundTo(operationalTotalAvail, 2),
      shopAvailStock: roundTo(shopTotalAvail, 2),
      reserveAvailStock: roundTo(reserveTotalAvail, 2),
      incomingPoQty: roundTo(incomingPoQty, 2),
      forecastedStock: roundTo(forecastedStock, 2),
      minStock: roundTo(effectiveMin, 2),
      reorderPoint,
      safetyStock: roundTo(safetyStock, 2),
      leadTimeDays,
      leadTimeDemand,
      netSoldInWindow: enterpriseVel.netSold,
      dailyVelocity: enterpriseVel.dailyVelocity,
      daysRemaining: enterpriseVel.daysOfCover,
      urgency,
      needsReorder,
      suggestedQty,
      coversDays,
      unitCost,
      retailPrice,
      estimatedTotalCost,
      supplierId: product.supplierId ? Number(product.supplierId) : null,
      supplierName: product.supplierName || 'مورد غير محدد',
      supplierPhone: product.supplierPhone || '',
      defaultLocationId: product.defaultLocationId ? Number(product.defaultLocationId) : null,
    };
    allEvaluatedProducts.push(evaluatedItem);

    // 3. Imminent Out-of-Stock Watch (not already in external purchase list)
    if (
      !needsReorder &&
      operationalTotalAvail > 0 &&
      enterpriseVel.dailyVelocity > 0 &&
      enterpriseVel.daysOfCover !== null &&
      enterpriseVel.daysOfCover <= imminentDaysThreshold
    ) {
      imminentWatch.push({
        productId: pid,
        productName: evaluatedItem.productName,
        barcode: evaluatedItem.barcode,
        operationalStock: evaluatedItem.currentOperationalStock,
        shopAvailStock: evaluatedItem.shopAvailStock,
        reserveAvailStock: evaluatedItem.reserveAvailStock,
        dailyVelocity: enterpriseVel.dailyVelocity,
        daysRemaining: enterpriseVel.daysOfCover,
        hoursRemaining: enterpriseVel.hoursOfCover ?? Math.max(1, Math.round(enterpriseVel.daysOfCover * 24)),
      });
    }
  }

  // 4. Build Multi-Warehouse Pickup Trip Plans + Smart Co-Load
  const warehouseTrips = buildWarehouseTripPlans(
    urgentCandidates,
    coLoadCandidates,
    reserveAvailByProduct,
    warehouseNameById,
  );

  // 5. Group External Purchases by Supplier
  const externalPurchases = allEvaluatedProducts.filter((i) => i.needsReorder);
  const urgencyRank: Record<ExternalPurchaseItem['urgency'], number> = {
    out_of_stock: 0,
    critical: 1,
    warning: 2,
    healthy: 3,
    overstocked: 4,
  };
  externalPurchases.sort((a, b) => {
    if (urgencyRank[a.urgency] !== urgencyRank[b.urgency]) return urgencyRank[a.urgency] - urgencyRank[b.urgency];
    return (a.daysRemaining ?? 99999) - (b.daysRemaining ?? 99999);
  });
  imminentWatch.sort((a, b) => a.daysRemaining - b.daysRemaining || b.dailyVelocity - a.dailyVelocity);

  const supplierGroups = groupExternalPurchasesBySupplier(externalPurchases, moneyDigits);

  // 6. Summary counters
  let outOfStockCount = 0;
  let criticalCount = 0;
  let warningCount = 0;
  let healthyCount = 0;
  let overstockedCount = 0;
  for (const item of allEvaluatedProducts) {
    if (item.urgency === 'out_of_stock') outOfStockCount += 1;
    else if (item.urgency === 'critical') criticalCount += 1;
    else if (item.urgency === 'warning') warningCount += 1;
    else if (item.urgency === 'healthy') healthyCount += 1;
    else if (item.urgency === 'overstocked') overstockedCount += 1;
  }

  let urgentTransferItemsCount = 0;
  let coLoadTransferItemsCount = 0;
  let totalTransferQty = 0;
  for (const trip of warehouseTrips) {
    urgentTransferItemsCount += trip.urgentItems.length;
    coLoadTransferItemsCount += trip.coLoadItems.length;
    totalTransferQty += trip.totalSuggestedQty;
  }

  const totalEstimatedProcurementCost = roundTo(
    supplierGroups.reduce((sum, g) => sum + g.totalEstimatedCost, 0),
    moneyDigits,
  );

  return {
    classifiedLocations: classified,
    warehouseTrips,
    externalPurchases,
    supplierGroups,
    allEvaluatedProducts,
    imminentWatch,
    summary: {
      totalMonitoredProducts: allEvaluatedProducts.length,
      warehouseTripsCount: warehouseTrips.length,
      urgentTransferItemsCount,
      coLoadTransferItemsCount,
      totalTransferQty: roundTo(totalTransferQty, 2),
      needsReorderCount: externalPurchases.length,
      outOfStockCount,
      criticalCount,
      warningCount,
      healthyCount,
      overstockedCount,
      imminentCount: imminentWatch.length,
      totalEstimatedProcurementCost,
      suppliersCount: supplierGroups.length,
      windowDays,
      targetCoverDays,
      purchaseTargetCoverDays,
    },
  };
}

/**
 * Multi-warehouse allocation + Smart Co-Load:
 * - Urgent items prefer an already-opened warehouse that can cover the full need, else the fullest warehouse,
 *   else split cleanly across multiple warehouses.
 * - Co-Load items (will run out in 2–3 days) are ONLY attached to warehouses ALREADY opened by an urgent item.
 */
function buildWarehouseTripPlans(
  urgentCandidates: InternalNeedCandidate[],
  coLoadCandidates: InternalNeedCandidate[],
  reserveAvailByProduct: Map<number, Map<number, number>>,
  warehouseNameById: Map<number, string>,
): WarehouseTripPlan[] {
  urgentCandidates.sort((a, b) => {
    if (a.isShopZero !== b.isShopZero) return a.isShopZero ? -1 : 1;
    const da = a.shopDaysOfCover ?? 99999;
    const db = b.shopDaysOfCover ?? 99999;
    if (da !== db) return da - db;
    return b.dailyVelocity - a.dailyVelocity;
  });

  // Key: `${sourceWarehouseId}__${targetShopLocationId}`
  const tripMap = new Map<string, WarehouseTripPlan>();
  const openedWarehouseIdsForShop = new Map<number, Set<number>>();

  const getOrCreateTrip = (whId: number, shopId: number, shopName: string): WarehouseTripPlan => {
    const key = `${whId}__${shopId}`;
    let trip = tripMap.get(key);
    if (!trip) {
      trip = {
        sourceWarehouseId: whId,
        sourceWarehouseName: warehouseNameById.get(whId) || `مخزن #${whId}`,
        targetShopLocationId: shopId,
        targetShopLocationName: shopName,
        urgentItems: [],
        coLoadItems: [],
        totalItemsCount: 0,
        totalSuggestedQty: 0,
      };
      tripMap.set(key, trip);
    }
    return trip;
  };

  const markOpened = (shopId: number, whId: number) => {
    let set = openedWarehouseIdsForShop.get(shopId);
    if (!set) {
      set = new Set<number>();
      openedWarehouseIdsForShop.set(shopId, set);
    }
    set.add(whId);
  };

  const recordAllocation = (
    cand: InternalNeedCandidate,
    whId: number,
    allocatedQty: number,
    sourceAvailBefore: number,
    isSplit: boolean,
    packResult: ReturnType<typeof applyPackagingRounding>,
  ) => {
    const trip = getOrCreateTrip(whId, cand.shopLocationId, cand.shopLocationName);
    const coversDays =
      cand.dailyVelocity > 0 ? roundTo((cand.shopAvailQty + allocatedQty) / cand.dailyVelocity, 1) : null;

    const item: WarehouseTripItem = {
      productId: Number(cand.product.productId),
      productName: cand.product.productName || `صنف #${cand.product.productId}`,
      barcode: String(cand.product.barcode || ''),
      shopLocationId: cand.shopLocationId,
      shopLocationName: cand.shopLocationName,
      sourceWarehouseId: whId,
      sourceWarehouseName: trip.sourceWarehouseName,
      reason: cand.reason,
      shopAvailQty: cand.shopAvailQty,
      shopMinQty: cand.shopMinQty,
      sourceAvailQty: roundTo(sourceAvailBefore, 2),
      dailyVelocity: cand.dailyVelocity,
      shopDaysOfCover: cand.shopDaysOfCover,
      shopHoursOfCover: cand.shopHoursOfCover,
      suggestedQty: allocatedQty,
      coversDays,
      cartonName: packResult.cartonName,
      cartonMultiplier: packResult.cartonMultiplier,
      cartonsCount: packResult.cartonsCount,
      isSplitAcrossWarehouses: isSplit,
      isShopZero: cand.isShopZero,
    };

    if (cand.reason === 'urgent') trip.urgentItems.push(item);
    else trip.coLoadItems.push(item);
    trip.totalItemsCount += 1;
    trip.totalSuggestedQty = roundTo(trip.totalSuggestedQty + allocatedQty, 2);
  };

  // Phase A: Allocate urgent items
  for (const cand of urgentCandidates) {
    const pid = Number(cand.product.productId);
    const whStock = reserveAvailByProduct.get(pid);
    if (!whStock || whStock.size === 0) continue;

    const openedSet = openedWarehouseIdsForShop.get(cand.shopLocationId) || new Set<number>();
    const availableEntries = Array.from(whStock.entries()).filter(([, qty]) => qty > 0);
    if (availableEntries.length === 0) continue;

    // 1) Prefer an already-opened warehouse that can satisfy full rawNeeded
    const openedFull = availableEntries
      .filter(([whId, qty]) => openedSet.has(whId) && qty >= cand.rawNeeded)
      .sort((a, b) => b[1] - a[1]);

    // 2) Else any warehouse that can satisfy full rawNeeded (pick fullest)
    const anyFull = availableEntries.filter(([, qty]) => qty >= cand.rawNeeded).sort((a, b) => b[1] - a[1]);

    const singleWinner = openedFull[0] ?? anyFull[0];
    if (singleWinner) {
      const [whId, avail] = singleWinner;
      const packed = applyPackagingRounding(cand.rawNeeded, avail, cand.product.packUnit);
      if (packed.qty > 0) {
        whStock.set(whId, Math.max(0, avail - packed.qty));
        markOpened(cand.shopLocationId, whId);
        recordAllocation(cand, whId, packed.qty, avail, false, packed);
      }
      continue;
    }

    // 3) Split across multiple warehouses (prefer already-opened warehouses first, then largest qty)
    availableEntries.sort((a, b) => {
      const aOpen = openedSet.has(a[0]) ? 1 : 0;
      const bOpen = openedSet.has(b[0]) ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;
      return b[1] - a[1];
    });

    let remaining = cand.rawNeeded;
    const legs: Array<{ whId: number; avail: number; packed: ReturnType<typeof applyPackagingRounding> }> = [];
    for (const [whId, avail] of availableEntries) {
      if (remaining <= 0) break;
      const packed = applyPackagingRounding(remaining, avail, cand.product.packUnit);
      if (packed.qty <= 0) continue;
      legs.push({ whId, avail, packed });
      remaining = Math.max(0, remaining - packed.qty);
    }

    const isSplit = legs.length > 1;
    for (const leg of legs) {
      whStock.set(leg.whId, Math.max(0, leg.avail - leg.packed.qty));
      markOpened(cand.shopLocationId, leg.whId);
      recordAllocation(cand, leg.whId, leg.packed.qty, leg.avail, isSplit, leg.packed);
    }
  }

  // Phase B: Inject Smart Co-Load items ONLY into warehouses already opened by an urgent item
  coLoadCandidates.sort((a, b) => (a.shopDaysOfCover ?? 99999) - (b.shopDaysOfCover ?? 99999));
  for (const cand of coLoadCandidates) {
    const openedSet = openedWarehouseIdsForShop.get(cand.shopLocationId);
    if (!openedSet || openedSet.size === 0) continue;

    const pid = Number(cand.product.productId);
    const whStock = reserveAvailByProduct.get(pid);
    if (!whStock || whStock.size === 0) continue;

    const eligibleOpened = Array.from(whStock.entries())
      .filter(([whId, qty]) => openedSet.has(whId) && qty > 0)
      .sort((a, b) => b[1] - a[1]);

    if (eligibleOpened.length === 0) continue;

    const [whId, avail] = eligibleOpened[0];
    const packed = applyPackagingRounding(cand.rawNeeded, avail, cand.product.packUnit);
    if (packed.qty > 0) {
      whStock.set(whId, Math.max(0, avail - packed.qty));
      recordAllocation(cand, whId, packed.qty, avail, false, packed);
    }
  }

  return Array.from(tripMap.values()).sort(
    (a, b) => b.urgentItems.length - a.urgentItems.length || b.totalSuggestedQty - a.totalSuggestedQty,
  );
}

export function groupExternalPurchasesBySupplier(
  items: readonly ExternalPurchaseItem[],
  moneyDigits: 2 | 3 = 2,
): SupplierPurchaseGroup[] {
  const groups = new Map<number | null, SupplierPurchaseGroup>();

  for (const item of items) {
    const sId = item.supplierId ?? null;
    let group = groups.get(sId);
    if (!group) {
      group = {
        supplierId: sId,
        supplierName: item.supplierName || 'مورد غير محدد',
        supplierPhone: item.supplierPhone || '',
        leadTimeDays: item.leadTimeDays,
        itemsCount: 0,
        criticalCount: 0,
        totalSuggestedQty: 0,
        totalEstimatedCost: 0,
        items: [],
      };
      groups.set(sId, group);
    }
    group.items.push(item);
    group.itemsCount += 1;
    if (item.urgency === 'out_of_stock' || item.urgency === 'critical') group.criticalCount += 1;
    group.totalSuggestedQty = roundTo(group.totalSuggestedQty + item.suggestedQty, 2);
    group.totalEstimatedCost = roundTo(group.totalEstimatedCost + item.estimatedTotalCost, moneyDigits);
  }

  return Array.from(groups.values()).sort((a, b) => {
    if (b.criticalCount !== a.criticalCount) return b.criticalCount - a.criticalCount;
    return b.totalEstimatedCost - a.totalEstimatedCost;
  });
}
