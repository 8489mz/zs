import type { VanActiveTripResponse, VanStockItem, DriverWarehouse, DriverAvailableProduct } from '../api/van-sales.api';
import type { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import type { MoneyDigits } from '@/shared/utils/money';
import {
  buildVanExecuteSaleSyncPayload,
  computeVanSaleTotals,
  type VanOfflinePaymentMethod,
} from '../utils/van-money.utils';
import {
  type VanOfflineScope,
  buildVanOfflineScope,
  resolveActiveVanOfflineScope,
  scopedMetaKey,
} from './van-offline-scope';
import {
  STORE_CUSTOMERS,
  STORE_INVENTORY,
  STORE_META,
  STORE_OUTBOX,
  type OfflineOutboxItem,
  type RecordSyncFailureOptions,
  type RecordSyncFailureResult,
  getLegacyUnscopedOutboxItems,
  getScopedFailedOutbox,
  getScopedPendingOutbox,
  markOutboxItemSynced,
  openVanOfflineDb as openDb,
  recordOutboxSyncFailure,
  resetVanOfflineDbHandle,
  retryScopedFailedOutboxItem,
} from './van-offline-outbox';
import {
  aggregateVanSaleBaseQty,
  buildVanCollectionSyncPayload,
  buildVanFieldReturnSyncPayload,
  buildVanLoadRequisitionSyncPayload,
  findVanOfflineOversell,
  generateVanClientTxId as generateClientTxId,
  vanOfflineTodayYYMMDD as getTodayYYMMDD,
} from './van-offline-serializers';

export type { OfflineOutboxItem, RecordSyncFailureOptions, RecordSyncFailureResult };

function requireActiveScope(explicit?: Partial<VanOfflineScope> | null): VanOfflineScope {
  const scope = resolveActiveVanOfflineScope(explicit);
  if (!scope) {
    throw new Error('Cannot access van offline storage without an active tenant session');
  }
  return scope;
}

export const vanOfflineDb = {
  /**
   * Resets cached IndexedDB handle for isolated unit tests.
   */
  __resetDbForTests: () => {
    resetVanOfflineDbHandle();
  },

  /**
   * Save morning/online snapshot of active trip, inventory, and customers,
   * strictly isolated per tenant+account scope.
   */
  saveSnapshot: async (data: VanActiveTripResponse, session?: { token: string; rep: DriverPortalUser } | null): Promise<void> => {
    try {
      const scope = session?.rep
        ? buildVanOfflineScope({ tenantId: session.rep.tenantId, repId: session.rep.id })
        : resolveActiveVanOfflineScope();
      if (!scope) return;

      const db = await openDb();
      // Check if active scope changed so inventory/customer caches never bleed across tenants
      const checkTx = db.transaction([STORE_META], 'readonly');
      const lastScopeReq = checkTx.objectStore(STORE_META).get('last_active_scope_key');
      await new Promise<void>((resolve, reject) => {
        checkTx.oncomplete = () => resolve();
        checkTx.onerror = () => reject(checkTx.error);
      });
      const prevScopeKey = lastScopeReq.result?.value as string | undefined;

      const tx = db.transaction([STORE_META, STORE_INVENTORY, STORE_CUSTOMERS], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      const invStore = tx.objectStore(STORE_INVENTORY);
      const custStore = tx.objectStore(STORE_CUSTOMERS);

      if (prevScopeKey && prevScopeKey !== scope.scopeKey) {
        invStore.clear();
        custStore.clear();
      }

      const nowIso = new Date().toISOString();
      metaStore.put({ key: 'last_active_scope_key', value: scope.scopeKey, updatedAt: nowIso });
      metaStore.put({ key: scopedMetaKey('active_trip_snapshot', scope), value: data, scopeKey: scope.scopeKey, updatedAt: nowIso });
      if (session) {
        metaStore.put({ key: scopedMetaKey('offline_session', scope), value: session, scopeKey: scope.scopeKey, updatedAt: nowIso });
      }

      // Populate inventory
      if (Array.isArray(data.inventory)) {
        for (const item of data.inventory) {
          invStore.put(item);
        }
      }

      // Populate customers
      if (Array.isArray(data.customers)) {
        for (const cust of data.customers) {
          custStore.put(cust);
        }
      }

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('[VanOfflineDB] Failed to save snapshot:', err);
    }
  },

  /**
   * Retrieve active trip when offline, hydrating latest local inventory & customers
   * strictly for the currently authenticated tenant scope.
   */
  getOfflineActiveTrip: async (explicitScope?: Partial<VanOfflineScope> | null): Promise<VanActiveTripResponse | null> => {
    try {
      const scope = resolveActiveVanOfflineScope(explicitScope);
      if (!scope) return null;

      const db = await openDb();
      const tx = db.transaction([STORE_META, STORE_INVENTORY, STORE_CUSTOMERS], 'readonly');
      const metaStore = tx.objectStore(STORE_META);
      const invStore = tx.objectStore(STORE_INVENTORY);
      const custStore = tx.objectStore(STORE_CUSTOMERS);

      const scopedSnapReq = metaStore.get(scopedMetaKey('active_trip_snapshot', scope));
      const lastScopeReq = metaStore.get('last_active_scope_key');
      const legacySnapReq = metaStore.get('active_trip_snapshot');
      const legacySessionReq = metaStore.get('offline_session');
      const invReq = invStore.getAll();
      const custReq = custStore.getAll();

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      let snapshot = scopedSnapReq.result?.value as VanActiveTripResponse | undefined;
      let canUseSharedStores = lastScopeReq.result?.value === scope.scopeKey;

      if (!snapshot && legacySnapReq.result?.value) {
        const legacyRep = legacySessionReq.result?.value?.rep as DriverPortalUser | undefined;
        const legacyOwned =
          legacyRep?.tenantId === scope.tenantId &&
          (scope.repId == null || Number(legacyRep.id) === scope.repId);
        if (legacyOwned) {
          snapshot = legacySnapReq.result.value as VanActiveTripResponse;
          canUseSharedStores = !lastScopeReq.result?.value || lastScopeReq.result.value === scope.scopeKey;
        }
      }

      if (!snapshot) return null;

      const localInventory = canUseSharedStores ? ((invReq.result || []) as VanStockItem[]) : [];
      const localCustomers = canUseSharedStores ? (custReq.result || []) : [];

      return {
        ...snapshot,
        inventory: localInventory.length > 0 ? localInventory : snapshot.inventory,
        customers: localCustomers.length > 0 ? localCustomers : snapshot.customers,
      };
    } catch (err) {
      console.warn('[VanOfflineDB] Failed to get offline active trip:', err);
      return null;
    }
  },

  /**
   * Save session credentials for offline auto-login or PIN unlock.
   */
  saveOfflineSession: async (session: { token: string; rep: DriverPortalUser }, phone?: string, pin?: string): Promise<void> => {
    try {
      const db = await openDb();
      const tx = db.transaction([STORE_META], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      metaStore.put({
        key: 'offline_session',
        value: session,
        phone: phone || session.rep?.phone,
        pin: pin || '',
        updatedAt: new Date().toISOString(),
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('[VanOfflineDB] Failed to save offline session:', err);
    }
  },

  /**
   * Check if offline session exists for fast offline startup.
   */
  getOfflineSession: async (): Promise<{ token: string; rep: DriverPortalUser } | null> => {
    try {
      const db = await openDb();
      const tx = db.transaction([STORE_META], 'readonly');
      const metaStore = tx.objectStore(STORE_META);
      const req = metaStore.get('offline_session');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return req.result?.value || null;
    } catch {
      return null;
    }
  },

  /**
   * Save itinerary list for offline browsing in VanItineraryTab.
   */
  saveItinerary: async (itinerary: any[], explicitScope?: Partial<VanOfflineScope> | null): Promise<void> => {
    try {
      const scope = resolveActiveVanOfflineScope(explicitScope);
      if (!scope) return;
      const db = await openDb();
      const tx = db.transaction([STORE_META], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      metaStore.put({
        key: scopedMetaKey('itinerary_cache', scope),
        value: itinerary,
        scopeKey: scope.scopeKey,
        updatedAt: new Date().toISOString(),
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('[VanOfflineDB] Failed to save itinerary:', err);
    }
  },

  /**
   * Retrieve cached itinerary list when offline, scoped to active tenant.
   */
  getItinerary: async (explicitScope?: Partial<VanOfflineScope> | null): Promise<any[]> => {
    try {
      const scope = resolveActiveVanOfflineScope(explicitScope);
      if (!scope) return [];
      const db = await openDb();
      const tx = db.transaction([STORE_META], 'readonly');
      const metaStore = tx.objectStore(STORE_META);
      const req = metaStore.get(scopedMetaKey('itinerary_cache', scope));
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return req.result?.value || [];
    } catch {
      return [];
    }
  },

  /**
   * Record a sale made offline:
   * 1. Decrements local van inventory in IndexedDB.
   * 2. Updates customer balance if credit sale.
   * 3. Queues transaction in Outbox.
   * 4. Updates cached trip totals.
   */
  recordOfflineSale: async (params: {
    tripId: number;
    clientTxId?: string;
    customerId?: number | null;
    customerName?: string;
    customerPhone?: string;
    items: Array<{
      productId: number;
      qty: number;
      unitPrice: number;
      originalPrice?: number;
      unitId?: number;
      unitName?: string;
      unitMultiplier?: number;
      isBonus?: boolean;
      bonusReason?: string;
      productName?: string;
      lineDiscount?: number;
    }>;
    paymentMethod: VanOfflinePaymentMethod;
    paidAmount?: number;
    cashDiscountAmount?: number;
    systemCashDiscountPercent?: number;
    subtotal?: number;
    discount?: number;
    taxRate?: number;
    bookDigits?: MoneyDigits;
    notes?: string;
    gpsLat?: number;
    gpsLng?: number;
    deliveryGpsLat?: number;
    deliveryGpsLng?: number;
    // INV-VAN-OFFLINE-TIMESTAMPS: why no GPS fix was captured at
    // submit time ('timeout' | 'denied' | 'unavailable'). Travels
    // with the offline record so the synced sale carries it.
    gpsMissingReason?: string;
    deliveryProofPhoto?: string;
    cartonsCount?: number;
    packagingBreakdown?: { cartonsCount?: number; piecesCount?: number; itemsCount?: number };
    supervisorOverridePin?: string;
    supervisorOverrideReason?: string;
    transferReference?: string;
    transferReceiptUrl?: string;
    recipientName?: string;
    recipientPhone?: string;
    recipientRole?: string;
    recipientSignature?: string;
  }): Promise<{
    docNo: string;
    clientTxId: string;
    total: number;
    subtotal: number;
    discount: number;
    taxAmount: number;
    paidAmount: number;
    cashPaid: number;
    creditAmount: number;
    stockWarning?: string;
  }> => {
    const scope = requireActiveScope();
    const db = await openDb();
    const tx = db.transaction([STORE_META, STORE_INVENTORY], 'readonly');
    const metaStore = tx.objectStore(STORE_META);
    const invReq = tx.objectStore(STORE_INVENTORY).getAll();

    const clientTxId = params.clientTxId || generateClientTxId();
    const dateStr = getTodayYYMMDD();
    // INV-VAN-OFFLINE-TIMESTAMPS: ONE instant for the whole record —
    // the outbox createdAt AND the payload's offlineCreatedAt are
    // the same value, so the synced sale is booked at the instant
    // the rep actually made it.
    const createdAt = new Date().toISOString();

    const seqKey = scopedMetaKey('offline_sale_seq', scope);
    const snapKey = scopedMetaKey('active_trip_snapshot', scope);
    const seqReq = metaStore.get(seqKey);
    const snapReq = metaStore.get(snapKey);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // P1-55 + owner decision 2026-12-17: duplicate lines aggregate
    // per product. If this trip's stock snapshot was loaded on the
    // device, a product absent from it has stock 0 and overselling
    // is blocked, never silently clamped. Only when the snapshot
    // itself was never loaded is the sale allowed, with a warning
    // that the server verifies the balance on sync.
    const loadedSnapshot = snapReq.result?.value as VanActiveTripResponse | undefined;
    const snapshotLoaded = Boolean(
      loadedSnapshot &&
        Array.isArray(loadedSnapshot.inventory) &&
        (loadedSnapshot.trip?.id == null || Number(loadedSnapshot.trip.id) === Number(params.tripId)),
    );
    const stockWarning = snapshotLoaded
      ? undefined
      : 'لم تُحمَّل لقطة مخزون السيارة على الجهاز — تم تسجيل البيع دون التحقق من الرصيد، وسيتم التحقق على السيرفر عند المزامنة';
    const stockByProductId = new Map<number, number>(
      ((invReq.result || []) as VanStockItem[]).map((row) => [
        Number(row.productId),
        Number(row.qty || 0),
      ]),
    );
    const oversell = findVanOfflineOversell(params.items, stockByProductId, snapshotLoaded);
    if (oversell) {
      throw new Error(
        `الكمية المطلوبة من الصنف ${oversell.productId} (${oversell.requested}) أكبر من المتاح في السيارة (${oversell.available}) — لا يمكن إتمام البيع دون اتصال`,
      );
    }

    const currentSeq = Number(seqReq.result?.value || 0) + 1;
    const docNo = `VAN-${dateStr}-OFF-${String(currentSeq).padStart(4, '0')}`;

    // Canonical totals at tenant book digits (bonus zeroing, per-line discounts,
    // invoice-level cashDiscountAmount, system cash discount, optional tax, and
    // payment-method-specific cash/credit split matching execute-field-sale-internal.ts).
    const computed = computeVanSaleTotals({
      items: params.items,
      paymentMethod: params.paymentMethod,
      paidAmount: params.paidAmount,
      cashDiscountAmount: params.cashDiscountAmount,
      systemCashDiscountPercent: params.systemCashDiscountPercent,
      taxRate: params.taxRate,
      bookDigits: params.bookDigits,
    });
    const { subtotal, discount, taxAmount, total, paidAmount, cashPaid, creditAmount } = computed;

    // Reopen transaction for mutations
    const tx2 = db.transaction([STORE_META, STORE_INVENTORY, STORE_CUSTOMERS, STORE_OUTBOX], 'readwrite');
    const metaStore2 = tx2.objectStore(STORE_META);
    const invStore2 = tx2.objectStore(STORE_INVENTORY);
    const custStore2 = tx2.objectStore(STORE_CUSTOMERS);
    const outboxStore2 = tx2.objectStore(STORE_OUTBOX);

    metaStore2.put({ key: seqKey, value: currentSeq });

    // Decrement local inventory once per product, duplicate lines aggregated
    // (respecting sale unit multiplier for cartons/packs; oversell blocked above)
    for (const [productId, baseQty] of aggregateVanSaleBaseQty(params.items)) {
      const getReq = invStore2.get(productId);
      getReq.onsuccess = () => {
        const existing = getReq.result as VanStockItem | undefined;
        if (existing) {
          const newQty = Math.max(0, Number(existing.qty || 0) - baseQty);
          invStore2.put({ ...existing, qty: newQty });
        }
      };
    }

    // Update customer debt if credit sale
    if (params.customerId && creditAmount > 0) {
      const custGetReq = custStore2.get(params.customerId);
      custGetReq.onsuccess = () => {
        const cust = custGetReq.result;
        if (cust) {
          const newBal = Number(cust.balance || 0) + creditAmount;
          custStore2.put({ ...cust, balance: newBal });
        }
      };
    }

    // Update trip totals in snapshot (card/instapay settle to bank, not rep cashCollected)
    const snapshot = snapReq.result?.value as VanActiveTripResponse | undefined;
    if (snapshot?.trip) {
      const updatedTrip = {
        ...snapshot.trip,
        salesAmount: Number(snapshot.trip.salesAmount || 0) + total,
        cashCollected: Number(snapshot.trip.cashCollected || 0) + cashPaid,
        creditSales: Number(snapshot.trip.creditSales || 0) + creditAmount,
      };

      const newSaleEntry = {
        id: -Date.now(), // temporary negative id
        docNo,
        total,
        paymentMethod: params.paymentMethod,
        createdAt: new Date().toISOString(),
        customerName: params.customerName || 'عميل نقدي سريع',
      };

      const updatedSales = [newSaleEntry, ...(snapshot.sales || [])];
      metaStore2.put({
        key: snapKey,
        value: {
          ...snapshot,
          trip: updatedTrip,
          sales: updatedSales,
          recentSales: updatedSales,
        },
      });
    }

    // Queue in Outbox (strictly stamped with active tenant scope and ExecuteSaleDto-whitelisted sync payload)
    const outboxItem: OfflineOutboxItem = {
      clientTxId,
      type: 'sale',
      docNo,
      payload: buildVanExecuteSaleSyncPayload({
        ...params,
        ...(computed.invoiceDiscount > 0 ? { cashDiscountAmount: computed.invoiceDiscount } : {}),
        subtotal,
        discount,
        clientTxId,
        // Cash sales declare pre-tax net due (INV-VAN-CASH-PAID-AMOUNT); server adds tenant tax on sync.
        paidAmount: params.paymentMethod === 'cash' ? computed.netBeforeTax : paidAmount,
        offlineCreatedAt: createdAt,
      }),
      createdAt,
      status: 'pending',
      attempts: 0,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      repId: scope.repId,
      scopeKey: scope.scopeKey,
    };
    outboxStore2.put(outboxItem);

    await new Promise<void>((resolve, reject) => {
      tx2.oncomplete = () => resolve();
      tx2.onerror = () => reject(tx2.error);
    });

    return { docNo, clientTxId, total, subtotal, discount, taxAmount, paidAmount, cashPaid, creditAmount, stockWarning };
  },

  /**
   * Record a collection receipt offline.
   */
  recordOfflineCollection: async (params: {
    tripId: number;
    customerId: number;
    customerName: string;
    amount: number;
    note?: string;
    notes?: string;
    paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';
    transferReference?: string;
    transferReceiptUrl?: string;
    supervisorOverridePin?: string;
    gpsLat?: number;
    gpsLng?: number;
  }): Promise<{ docNo: string; clientTxId: string }> => {
    const scope = requireActiveScope();
    const db = await openDb();
    const tx = db.transaction([STORE_META], 'readonly');
    const metaStore = tx.objectStore(STORE_META);

    const clientTxId = generateClientTxId();
    const dateStr = getTodayYYMMDD();
    // INV-VAN-OFFLINE-TIMESTAMPS: one instant for the record — the
    // outbox createdAt AND the payload's offlineCreatedAt.
    const createdAt = new Date().toISOString();

    const seqKey = scopedMetaKey('offline_col_seq', scope);
    const snapKey = scopedMetaKey('active_trip_snapshot', scope);
    const seqReq = metaStore.get(seqKey);
    const snapReq = metaStore.get(snapKey);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const currentSeq = Number(seqReq.result?.value || 0) + 1;
    const docNo = `COL-${dateStr}-OFF-${String(currentSeq).padStart(4, '0')}`;

    const tx2 = db.transaction([STORE_META, STORE_CUSTOMERS, STORE_OUTBOX], 'readwrite');
    const metaStore2 = tx2.objectStore(STORE_META);
    const custStore2 = tx2.objectStore(STORE_CUSTOMERS);
    const outboxStore2 = tx2.objectStore(STORE_OUTBOX);

    metaStore2.put({ key: seqKey, value: currentSeq });

    // Decrement customer debt
    const custGetReq = custStore2.get(params.customerId);
    custGetReq.onsuccess = () => {
      const cust = custGetReq.result;
      if (cust) {
        const newBal = Math.max(0, Number(cust.balance || 0) - Number(params.amount || 0));
        custStore2.put({ ...cust, balance: newBal });
      }
    };

    // Update trip totals
    const snapshot = snapReq.result?.value as VanActiveTripResponse | undefined;
    if (snapshot?.trip) {
      const updatedTrip = {
        ...snapshot.trip,
        cashCollected: Number(snapshot.trip.cashCollected || 0) + Number(params.amount || 0),
      };
      const newColEntry = {
        id: -Date.now(),
        amount: Number(params.amount || 0),
        createdAt: new Date().toISOString(),
        customerName: params.customerName,
        note: params.note,
        gpsLat: params.gpsLat,
        gpsLng: params.gpsLng,
      };
      const updatedCols = [newColEntry, ...(snapshot.collections || [])];
      metaStore2.put({
        key: snapKey,
        value: {
          ...snapshot,
          trip: updatedTrip,
          collections: updatedCols,
        },
      });
    }

    outboxStore2.put({
      clientTxId,
      type: 'collection',
      docNo,
      // P0-01: DTO allowlist only (no customerName/docNo/note); clientTxId
      // is generated once here and persisted for every retry.
      payload: buildVanCollectionSyncPayload(
        { ...params, offlineCreatedAt: createdAt },
        clientTxId,
      ),
      createdAt,
      status: 'pending',
      attempts: 0,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      repId: scope.repId,
      scopeKey: scope.scopeKey,
    });

    await new Promise<void>((resolve, reject) => {
      tx2.oncomplete = () => resolve();
      tx2.onerror = () => reject(tx2.error);
    });

    return { docNo, clientTxId };
  },

  /**
   * Record a field return offline:
   * 1. Queues transaction in Outbox.
   * 2. Increments local van inventory in IndexedDB.
   * 3. Updates cached trip returns list.
   */
  recordOfflineReturn: async (params: {
    tripId: number;
    customerId: number;
    // INV-VAN-RETURN-LINKAGE-PAYMENT-LOCK: the original invoice is
    // REQUIRED — the outbox record carries it so the sync replay
    // submits a linked return (the server refuses unlinked ones).
    saleId: number;
    returnReason: string;
    refundMethod?: 'credit' | 'cash';
    items: Array<{
      productId: number;
      qty: number;
      unitPrice: number;
      saleItemId?: number;
      unitMultiplier?: number;
      unitName?: string;
    }>;
    notes?: string;
  }): Promise<{ docNo: string; clientTxId: string; totalAmount: number }> => {
    const scope = requireActiveScope();
    const db = await openDb();
    const tx = db.transaction([STORE_META], 'readonly');
    const metaStore = tx.objectStore(STORE_META);

    const clientTxId = generateClientTxId();
    const dateStr = getTodayYYMMDD();
    // INV-VAN-OFFLINE-TIMESTAMPS: one instant for the record — the
    // outbox createdAt AND the payload's offlineCreatedAt.
    const createdAt = new Date().toISOString();

    const seqKey = scopedMetaKey('offline_ret_seq', scope);
    const snapKey = scopedMetaKey('active_trip_snapshot', scope);
    const seqReq = metaStore.get(seqKey);
    const snapReq = metaStore.get(snapKey);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const currentSeq = Number(seqReq.result?.value || 0) + 1;
    const docNo = `VR-${dateStr}-OFF-${String(currentSeq).padStart(4, '0')}`;
    const totalAmount = params.items.reduce((s, it) => s + Number(it.qty || 0) * Number(it.unitPrice || 0), 0);

    const tx2 = db.transaction([STORE_META, STORE_INVENTORY, STORE_OUTBOX], 'readwrite');
    const metaStore2 = tx2.objectStore(STORE_META);
    const invStore2 = tx2.objectStore(STORE_INVENTORY);
    const outboxStore2 = tx2.objectStore(STORE_OUTBOX);

    metaStore2.put({ key: seqKey, value: currentSeq });

    for (const item of params.items) {
      const getReq = invStore2.get(item.productId);
      getReq.onsuccess = () => {
        const existing = getReq.result as VanStockItem | undefined;
        if (existing) {
          invStore2.put({ ...existing, qty: Number(existing.qty || 0) + Number(item.qty || 0) });
        }
      };
    }

    const snapshot = snapReq.result?.value as VanActiveTripResponse | undefined;
    if (snapshot?.trip) {
      const newRetEntry = {
        id: -Date.now(),
        docNo,
        totalAmount,
        returnReason: params.returnReason,
        status: 'pending_approval' as const,
        createdAt: new Date().toISOString(),
        customerName: 'عميل مرتجع',
      };
      const updatedReturns = [newRetEntry, ...(snapshot.returns || [])];
      metaStore2.put({
        key: snapKey,
        value: {
          ...snapshot,
          returns: updatedReturns,
        },
      });
    }

    outboxStore2.put({
      clientTxId,
      type: 'return',
      docNo,
      // P0-02: DTO allowlist only (no returnDocNo/totalAmount); clientTxId
      // is generated once here and persisted for every retry.
      payload: buildVanFieldReturnSyncPayload(
        { ...params, offlineCreatedAt: createdAt },
        clientTxId,
      ),
      createdAt,
      status: 'pending',
      attempts: 0,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      repId: scope.repId,
      scopeKey: scope.scopeKey,
    });

    await new Promise<void>((resolve, reject) => {
      tx2.oncomplete = () => resolve();
      tx2.onerror = () => reject(tx2.error);
    });

    return { docNo, clientTxId, totalAmount };
  },

  getPendingOutbox: (explicitScope?: Partial<VanOfflineScope> | null): Promise<OfflineOutboxItem[]> =>
    getScopedPendingOutbox(explicitScope),

  getFailedOutbox: (explicitScope?: Partial<VanOfflineScope> | null): Promise<OfflineOutboxItem[]> =>
    getScopedFailedOutbox(explicitScope),

  getLegacyUnscopedOutbox: (): Promise<OfflineOutboxItem[]> => getLegacyUnscopedOutboxItems(),

  markSynced: (clientTxId: string, serverDocNo?: string): Promise<void> =>
    markOutboxItemSynced(clientTxId, serverDocNo),

  recordSyncFailure: (
    clientTxId: string,
    options: RecordSyncFailureOptions,
  ): Promise<RecordSyncFailureResult> => recordOutboxSyncFailure(clientTxId, options),

  markSyncFailed: async (clientTxId: string, errorMessage: string, httpStatus?: number): Promise<void> => {
    await recordOutboxSyncFailure(clientTxId, {
      errorMessage,
      httpStatus,
      nonRetryable: true,
    });
  },

  retryFailedOutboxItem: (
    clientTxId: string,
    explicitScope?: Partial<VanOfflineScope> | null,
  ): Promise<boolean> => retryScopedFailedOutboxItem(clientTxId, explicitScope),

  getPendingCount: async (explicitScope?: Partial<VanOfflineScope> | null): Promise<number> => {
    const pending = await getScopedPendingOutbox(explicitScope);
    return pending.length;
  },

  /**
   * P1-49: honest queue status — never fully synced while pending or
   * quarantined (failed/unknown-type) items remain for the active scope.
   */
  getQueueStatus: async (
    explicitScope?: Partial<VanOfflineScope> | null,
  ): Promise<{ pendingCount: number; quarantinedCount: number; fullySynced: boolean }> => {
    const [pending, failed] = await Promise.all([
      getScopedPendingOutbox(explicitScope),
      getScopedFailedOutbox(explicitScope),
    ]);
    return {
      pendingCount: pending.length,
      quarantinedCount: failed.length,
      fullySynced: pending.length === 0 && failed.length === 0,
    };
  },

  /**
   * Save warehouses and available products for load requisitions offline.
   * P1-50: bound to tenantId+repId scope; an empty catalog overwrites any
   * stale one and stays empty (no invented warehouse #1).
   */
  saveRequisitionCatalog: async (
    warehouses: DriverWarehouse[],
    products: DriverAvailableProduct[],
    explicitScope?: Partial<VanOfflineScope> | null,
  ): Promise<void> => {
    try {
      const scope = resolveActiveVanOfflineScope(explicitScope);
      if (!scope) return;
      const db = await openDb();
      const tx = db.transaction([STORE_META], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      const stamp = {
        tenantId: scope.tenantId,
        repId: scope.repId,
        scopeKey: scope.scopeKey,
        updatedAt: new Date().toISOString(),
      };
      metaStore.put({
        key: scopedMetaKey('requisition_warehouses', scope),
        value: Array.isArray(warehouses) ? warehouses : [],
        ...stamp,
      });
      metaStore.put({
        key: scopedMetaKey('requisition_products', scope),
        value: Array.isArray(products) ? products : [],
        ...stamp,
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('[VanOfflineDB] Failed to save requisition catalog:', err);
    }
  },

  /**
   * Retrieve the requisition catalog ONLY for the active tenantId+repId.
   * A stale catalog from another tenant/rep (or a legacy unscoped one) is
   * never used; an empty catalog stays empty.
   */
  getRequisitionCatalog: async (
    explicitScope?: Partial<VanOfflineScope> | null,
  ): Promise<{ warehouses: DriverWarehouse[]; products: DriverAvailableProduct[] }> => {
    try {
      const scope = resolveActiveVanOfflineScope(explicitScope);
      if (!scope) return { warehouses: [], products: [] };
      const db = await openDb();
      const tx = db.transaction([STORE_META, STORE_INVENTORY], 'readonly');
      const metaStore = tx.objectStore(STORE_META);
      const invStore = tx.objectStore(STORE_INVENTORY);

      const getRow = (key: string) =>
        new Promise<any>((resolve) => {
          const r = metaStore.get(key);
          r.onsuccess = () => resolve(r.result || null);
          r.onerror = () => resolve(null);
        });
      const ownedValue = (row: any): any[] =>
        row &&
        row.tenantId === scope.tenantId &&
        (row.repId == null || scope.repId == null || Number(row.repId) === scope.repId) &&
        Array.isArray(row.value)
          ? row.value
          : [];

      const warehouses: DriverWarehouse[] = ownedValue(
        await getRow(scopedMetaKey('requisition_warehouses', scope)),
      );
      let products: DriverAvailableProduct[] = ownedValue(
        await getRow(scopedMetaKey('requisition_products', scope)),
      );

      // Products fallback from van inventory ONLY against a real saved
      // warehouse and only when the shared inventory belongs to this scope.
      if (!products.length && warehouses.length) {
        const lastScope = (await getRow('last_active_scope_key'))?.value;
        if (lastScope === scope.scopeKey) {
          const allInv: VanStockItem[] = await new Promise((resolve) => {
            const r = invStore.getAll();
            r.onsuccess = () => resolve(r.result || []);
            r.onerror = () => resolve([]);
          });
          products = allInv.map((item) => ({
            id: item.productId,
            name: item.productName,
            barcode: item.barcode || '',
            sku: item.barcode || String(item.productId),
            retailPrice: item.retailPrice || 0,
            unit: item.unitName || 'قطعة',
            totalStock: item.qty || 0,
            warehouseStocks: [
              { warehouseId: warehouses[0].id, warehouseName: warehouses[0].name, qty: item.qty || 0 },
            ],
          }));
        }
      }

      return { warehouses, products };
    } catch (err) {
      console.warn('[VanOfflineDB] Failed to get requisition catalog:', err);
      return { warehouses: [], products: [] };
    }
  },

  /**
   * Save an offline load requisition to the outbox for subsequent auto-sync.
   */
  recordOfflineRequisition: async (payload: {
    repId?: number;
    repName?: string;
    vehiclePlate?: string;
    sourceWarehouseId?: number;
    items: Array<{
      productId: number;
      qty: number;
      sourceWarehouseId?: number;
      sourceWarehouseName?: string;
      unitName?: string;
      isWeight?: boolean;
      packingText?: string;
      cartons?: number;
      pieces?: number;
      cartonMultiplier?: number;
      packagingUnitName?: string;
    }>;
    notes?: string;
  }): Promise<{ ok: boolean; docNo: string; requisitionId: number; isOffline: boolean }> => {
    const scope = requireActiveScope();
    // P1-50: no real source warehouse, no offline requisition — the old
    // invented warehouse #1 must never receive a load request.
    const topWarehouseId = Number(payload.sourceWarehouseId || 0);
    const itemWarehouseIds = (payload.items || []).map((it) => Number(it.sourceWarehouseId || 0));
    const hasSource =
      topWarehouseId >= 1 ||
      (itemWarehouseIds.length > 0 && itemWarehouseIds.every((id) => id >= 1));
    if (!hasSource) {
      throw new Error(
        'لا يوجد مخزن مصدر حقيقي لطلب التحميل — اتصل بالإنترنت أولاً لتحميل المخازن ثم حاول مرة أخرى',
      );
    }
    const catalog = await vanOfflineDb.getRequisitionCatalog();
    if (catalog.warehouses.length === 0) {
      // Empty catalog = no verified source on this device. An id
      // carried in UI state (e.g. a stale/invented #1) is not proof.
      throw new Error(
        'لا يوجد مخزن مصدر حقيقي لطلب التحميل — اتصل بالإنترنت أولاً لتحميل المخازن ثم حاول مرة أخرى',
      );
    }
    const known = new Set(catalog.warehouses.map((w) => Number(w.id)));
    const usedIds = [topWarehouseId, ...itemWarehouseIds].filter((id) => id >= 1);
    if (usedIds.some((id) => !known.has(id))) {
      throw new Error(
        'مخزن المصدر المختار غير موجود في كتالوج هذا المندوب — حدّث البيانات بالاتصال بالإنترنت ثم حاول مرة أخرى',
      );
    }
    const db = await openDb();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const outboxStore = tx.objectStore(STORE_OUTBOX);

    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const randSeq = Math.floor(1000 + Math.random() * 9000);
    const docNo = `REQ-OFF-${yy}${mm}${dd}-${randSeq}`;
    const clientTxId = generateClientTxId();

    const outboxItem: OfflineOutboxItem = {
      clientTxId,
      type: 'load_requisition',
      docNo,
      // P0-03: DTO allowlist only (no repId/repName/vehiclePlate);
      // clientTxId generated once here and persisted for every retry.
      payload: buildVanLoadRequisitionSyncPayload(payload, clientTxId),
      createdAt: now.toISOString(),
      status: 'pending',
      attempts: 0,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      repId: scope.repId,
      scopeKey: scope.scopeKey,
    };

    outboxStore.put(outboxItem);

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    return {
      ok: true,
      docNo,
      requisitionId: -Date.now(),
      isOffline: true,
    };
  },
};
