/*
 * Trip lifecycle for van sales (split-1 out of VanSalesService).
 * Pure move: the trip start/load/settlement lifecycle methods, unchanged,
 * behind the VanSalesService delegating facade. The facade owns the shared
 * stock/auth helpers; this service receives them bound via
 * VanTripLifecycleDeps, so the moved bodies are byte-identical to the
 * originals.
 */
import { Kysely } from '../../../../database/kysely';
import { AuditService } from '../../../../core/audit/audit.service';
import { Database } from '../../../../database/database.types';
import { AccountingPostingService } from '../../../accounting/accounting-posting.service';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { VanFraudRadarService, RecordVanSuspicionParams } from '../van-fraud-radar.service';
import type { RepTargetCalculationResult } from '../../rep-target.engine';
import type { VanFeatureFlags } from '../van-feature-lock.helper';
import type { VanReceiptSettings } from './active-trip-reads.helper';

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
  // this trip), read from the van stock movements since the trip
  // opened. The settle tab blocks on it; the settle service
  // enforces the same ceiling, so the two can never disagree.
  ceilingQty?: number;
  wholesalePrice?: number;
  baseRetailPrice?: number;
  halfWholesalePrice?: number;
  offers?: VanStockOffer[];
  /** Server signature of this item's prices (van-price-proof). */
  priceSig?: string;
  creditPrice?: number | null;
  categoryId?: number | null;
  unitName?: string;
  originalPrice?: number;
  discountPerUnit?: number;
  hasActiveOffer?: boolean;
  bonusEnabled?: boolean;
  offerBadge?: string;
  packagingUnit?: { name: string; multiplier: number };
  packagingUnits?: { name: string; multiplier: number; isSaleUnitDefault?: boolean }[];
  availableUnits?: { id: number; name: string; multiplier: number; isBase: boolean }[];
  earliestExpiryDate?: string | null;
  batchNumber?: string | null;
  expiryStatus?: 'valid' | 'near_expiry' | 'expired' | 'no_expiry';
  daysToExpiry?: number | null;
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
  status: 'open' | 'settled' | string;
  settlementStatus?: 'open' | 'submitted_by_rep' | 'settled' | string;
  openedAt: string;
  closedAt?: string;
  submittedAt?: string;
  loadedAmount: number;
  salesAmount: number;
  cashCollected: number;
  creditSales: number;
  returnsAmount: number;
  cashRefunds?: number;
  variance: number;
  distanceKm?: number;
  stockVarianceAmount?: number;
  nightStockApproved?: boolean;
  totalInstapaySales?: number;
  totalInstapayCollections?: number;
  notes?: string;
}

/**
 * INV-MONEY-4-INDICATORS (4b): the van-center KPI strip is a fresh
 * server-side aggregate over OPEN trips only — never a client-side sum
 * over the fetched (status-filtered, 50-capped, 25s-cached) trip list.
 * `scope` is a literal the card renders, so the number can never be
 * read as "all trips" or "all cash": settled trips are excluded
 * because their cash was already supplied to the treasury at
 * settlement. Sums are the stored trip-row counters, rounded to book
 * digits; the row list itself is untouched.
 */
export interface OpenTripsCashKpi {
  scope: 'open-trips-only';
  openTripsCount: number;
  cashCollected: number;
  salesAmount: number;
  loadedAmount: number;
}

/**
 * INV-MONEY-4-INDICATORS (4d): the second van-center KPI, over ALL
 * trips — open plus settled. The open-only KPI reads 0.00 once trips
 * #9/#10 settle, which is correct for its scope but reads as "no van
 * sales"; this total beside it shows the settled money too. It is a
 * fresh server-side aggregate over the whole tenant, ignoring every
 * list filter and the 50-row page cap exactly like the open KPI.
 * `settledTripsCount` names how many of the trips are settled, so
 * the reader can see the split without re-summing the rows.
 */
export interface AllTripsCashKpi {
  scope: 'all-trips';
  tripsCount: number;
  settledTripsCount: number;
  cashCollected: number;
  salesAmount: number;
  loadedAmount: number;
}

export interface VanDayCashKpi {
  scope: 'tenant-today';
  businessDay: string;
  posSalesTotal: number;
  posCashTotal: number;
  openingCash: number;
  vanCashCollected: number;
  dayCashTotal: number;
  reps?: Array<{
    repName: string;
    sales: number;
    cash: number;
    credit: number;
    transfer: number;
    remainingVehicle: number;
  }>;
}
export type VanTripLifecycleDeps = {
  db: Kysely<Database>;
  audit: AuditService;
  accountingPosting: AccountingPostingService;
  vanFraudRadarService: VanFraudRadarService;
  getOrCreateVanLocation: (repId: number, tenantId: string, accountId: string) => Promise<{ id: number; name: string }>;
  sortItemsByProductId: <T extends { productId: number }>(items: T[]) => T[];
  moveVanStock: (
    trx: Kysely<Database>,
    params: {
      productId: number;
      delta: number;
      locationId: number;
      branchId?: number | null;
      tenantId: string;
      accountId: string;
      userId?: number | null;
      movementType: string;
      note: string;
      referenceType: string;
      referenceId: number;
      skipGlobalUpdate: boolean;
      unitCost?: number;
    },
  ) => Promise<{ scopeBefore: number; scopeAfter: number }>;
  moveVanPharmacyBatches: (
    trx: Kysely<Database>,
    scope: { tenantId: string; accountId: string },
    productId: number,
    qty: number,
    fromLocationId: number,
    toLocationId: number,
  ) => Promise<number>;
  moveVanInventoryBatches: (
    trx: Kysely<Database>,
    scope: { tenantId: string; accountId: string },
    productId: number,
    qty: number,
    fromLocationId: number,
    toLocationId: number,
  ) => Promise<number>;
  deductVanSalePharmacyBatches: (
    trx: Kysely<Database>,
    productId: number,
    qty: number,
    scope: { tenantId: string; accountId: string },
    vanLocationId: number,
    failClosed?: boolean,
  ) => Promise<Array<{ pharmacyBatchId: number; quantity: number }>>;
  deductVanSaleInventoryBatches: (
    trx: Kysely<Database>,
    productId: number,
    qty: number,
    scope: { tenantId: string; accountId: string },
    vanLocationId: number,
    failClosed?: boolean,
  ) => Promise<Array<{ inventoryBatchId: number; quantity: number }>>;
  resolveSystemAuthContext: (tenantId: string, accountId: string, repId?: number | null) => Promise<AuthContext>;
  recordSuspicionEvent: (params: RecordVanSuspicionParams) => Promise<any>;
  listRepServedCustomerIds: (tenantId: string, repId: number) => Promise<Set<number>>;
  resolveRepLinkedUserId: (dbConn: any, tenantId: string, repId: number | null) => Promise<number | null>;
};

// SettleTripService.settleTrip result (extracted verbatim from the
// inline signature; transfer-review fields added with migration 0383).
export interface SettleTripServiceResult {
  ok: boolean;
  tripId: number;
  expectedCash: number;
  countedCash: number;
  // INV-VAN-DAILY-SPLIT-SETTLEMENT: the per-day split as settled
  // (one entry per day with counted cash, including zero days).
  dailySplit?: Array<{ businessDay: string; due: number; countedCash: number; remittedCash: number }>;
  tripExpenses?: number;
  variance: number;
  expenseReimbursementDue?: number;
  stockVarianceAmount: number;
  stockOverageAmount?: number;
  unloadedItemsCount: number;
  distanceKm: number;
  status: 'settled';
  cashierName?: string;
  cashierId?: number | null;
  repName?: string;
  settledAt?: string;
  salesAmount?: number;
  cashSales?: number;
  creditSales?: number;
  collectionsTotal?: number;
  returnsAmount?: number;
  cashRefunds?: number;
  creditReturns?: number;
  totalInstapaySales?: number;
  totalInstapayCollections?: number;
  expectedBankTransfers?: number;
  pendingReviewTotal?: number;
  confirmedReviewTotal?: number;
  expectedBankTransfersPending?: number;
  expectedBankTransfersConfirmed?: number;
  stockVariances?: any[];
}

// GetActiveTripService.getActiveTrip result (extracted verbatim from
// the inline signature; blind/target fields added 2026-12-25).
export interface GetActiveTripResult {
  hasActiveTrip: boolean;
  trip?: VanTripSummary;
  assignedVehicle?: {
    id: number;
    plateNumber: string;
    modelName?: string;
    vehicleType: string;
    currentOdometer: number;
    fuelType: string;
    licenseExpiresAt?: string;
    status: string;
  } | null;
  vanLocation?: { id: number; name: string };
  inventory: VanStockItem[];
  customers: {
    id: number;
    name: string;
    phone?: string;
    address?: string;
    balance: number;
    availableCredit?: number | null;
    creditLimit?: number;
    creditUnlimited?: boolean;
    customerCode?: string;
    route?: string;
    assignedRepIds?: number[];
    locationUrl?: string;
    priceListId?: number | null;
  }[];
  recentSales: any[];
  sales?: any[];
  collections?: any[];
  returns?: any[];
  swaps?: any[];
  targetMetrics?: RepTargetCalculationResult;
  requireSupervisorPinForSettlement?: boolean;
  isBlindSettlement?: boolean;
  isBlindCount?: boolean;
  /** INV-VAN-DEFERRED-STOCK-COUNT: morning count owed before any new load. Names only when blind. */
  pendingDeferredCount?: {
    tripId: number;
    deferredAt: string;
    items: { productId: number; productName: string; expectedQty?: number }[];
  } | null;
  isBlindCash?: boolean;
  showRepTargets?: boolean;
  // INV-VAN-OFFLINE-TIMESTAMPS: the server clock anchor for the
  // van page (useServerClock) — the receipt date and every
  // displayed date derive from this, never the device clock.
  serverTime: string;
  serverTimezone: string;
  /** Signed header of the delivered prices; open trips only. */
  priceProof?: {
    priceVersion: string;
    issuedAt: string;
    listIds: number[];
    defaultListId: number | null;
    sig: string;
  };
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the tenant rep
  // discount cap %, resolved once per active-trip load so the
  // checkout gates on the same value the server enforces.
  discountCapPercent: number;
  cashDiscountPercent: number;
  // INV-VAN-TAX-CASH-PAID-TOTAL: tenant tax resolved with the same
  // keys/mode the field-sale writer enforces, so the driver
  // checkout charges and declares the tax-inclusive total.
  taxRate: number;
  taxMode: 'inclusive' | 'exclusive';
  vanFeatures: VanFeatureFlags;
  // Whitelisted shop-identity/print settings for the rep device
  // receipt (see loadVanReceiptSettings) — sent with AND without
  // an active trip so identity is cached before the first sale.
  receiptSettings: VanReceiptSettings;
  priceLists: Array<{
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
}
