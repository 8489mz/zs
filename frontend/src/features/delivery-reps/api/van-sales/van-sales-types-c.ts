import type { VanTripSummary } from './van-sales-types-a';

export interface RepTargetSummary {
  repId: number;
  repName: string;
  phone: string;
  vehiclePlate: string;
  repType: string;
  targetAmount: number;
  actualSales: number;
  achievementRate: number;
  remainingTarget: number;
  remainingWorkingDays: number;
  requiredDailyTarget: number;
  isTargetAchieved: boolean;
  collectionTarget?: number | null;
  actualCollections?: number;
  collectionAchievementRate?: number | null;
  remainingCollection?: number;
  requiredDailyCollection?: number;
  isCollectionAchieved?: boolean;
  visitsTarget?: number | null;
  actualVisits?: number;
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

export interface TripAdminDetails {
  timezone?: string;
  trip: VanTripSummary & {
    repPhone?: string;
    settlementStatus?: string;
    submittedPerDayCash?: Array<{ businessDay: string; countedCash: number }> | string | null;
  };
  totalExpenses?: number;
  expectedCash?: number;
  electronicBreakdown?: {
    instapaySales: number;
    instapayCollections: number;
    instapayTotal: number;
    walletSales: number;
    walletCollections: number;
    walletTotal: number;
    bankTransferSales: number;
    bankTransferCollections: number;
    bankTransferTotal: number;
    cardSales: number;
    cardCollections: number;
    cardTotal: number;
    totalElectronic: number;
  };
  actorOpenShift?: {
    id: number;
    docNo: string;
    branchId: number | null;
  } | null;
  dayBuckets?: Array<{
    businessDay: string;
    cashSales: number;
    collections: number;
    refunds: number;
    expenses?: number;
    due: number;
    hasActivity: boolean;
  }>;
  sales: Array<{
    id: number;
    docNo: string;
    total: number;
    paymentMethod: string;
    paymentChannel?: string;
    createdAt: string;
    // Offline invoice arrival instant on the server (null online).
    receivedAt?: string | null;
    customerName: string;
    customerPhone: string;
    deliveryGpsLat?: number;
    deliveryGpsLng?: number;
    distanceMeters?: number | null;
    isWithinGeofence?: boolean | null;
    geofenceStatus?: 'within_range' | 'out_of_range' | 'missing_rep_gps' | 'missing_customer_gps';
    items?: Array<{ name: string; qty: number; unitPrice: number; lineTotal: number }>;
    status?: string;
    cancelledAt?: string | null;
    cancelReason?: string;
    isCreditOverridden?: boolean;
    creditOverrideReason?: string;
  }>;
  // Store visits on the trip — present for an OPEN trip too, so
  // the supervisor expands it mid-day without closing it.
  visits?: Array<{
    id: number;
    customerId: number | null;
    customerName: string | null;
    checkInAt: string;
    checkOutAt: string | null;
    dwellTimeSeconds: number;
    dwellKnown?: boolean;
    isStillOpen: boolean;
    checkInLat: number | null;
    checkInLng: number | null;
    isGeofenceValid: boolean;
    geofenceDistanceMeters: number | null;
    isUnmappedCustomer: boolean;
    hasSale: boolean;
    saleId: number | null;
    saleAmount: number;
    noSaleReason: string | null;
    gpsReason: 'rep_gps_missing' | 'shop_unmapped' | null;
    gpsMissingReason?: string | null;
  }>;
  collections: Array<{
    id: number;
    amount: number;
    createdAt: string;
    customerName: string;
    note?: string;
    gpsLat?: number;
    gpsLng?: number;
    distanceMeters?: number | null;
    isWithinGeofence?: boolean | null;
    geofenceStatus?: 'within_range' | 'out_of_range' | 'missing_rep_gps' | 'missing_customer_gps';
  }>;
  returns: Array<{
    id: number;
    docNo: string;
    totalAmount: number;
    returnReason: string;
    status: string;
    createdAt: string;
    customerName: string;
  }>;
  vanStock: Array<{
    productId: number;
    productName: string;
    barcode?: string;
    retailPrice: number;
    costPrice?: number;
    qty: number;
    // INV-VAN-SETTLE-COUNT-CEILING: the physical ceiling for the
    // counted qty (opening van qty + qty loaded on this trip). The
    // admin settle modal blocks above it; the settle service
    // enforces the same ceiling with 422.
    ceilingQty?: number;
  }>;
}

export interface VanCustomerItineraryItem {
  customerId: number;
  customerName: string;
  customerPhone: string;
  ownerName?: string;
  customerPhone2?: string;
  customerAddress: string;
  customerCode: string;
  route: string;
  district?: string;
  visitDay?: string;
  visitDays: string[];
  isScheduledToday?: boolean;
  currentDayName?: string;
  assignedRepId?: number | null;
  assignedRepName?: string;
  locationUrl: string;
  gpsLat?: number | null;
  gpsLng?: number | null;
  balance: number;
  availableCredit?: number | null;
  creditLimit: number;
  creditUnlimited?: boolean;
  visitStatus: 'pending' | 'positive' | 'negative';
  todayVisit?: {
    id: number;
    visitType: 'positive' | 'negative';
    saleId?: number;
    saleDocNo?: string;
    saleTotal?: number;
    negativeReason?: string;
    postponedToDate?: string;
    visitedAt?: string;
    notes?: string;
  } | null;
  repeatedNegativesCount: number;
  loadedPreSale?: { count: number; totalAmount: number; orderNumbers: string[] } | null;
  loadedCustomerLoad?: { count: number; docNos: string[]; itemsCount: number } | null;
  hasRepeatedNegativeAlert: boolean;
}

export interface FleetFuelLogRecord {
  id: number;
  vehicleId: number;
  plateNumber: string;
  modelName?: string;
  tripId?: number;
  repId?: number;
  repName?: string;
  odometer: number;
  liters: number;
  pricePerLiter: number;
  totalCost: number;
  stationName?: string;
  kmSinceLastFuel: number;
  consumptionRate: number;
  notes?: string;
  createdAt: string;
}

export interface FleetOilChangeRecord {
  id: number;
  vehicleId: number;
  plateNumber: string;
  modelName?: string;
  currentOdometer: number;
  repId?: number;
  repName?: string;
  odometerAtChange: number;
  oilType: string;
  ratedKm: number;
  withFilter: boolean;
  alertKmBefore: number;
  nextDueOdometer: number;
  cost: number;
  performedBy?: string;
  status: 'active' | 'completed' | 'overdue';
  notes?: string;
  createdAt: string;
}

export interface FleetMaintenanceAlert {
  id: string;
  vehicleId: number;
  plateNumber: string;
  repName: string;
  type: 'oil_change' | 'license_expiry';
  severity: 'warning' | 'critical';
  title: string;
  description: string;
  currentValue: string | number;
  thresholdValue: string | number;
  dueDate?: string;
}

export interface VehicleDriverShiftRecord {
  id: number;
  vehicleId: number;
  repId: number;
  repName: string;
  repPhone: string;
  shiftName: string;
  shiftStartTime?: string;
  shiftEndTime?: string;
  isActive: boolean;
  notes?: string;
  createdAt: string;
}

export interface InterVanTransferRecord {
  id: number;
  transferNo: string;
  fromRepId: number;
  fromRepName: string;
  toRepId: number;
  toRepName: string;
  status: 'pending' | 'accepted' | 'rejected' | 'cancelled';
  totalItemsCount: number;
  totalQty: number;
  notes?: string;
  createdAt: string;
  acceptedAt?: string;
  rejectedAt?: string;
  items: Array<{
    transferId: number;
    productId: number;
    productName: string;
    barcode: string;
    qty: number;
    unitPrice: number;
  }>;
}

export interface SupervisorRouteKpiSummary {
  totalVisits: number;
  positiveVisits: number;
  negativeVisits: number;
  strikeRate: number;
  withinGeofenceCount?: number;
  outOfGeofenceCount?: number;
  geofenceComplianceRate?: number | null;
  unevaluatedCount?: number;
  negativeReasonsBreakdown: Record<string, number>;
  repeatedNegativeCustomersCount: number;
  totalFuelLiters: number;
  totalFuelCost: number;
  totalKmDriven: number;
  avgConsumptionRate: number;
  alertsCount: number;
  alerts: FleetMaintenanceAlert[];
}
