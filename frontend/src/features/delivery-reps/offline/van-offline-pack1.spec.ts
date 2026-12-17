import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import { vanSalesApi } from '../api/van-sales.api';
import {
  buildVanCollectionSyncPayload,
  buildVanFieldReturnSyncPayload,
  buildVanLoadRequisitionSyncPayload,
} from './van-offline-serializers';
import { STORE_OUTBOX, openVanOfflineDb } from './van-offline-outbox';
import { vanOfflineDb } from './van-sales-offline.db';
import { vanSyncEngine } from './van-sync.engine';

/** In-memory IndexedDB shim (same discipline as van-sync.engine.spec.ts). */
function createMemoryIndexedDb() {
  const stores = new Map<string, { keyPath: string; rows: Map<any, any> }>();
  const makeRequest = <T>(executor: () => T) => {
    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };
  const db: any = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string, opts: { keyPath: string }) => {
      stores.set(name, { keyPath: opts.keyPath, rows: new Map() });
      return { createIndex: () => {} };
    },
    close: () => {},
    transaction: (_names: string[]) => {
      const tx: any = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pendingOps = 0;
      let finished = false;
      const scheduleComplete = () => {
        if (finished) return;
        queueMicrotask(() => {
          if (!finished && pendingOps === 0) {
            finished = true;
            tx.oncomplete?.({ target: tx });
          }
        });
      };
      tx.objectStore = (name: string) => {
        const store = stores.get(name);
        if (!store) throw new Error(`Missing object store: ${name}`);
        const runOp = <T>(fn: () => T) => {
          pendingOps++;
          return makeRequest(() => {
            try {
              return fn();
            } finally {
              pendingOps--;
              scheduleComplete();
            }
          });
        };
        return {
          put: (value: any) =>
            runOp(() => {
              const cloned = JSON.parse(JSON.stringify(value));
              store.rows.set(cloned[store.keyPath], cloned);
              return cloned[store.keyPath];
            }),
          get: (key: any) =>
            runOp(() => {
              const found = store.rows.get(key);
              return found ? JSON.parse(JSON.stringify(found)) : undefined;
            }),
          getAll: () =>
            runOp(() => Array.from(store.rows.values()).map((row) => JSON.parse(JSON.stringify(row)))),
          clear: () =>
            runOp(() => {
              store.rows.clear();
            }),
        };
      };
      scheduleComplete();
      return tx;
    },
  };
  return {
    open: () => {
      const req: any = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        if (stores.size === 0) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

function setDriverSession(tenantId: string, repId: number) {
  localStorage.setItem('zs_driver_portal_token', `tok-${tenantId}-${repId}`);
  localStorage.setItem(
    'zs_driver_portal_rep',
    JSON.stringify({ id: repId, tenantId, name: 'مندوب', isVanRep: true }),
  );
}

const FORBIDDEN = [
  'customerName',
  'docNo',
  'note',
  'returnDocNo',
  'totalAmount',
  'repId',
  'repName',
  'vehiclePlate',
];

describe('Van offline Pack 1 (P0-01/02/03, P1-49/50/55)', () => {
  const originalIndexedDb = window.indexedDB;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useAuthStore.setState({ tenant: null, user: null } as any);
    vanOfflineDb.__resetDbForTests();
    vi.spyOn(vanSalesApi, 'reportOfflineQuarantine').mockResolvedValue({
      ok: true,
      notified: true,
      deduplicated: false,
    });
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createMemoryIndexedDb(),
    });
  });

  afterEach(() => {
    vanOfflineDb.__resetDbForTests();
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      writable: true,
      value: originalIndexedDb,
    });
  });

  it('collection serializer emits only RecordCollectionDto fields + stable clientTxId', () => {
    const dirty = {
      tripId: 7,
      customerId: 3,
      customerName: 'عميل',
      amount: 250,
      docNo: 'COL-OFF-1',
      note: 'ملحوظة قديمة',
      paymentMethod: 'instapay',
      transferReference: 'REF-1',
      gpsLat: 30.1,
      gpsLng: 31.2,
      offlineCreatedAt: '2026-12-17T10:00:00.000Z',
      totalAmount: 999,
      repId: 10,
    };
    const first = buildVanCollectionSyncPayload(dirty, 'tx-col-1');
    const retry = buildVanCollectionSyncPayload(first, 'tx-OTHER');
    for (const key of FORBIDDEN) expect(key in first, key).toBe(false);
    expect(first).toEqual({
      tripId: 7,
      customerId: 3,
      amount: 250,
      paymentMethod: 'instapay',
      transferReference: 'REF-1',
      notes: 'ملحوظة قديمة',
      gpsLat: 30.1,
      gpsLng: 31.2,
      clientTxId: 'tx-col-1',
      offlineCreatedAt: '2026-12-17T10:00:00.000Z',
    });
    // Stable across retries: the persisted id wins, never regenerated.
    expect(retry.clientTxId).toBe('tx-col-1');
  });

  it('field-return serializer emits only SubmitFieldReturnDto fields + stable clientTxId', () => {
    const dirty = {
      tripId: 7,
      customerId: 3,
      customerName: 'عميل',
      saleId: 42,
      returnReason: 'damaged',
      refundMethod: 'credit',
      returnDocNo: 'VR-OFF-1',
      totalAmount: 120,
      notes: 'تالف',
      offlineCreatedAt: '2026-12-17T10:00:00.000Z',
      items: [
        { productId: 5, qty: 2, unitPrice: 60, saleItemId: 9, productName: 'صنف', totalAmount: 120 },
      ],
    };
    const first = buildVanFieldReturnSyncPayload(dirty, 'tx-ret-1');
    const retry = buildVanFieldReturnSyncPayload(first, 'tx-OTHER');
    for (const key of FORBIDDEN) expect(key in first, key).toBe(false);
    expect(first).toEqual({
      tripId: 7,
      customerId: 3,
      saleId: 42,
      items: [{ productId: 5, qty: 2, unitPrice: 60, saleItemId: 9 }],
      returnReason: 'damaged',
      refundMethod: 'credit',
      notes: 'تالف',
      offlineCreatedAt: '2026-12-17T10:00:00.000Z',
      clientTxId: 'tx-ret-1',
    });
    expect(retry.clientTxId).toBe('tx-ret-1');
  });

  it('load-requisition serializer emits only SubmitLoadRequisitionDto fields + stable clientTxId', () => {
    const dirty = {
      repId: 10,
      repName: 'مندوب',
      vehiclePlate: 'أ ب ج 123',
      docNo: 'REQ-OFF-1',
      sourceWarehouseId: 4,
      notes: 'تحميل صباحي',
      offlineCreatedAt: '2026-12-17T10:00:00.000Z',
      items: [
        {
          productId: 5,
          qty: 12,
          sourceWarehouseId: 4,
          sourceWarehouseName: 'مخزن حقيقي',
          unitName: 'كرتونة',
          cartons: 1,
          cartonMultiplier: 12,
          productName: 'صنف',
        },
      ],
    };
    const first = buildVanLoadRequisitionSyncPayload(dirty, 'tx-req-1');
    const retry = buildVanLoadRequisitionSyncPayload(first, 'tx-OTHER');
    for (const key of FORBIDDEN) expect(key in first, key).toBe(false);
    expect('offlineCreatedAt' in first).toBe(false);
    expect(first).toEqual({
      items: [
        {
          productId: 5,
          qty: 12,
          sourceWarehouseId: 4,
          sourceWarehouseName: 'مخزن حقيقي',
          unitName: 'كرتونة',
          cartons: 1,
          cartonMultiplier: 12,
        },
      ],
      sourceWarehouseId: 4,
      notes: 'تحميل صباحي',
      clientTxId: 'tx-req-1',
    });
    expect(retry.clientTxId).toBe('tx-req-1');
  });

  it('syncs in createdAt order (sale before its collection) and quarantines unknown types', async () => {
    setDriverSession('tenant-alpha', 10);
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const store = tx.objectStore(STORE_OUTBOX);
    const base = {
      status: 'pending',
      attempts: 0,
      tenantId: 'tenant-alpha',
      repId: 10,
      scopeKey: 'tenant-alpha::rep-10',
    };
    // Inserted out of order on purpose: collection first, unknown, then sale.
    store.put({
      ...base,
      clientTxId: 'tx-col-late',
      type: 'collection',
      docNo: 'COL-OFF-2',
      payload: { tripId: 7, customerId: 3, customerName: 'عميل', amount: 100, docNo: 'COL-OFF-2', note: 'x' },
      createdAt: '2026-12-17T11:00:00.000Z',
    });
    store.put({
      ...base,
      clientTxId: 'tx-unknown',
      type: 'mystery_op',
      docNo: 'UNK-1',
      payload: {},
      createdAt: '2026-12-17T09:00:00.000Z',
    });
    store.put({
      ...base,
      clientTxId: 'tx-sale-early',
      type: 'sale',
      docNo: 'VAN-OFF-1',
      payload: {
        tripId: 7,
        customerId: 3,
        paymentMethod: 'credit',
        clientTxId: 'tx-sale-early',
        items: [{ productId: 5, qty: 1, unitPrice: 100 }],
      },
      createdAt: '2026-12-17T10:00:00.000Z',
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    expect((await vanOfflineDb.getPendingOutbox()).map((i) => i.clientTxId)).toEqual([
      'tx-unknown',
      'tx-sale-early',
      'tx-col-late',
    ]);

    const calls: string[] = [];
    vi.spyOn(vanSalesApi, 'executeSale').mockImplementation(async () => {
      calls.push('sale');
      return { ok: true, saleId: 1, docNo: 'VAN-1' } as any;
    });
    const collectionSpy = vi
      .spyOn(vanSalesApi, 'recordCollection')
      .mockImplementation(async () => {
        calls.push('collection');
        return { ok: true, receiptNo: 'COL-1' } as any;
      });

    const res = await vanSyncEngine.syncAll();
    expect(calls).toEqual(['sale', 'collection']);
    expect(res.syncedCount).toBe(2);
    expect(res.quarantinedCount).toBe(1);
    expect(res.remainingQuarantinedCount).toBe(1);
    expect(res.fullySynced).toBe(false);
    expect(res.errors.join(' ')).toMatch(/Unknown offline operation type "mystery_op"/);

    // Collection was sent allowlisted with the persisted outbox clientTxId.
    const sent = collectionSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.clientTxId).toBe('tx-col-late');
    expect('customerName' in sent).toBe(false);
    expect('docNo' in sent).toBe(false);
    expect('note' in sent).toBe(false);

    const failed = await vanOfflineDb.getFailedOutbox();
    expect(failed).toHaveLength(1);
    expect(failed[0].quarantineReason).toBe('unknown_operation_type');
    expect(await vanOfflineDb.getQueueStatus()).toEqual({
      pendingCount: 0,
      quarantinedCount: 1,
      fullySynced: false,
    });

    // A later pass with nothing pending still never reports fully synced.
    const again = await vanSyncEngine.syncAll();
    expect(again.totalPending).toBe(0);
    expect(again.fullySynced).toBe(false);
    expect(again.remainingQuarantinedCount).toBe(1);
  });

  it('catalog is bound to tenant+rep, empty stays empty, no invented warehouse #1', async () => {
    setDriverSession('tenant-alpha', 10);
    expect(await vanOfflineDb.getRequisitionCatalog()).toEqual({ warehouses: [], products: [] });

    await vanOfflineDb.saveRequisitionCatalog(
      [{ id: 4, name: 'مخزن ألفا', code: 'WH-A', locationType: 'main' } as any],
      [],
    );
    expect((await vanOfflineDb.getRequisitionCatalog()).warehouses.map((w) => w.id)).toEqual([4]);

    // Another tenant, then same tenant another rep: stale catalog not used.
    setDriverSession('tenant-beta', 20);
    expect(await vanOfflineDb.getRequisitionCatalog()).toEqual({ warehouses: [], products: [] });
    setDriverSession('tenant-alpha', 99);
    expect(await vanOfflineDb.getRequisitionCatalog()).toEqual({ warehouses: [], products: [] });

    // Saving an empty catalog overwrites the stale one for the owner too.
    setDriverSession('tenant-alpha', 10);
    await vanOfflineDb.saveRequisitionCatalog([], []);
    const empty = await vanOfflineDb.getRequisitionCatalog();
    expect(empty).toEqual({ warehouses: [], products: [] });
    expect(empty.warehouses.some((w) => w.id === 1)).toBe(false);
  });

  it('offline requisition without a real source warehouse is blocked; with one it persists clientTxId', async () => {
    setDriverSession('tenant-alpha', 10);
    await expect(
      vanOfflineDb.recordOfflineRequisition({ items: [{ productId: 5, qty: 1 }] }),
    ).rejects.toThrow(/مخزن مصدر حقيقي/);
    // Empty catalog: even a carried id (stale/invented #1) is blocked.
    await expect(
      vanOfflineDb.recordOfflineRequisition({
        sourceWarehouseId: 1,
        items: [{ productId: 5, qty: 1, sourceWarehouseId: 1 }],
      }),
    ).rejects.toThrow(/مخزن مصدر حقيقي/);
    expect(await vanOfflineDb.getPendingCount()).toBe(0);

    await vanOfflineDb.saveRequisitionCatalog(
      [{ id: 4, name: 'مخزن ألفا', code: 'WH-A', locationType: 'main' } as any],
      [],
    );
    // Warehouse outside this rep catalog (e.g. the old invented #1) is blocked.
    await expect(
      vanOfflineDb.recordOfflineRequisition({
        sourceWarehouseId: 1,
        items: [{ productId: 5, qty: 1 }],
      }),
    ).rejects.toThrow(/غير موجود في كتالوج/);

    const created = await vanOfflineDb.recordOfflineRequisition({
      repId: 10,
      repName: 'مندوب',
      vehiclePlate: 'أ ب ج 123',
      sourceWarehouseId: 4,
      items: [{ productId: 5, qty: 2, sourceWarehouseId: 4 }],
    });
    expect(created.ok).toBe(true);
    const pending = await vanOfflineDb.getPendingOutbox();
    expect(pending).toHaveLength(1);
    expect(pending[0].payload.clientTxId).toBe(pending[0].clientTxId);
    for (const key of FORBIDDEN) expect(key in pending[0].payload, key).toBe(false);
  });

  it('offline sale exceeding known van stock is blocked, duplicate lines aggregated', async () => {
    setDriverSession('tenant-alpha', 10);
    await vanOfflineDb.saveSnapshot({
      hasActiveTrip: true,
      trip: { id: 7, salesAmount: 0, cashCollected: 0, creditSales: 0 },
      sales: [],
      recentSales: [],
      inventory: [{ productId: 5, productName: 'صنف', qty: 5, retailPrice: 10 }],
      customers: [],
    } as any);

    // Each line fits (3 <= 5) but together they oversell (6 > 5).
    await expect(
      vanOfflineDb.recordOfflineSale({
        tripId: 7,
        customerId: 3,
        items: [
          { productId: 5, qty: 3, unitPrice: 10 },
          { productId: 5, qty: 3, unitPrice: 10 },
        ],
        paymentMethod: 'cash',
      }),
    ).rejects.toThrow(/أكبر من المتاح في السيارة/);
    expect(await vanOfflineDb.getPendingCount()).toBe(0);

    // Exactly the available stock across duplicate lines still sells.
    const ok = await vanOfflineDb.recordOfflineSale({
      tripId: 7,
      customerId: 3,
      items: [
        { productId: 5, qty: 3, unitPrice: 10 },
        { productId: 5, qty: 2, unitPrice: 10 },
      ],
      paymentMethod: 'cash',
    });
    expect(ok.total).toBe(50);
    expect(ok.stockWarning).toBeUndefined();
    expect(await vanOfflineDb.getPendingCount()).toBe(1);
    const snapshot = await vanOfflineDb.getOfflineActiveTrip();
    expect(snapshot?.inventory.find((i) => i.productId === 5)?.qty).toBe(0);

    // Snapshot loaded: a product absent from it has stock 0, blocked.
    await expect(
      vanOfflineDb.recordOfflineSale({
        tripId: 7,
        customerId: 3,
        items: [{ productId: 999, qty: 1, unitPrice: 10 }],
        paymentMethod: 'cash',
      }),
    ).rejects.toThrow(/أكبر من المتاح في السيارة \(0\)/);
    expect(await vanOfflineDb.getPendingCount()).toBe(1);
  });

  it('offline sale with no stock snapshot at all is allowed with a server-verify warning', async () => {
    // Fresh rep scope: no snapshot was ever saved for this rep, unlike
    // rep 10 above whose loaded snapshot persists across cases.
    setDriverSession('tenant-alpha', 11);
    const ok = await vanOfflineDb.recordOfflineSale({
      tripId: 7,
      customerId: 3,
      items: [{ productId: 999, qty: 2, unitPrice: 10 }],
      paymentMethod: 'cash',
    });
    expect(ok.total).toBe(20);
    expect(ok.stockWarning).toMatch(/لم تُحمَّل لقطة مخزون السيارة/);
    expect(ok.stockWarning).toMatch(/التحقق على السيرفر/);
    expect(await vanOfflineDb.getPendingCount()).toBe(1);
  });
});
