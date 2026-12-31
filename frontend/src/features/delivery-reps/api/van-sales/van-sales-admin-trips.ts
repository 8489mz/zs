import { http } from '@/lib/http';
import { buildIdempotencyHeaders } from '@/lib/idempotency';
import type { AllTripsCashKpi, FleetVehicle, VanDayCashKpi, OpenTripsCashKpi, VanTripSummary } from './van-sales-types-a';
import type {
  DriverAvailableProduct,
  DriverWarehouse,
  VanDamagedSwapRecord,
  VanFieldReturnRecord,
  VanLoadRequisitionRecord,
  VanReversalItem,
  VanDiscountableInvoice,
  VanReversibleCollection,
  VanVehicleStockRecord,
} from './van-sales-types-b';
import type { TripAdminDetails } from './van-sales-types-c';

export const vanAdminTripsApi = {
  // INV-MONEY-4-INDICATORS (4b): returns the fetched page AND the
  // server-side open-trips KPI. Callers must render the KPI from
  // `kpi` — never re-sum the (filtered, capped) `trips` list.
  // (4d): `allTripsKpi` rides the same envelope — the settled /
  // all-trips total beside the open-only cards.
  listAdminTrips: async (filters?: {
    repId?: number;
    status?: string;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<{
    trips: VanTripSummary[];
    kpi: OpenTripsCashKpi;
    allTripsKpi: AllTripsCashKpi; dayKpi: VanDayCashKpi;
    timezone?: string;
  }> => {
    const searchParams = new URLSearchParams();
    if (filters?.repId) searchParams.set('repId', String(filters.repId));
    if (filters?.status) searchParams.set('status', filters.status);
    if (filters?.dateFrom) searchParams.set('dateFrom', filters.dateFrom);
    if (filters?.dateTo) searchParams.set('dateTo', filters.dateTo);
    const qs = searchParams.toString();
    const res = await http<{ ok: boolean; trips: VanTripSummary[]; kpi: OpenTripsCashKpi; allTripsKpi: AllTripsCashKpi; dayKpi: VanDayCashKpi; timezone?: string }>(
      `/api/van-sales/admin/trips${qs ? `?${qs}` : ''}`,
    );
    return {
      trips: res.trips || [],
      kpi: res.kpi,
      allTripsKpi: res.allTripsKpi, dayKpi: res.dayKpi,
      timezone: res.timezone,
    };
  },

  getTripDetails: async (tripId: number): Promise<TripAdminDetails> => {
    return http<TripAdminDetails>(`/api/van-sales/admin/trips/${tripId}`);
  },

  settleTripAdmin: async (
    tripId: number,
    payload: {
      repId: number;
      countedCash: number;
      perDayCash?: Array<{ businessDay: string; countedCash: number }>;
      unloadRemainingToWarehouse: boolean;
      countedStock?: Array<{ productId: number; countedQty: number }>;
      nightStockApproved?: boolean;
      nightStockNotes?: string;
      endOdometer?: number;
      chargeStockVarianceToRep?: boolean;
      cashDestination?: 'main_treasury' | 'own_shift';
      notes?: string;
    },
    idempotencyKey?: string,
  ): Promise<{
    ok: boolean;
    status?: string;
    variance?: number;
    expectedCash?: number;
    countedCash?: number;
  }> => {
    return http(`/api/van-sales/admin/trips/${tripId}/settle`, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: buildIdempotencyHeaders(idempotencyKey),
    });
  },

  listVehicles: async (): Promise<FleetVehicle[]> => {
    const res = await http<{ ok: boolean; vehicles: FleetVehicle[] }>('/api/van-sales/admin/vehicles');
    return res.vehicles || [];
  },

  createVehicle: async (payload: {
    plateNumber: string;
    modelName?: string;
    vehicleType?: string;
    vinChassis?: string;
    branchId?: number;
    currentOdometer?: number;
    fuelType?: string;
    licenseExpiresAt?: string;
    status?: string;
    assignedRepId?: number;
    notes?: string;
  }): Promise<FleetVehicle[]> => {
    const res = await http<{ ok: boolean; vehicles: FleetVehicle[] }>('/api/van-sales/admin/vehicles', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.vehicles || [];
  },

  updateVehicle: async (
    id: number,
    payload: {
      plateNumber?: string;
      modelName?: string;
      vehicleType?: string;
      vinChassis?: string;
      branchId?: number;
      currentOdometer?: number;
      fuelType?: string;
      licenseExpiresAt?: string;
      status?: string;
      assignedRepId?: number | null;
      notes?: string;
    },
  ): Promise<FleetVehicle[]> => {
    const res = await http<{ ok: boolean; vehicles: FleetVehicle[] }>(`/api/van-sales/admin/vehicles/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    return res.vehicles || [];
  },

  assignVehicleRep: async (
    vehicleId: number,
    payload: { repId: number | null; shiftName?: string },
  ): Promise<FleetVehicle[]> => {
    const res = await http<{ ok: boolean; vehicles: FleetVehicle[] }>(`/api/van-sales/admin/vehicles/${vehicleId}/assign`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.vehicles || [];
  },

  // Admin Field Returns API
  listAdminReturns: async (filters?: {
    status?: string;
    repId?: number;
    tripId?: number;
    customerId?: number;
  }): Promise<VanFieldReturnRecord[]> => {
    const sp = new URLSearchParams();
    if (filters?.status) sp.set('status', filters.status);
    if (filters?.repId) sp.set('repId', String(filters.repId));
    if (filters?.tripId) sp.set('tripId', String(filters.tripId));
    if (filters?.customerId) sp.set('customerId', String(filters.customerId));
    const qs = sp.toString();
    const res = await http<{ ok: boolean; returns: VanFieldReturnRecord[] }>(`/api/van-sales/admin/returns${qs ? `?${qs}` : ''}`);
    return res.returns || [];
  },

  approveReturn: async (id: number, idempotencyKey?: string): Promise<{ ok: boolean; returnId: number; status: string }> => {
    return http(`/api/van-sales/admin/returns/${id}/approve`, {
      method: 'POST',
      headers: buildIdempotencyHeaders(idempotencyKey),
    });
  },

  rejectReturn: async (id: number, reason: string, idempotencyKey?: string): Promise<{ ok: boolean; returnId: number; status: string }> => {
    return http(`/api/van-sales/admin/returns/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
      headers: buildIdempotencyHeaders(idempotencyKey),
    });
  },

  // Admin Damaged Swaps API (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL):
  // the review queue for pending swap requests — approval executes
  // the stock moves + journal, rejection moves nothing.
  listAdminDamagedSwaps: async (filters?: {
    status?: string;
    repId?: number;
    tripId?: number;
    customerId?: number;
  }): Promise<VanDamagedSwapRecord[]> => {
    const sp = new URLSearchParams();
    if (filters?.status) sp.set('status', filters.status);
    if (filters?.repId) sp.set('repId', String(filters.repId));
    if (filters?.tripId) sp.set('tripId', String(filters.tripId));
    if (filters?.customerId) sp.set('customerId', String(filters.customerId));
    const qs = sp.toString();
    const res = await http<{ ok: boolean; swaps: VanDamagedSwapRecord[] }>(
      `/api/van-sales/admin/damaged-swaps${qs ? `?${qs}` : ''}`,
    );
    return res.swaps || [];
  },

  approveDamagedSwap: async (id: number): Promise<{ ok: boolean; swapId: number; status: string }> => {
    return http(`/api/van-sales/admin/damaged-swaps/${id}/approve`, {
      method: 'POST',
    });
  },

  rejectDamagedSwap: async (id: number, reason: string): Promise<{ ok: boolean; swapId: number; status: string }> => {
    return http(`/api/van-sales/admin/damaged-swaps/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  // Admin Loading Requisitions API
  listAdminRequisitions: async (filters?: {
    status?: string;
    repId?: number;
  }): Promise<VanLoadRequisitionRecord[]> => {
    const sp = new URLSearchParams();
    if (filters?.status) sp.set('status', filters.status);
    if (filters?.repId) sp.set('repId', String(filters.repId));
    const qs = sp.toString();
    const res = await http<{ ok: boolean; requisitions: VanLoadRequisitionRecord[] }>(`/api/van-sales/admin/requisitions${qs ? `?${qs}` : ''}`);
    return res.requisitions || [];
  },

  getAdminWarehouses: async (): Promise<DriverWarehouse[]> => {
    const res = await http<{ ok: boolean; warehouses: DriverWarehouse[] }>('/api/van-sales/admin/warehouses');
    return res.warehouses || [];
  },

  createAdminLoadRequisition: async (payload: {
    repId: number;
    customerId?: number;
    sourceWarehouseId?: number;
    items: {
      productId: number;
      qty: number;
      productName?: string;
      barcode?: string;
      unitName?: string;
      isWeight?: boolean;
      packingText?: string;
      cartons?: number;
      pieces?: number;
      cartonMultiplier?: number;
      packagingUnitName?: string;
    }[];
    notes?: string;
    dispatchImmediately?: boolean;
  }): Promise<{
    ok: boolean;
    docNo: string;
    requisitionId: number;
    dispatched: boolean;
    tripId?: number;
  }> => {
    return http('/api/van-sales/admin/requisitions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getAdminAvailableProducts: async (warehouseId?: number | string): Promise<DriverAvailableProduct[]> => {
    const query = warehouseId && warehouseId !== 'all' ? `?warehouseId=${warehouseId}` : '';
    const res = await http<{ ok: boolean; products: DriverAvailableProduct[] }>(
      `/api/van-sales/admin/available-products${query}`,
    );
    return res.products || [];
  },

  reviewRequisition: async (
    id: number,
    approvedItems: { productId: number; qty: number }[],
    notes?: string,
    sourceWarehouseId?: number,
  ) => {
    return http(`/api/van-sales/admin/requisitions/${id}/review`, {
      method: 'PUT',
      body: JSON.stringify({ approvedItems, notes, sourceWarehouseId }),
    });
  },

  dispatchRequisition: async (id: number): Promise<{ ok: boolean; requisitionId: number; tripId: number; docNo: string; isSupplementary?: boolean }> => {
    return http(`/api/van-sales/admin/requisitions/${id}/dispatch`, { method: 'POST' });
  },

  rejectRequisition: async (id: number, reason: string): Promise<{ ok: boolean; requisitionId: number; status: string }> => {
    return http(`/api/van-sales/admin/requisitions/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  // INV-VAN-SUPERVISOR-VEHICLE-STOCK: vehicle stock, morning
  // count resolution and direct return inside إدارة الفان.
  listVehicleStock: async (): Promise<VanVehicleStockRecord[]> => {
    const res = (await http('/api/van-sales/admin/vehicle-stock')) as { vehicles?: VanVehicleStockRecord[] };
    return res?.vehicles || [];
  },

  resolveVehicleStockCount: async (
    repId: number,
    payload: {
      countedStock: { productId: number; countedQty: number }[];
      returnMode: 'keep' | 'return_all' | 'return_part';
      returnStock?: { productId: number; qty: number }[];
    },
  ): Promise<{ ok: boolean; shortageCost: number; overageCost: number; returnedItems: number }> => {
    return http(`/api/van-sales/admin/vehicle-stock/${repId}/count`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  returnVehicleStock: async (
    repId: number,
    payload: {
      warehouseId: number;
      items?: { productId: number; qty: number }[];
      returnAll?: boolean;
      supervisorPassword: string;
      clientTxId?: string;
    },
  ): Promise<{
    ok: boolean;
    docNo: string;
    returnedItems: number;
    duplicate?: boolean;
    batchWarnings?: { productId: number; productName: string; qty: number; batchMovedQty: number }[];
  }> => {
    return http(`/api/van-sales/admin/vehicle-stock/${repId}/return`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // INV-VAN-PAYMENT-REVERSAL-AUDIT: reversals page + supervisor
  // payment reversal (password + mandatory reason server-side).
  getReversals: async (filters: {
    type?: string;
    from?: string;
    to?: string;
    rep?: string;
    customer?: string;
    actor?: string;
  }): Promise<{ items: VanReversalItem[]; collections: VanReversibleCollection[]; invoices?: VanDiscountableInvoice[]; monthlyCounts?: { repName: string; count: number }[] }> => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value) params.set(key, value);
    }
    const qs = params.toString();
    return http(`/api/van-sales/admin/reversals${qs ? `?${qs}` : ''}`);
  },

  reverseFieldCollection: async (
    id: number,
    payload: { supervisorPassword: string; reason: string },
  ): Promise<{ ok: boolean; receiptNo: string; amount: number; newBalance: number }> => {
    return http(`/api/van-sales/admin/collections/${id}/reverse`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  reclassifyFieldCollectionChannel: async (
    id: number,
    payload: {
      newChannel: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';
      reason: string;
      transferReference?: string;
      supervisorPassword?: string;
    },
  ): Promise<{ ok: boolean; paymentId: number; oldChannel: string; newChannel: string; amount: number; journalEntryId: number | null }> => {
    return http(`/api/van-sales/admin/collections/${id}/reclassify-channel`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  reclassifyFieldSaleChannel: async (
    id: number,
    payload: {
      newChannel: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';
      reason: string;
      transferReference?: string;
      supervisorPassword?: string;
    },
  ): Promise<{ ok: boolean; saleId: number; docNo: string; oldChannel: string; newChannel: string; amount: number; journalEntryId: number | null }> => {
    return http(`/api/van-sales/admin/invoices/${id}/reclassify-channel`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // INV-VAN-LATE-DISCOUNT-ADJUSTMENT: supervisor grants the missed
  // discount on a posted open-trip invoice; invoice never edited.
  grantLateDiscount: async (
    id: number,
    payload: { amount: number; supervisorPassword: string; reason: string; clientTxId?: string },
  ): Promise<{ ok: boolean; id: number; docNo: string; amount: number; cashAmount: number; creditAmount: number; remaining: number }> => {
    return http(`/api/van-sales/admin/invoices/${id}/late-discount`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  deleteRequisition: async (id: number): Promise<{ ok: boolean; requisitionId: number; docNo: string }> => {
    return http(`/api/van-sales/admin/requisitions/${id}`, {
      method: 'DELETE',
    });
  },
};
