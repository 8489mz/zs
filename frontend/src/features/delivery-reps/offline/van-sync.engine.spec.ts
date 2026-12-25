import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import { vanSalesApi } from '../api/van-sales.api';
import { vanOfflineDb } from './van-sales-offline.db';
import { STORE_META, STORE_OUTBOX, openVanOfflineDb } from './van-offline-outbox';
import { VAN_OFFLINE_MAX_ATTEMPTS } from './van-offline-scope';
import { vanSyncEngine } from './van-sync.engine';

/**
 * Lightweight in-memory IndexedDB shim so the REAL vanOfflineDb + vanSyncEngine
 * execute authentic openDb/transaction/objectStore/get/put/getAll/clear paths in jsdom.
 */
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
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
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
          const req = makeRequest(() => {
            try {
              return fn();
            } finally {
              pendingOps--;
              scheduleComplete();
            }
          });
          return req;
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
        if (stores.size === 0) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

function setDriverSession(tenantId: string, repId: number, name = 'مندوب') {
  localStorage.setItem('zs_driver_portal_token', `tok-${tenantId}-${repId}`);
  localStorage.setItem(
    'zs_driver_portal_rep',
    JSON.stringify({ id: repId, tenantId, name, isVanRep: true }),
  );
}

function clearAllSessions() {
  localStorage.clear();
  sessionStorage.clear();
  useAuthStore.setState({ tenant: null, user: null } as any);
}

describe('Live Van Sales Offline DB & Sync Engine (P0-2)', () => {
  const originalIndexedDb = window.indexedDB;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearAllSessions();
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

  it('strictly isolates offline outbox and sync replay across tenants', async () => {
    const executeSaleSpy = vi.spyOn(vanSalesApi, 'executeSale').mockResolvedValue({
      ok: true,
      saleId: 501,
      docNo: 'VAN-261209-0001',
    } as any);

    // Tenant Alpha records an offline sale
    setDriverSession('tenant-alpha', 10, 'مندوب ألفا');
    const created = await vanOfflineDb.recordOfflineSale({
      tripId: 100,
      customerId: 1,
      customerName: 'عميل ألفا',
      items: [{ productId: 5, qty: 2, unitPrice: 100 }],
      paymentMethod: 'cash',
    });
    expect(created.clientTxId).toBeTruthy();
    expect(await vanOfflineDb.getPendingCount()).toBe(1);

    // Switch to Tenant Beta on the same shared tablet
    setDriverSession('tenant-beta', 20, 'مندوب بيتا');
    expect(await vanOfflineDb.getPendingOutbox()).toHaveLength(0);
    expect(await vanOfflineDb.getPendingCount()).toBe(0);

    const betaSync = await vanSyncEngine.syncAll();
    expect(betaSync.totalPending).toBe(0);
    expect(betaSync.syncedCount).toBe(0);
    expect(executeSaleSpy).not.toHaveBeenCalled();

    // Switch back to Tenant Alpha: its pending sale is intact and syncs cleanly
    setDriverSession('tenant-alpha', 10, 'مندوب ألفا');
    expect(await vanOfflineDb.getPendingCount()).toBe(1);
    const alphaSync = await vanSyncEngine.syncAll();
    expect(alphaSync.syncedCount).toBe(1);
    expect(alphaSync.failedCount).toBe(0);
    expect(executeSaleSpy).toHaveBeenCalledTimes(1);
    expect(await vanOfflineDb.getPendingCount()).toBe(0);
  });

  it('migrates pre-upgrade unscoped outbox items ONLY for the verified owner without losing or leaking them', async () => {
    const executeSaleSpy = vi.spyOn(vanSalesApi, 'executeSale').mockResolvedValue({
      ok: true,
      saleId: 601,
      docNo: 'VAN-261209-0009',
    } as any);

    // Seed pre-upgrade unscoped outbox item + legacy session belonging to tenant-alpha (rep 10, trip 55)
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_META, STORE_OUTBOX], 'readwrite');
    tx.objectStore(STORE_META).put({
      key: 'offline_session',
      value: { token: 'old-tok', rep: { id: 10, tenantId: 'tenant-alpha', name: 'أحمد' } },
    });
    tx.objectStore(STORE_META).put({
      key: 'active_trip_snapshot',
      value: { hasActiveTrip: true, trip: { id: 55 } },
    });
    tx.objectStore(STORE_OUTBOX).put({
      clientTxId: 'legacy-tx-1',
      type: 'sale',
      docNo: 'VAN-261209-OFF-0001',
      payload: { tripId: 55, customerId: 7, items: [{ productId: 1, qty: 1, unitPrice: 50 }] },
      createdAt: '2026-12-09T09:00:00.000Z',
      status: 'pending',
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // Different tenant logs in first -> must NOT see or delete the legacy item
    setDriverSession('tenant-beta', 20);
    expect(await vanOfflineDb.getPendingOutbox()).toHaveLength(0);
    expect(await vanOfflineDb.getLegacyUnscopedOutbox()).toHaveLength(1);
    await vanSyncEngine.syncAll();
    expect(executeSaleSpy).not.toHaveBeenCalled();

    // Rightful owner logs in -> item is claimed, stamped with tenant-alpha, and synced cleanly
    setDriverSession('tenant-alpha', 10);
    const claimed = await vanOfflineDb.getPendingOutbox();
    expect(claimed).toHaveLength(1);
    expect(claimed[0].tenantId).toBe('tenant-alpha');
    expect(claimed[0].scopeKey).toBe('tenant-alpha::rep-10');
    expect(await vanOfflineDb.getLegacyUnscopedOutbox()).toHaveLength(0);

    const syncRes = await vanSyncEngine.syncAll();
    expect(syncRes.syncedCount).toBe(1);
    expect(executeSaleSpy).toHaveBeenCalledTimes(1);
  });

  it('quarantines a 422 poison pill immediately without blocking other invoices or looping infinitely', async () => {
    setDriverSession('tenant-alpha', 10);

    const badSale = await vanOfflineDb.recordOfflineSale({
      tripId: 101,
      customerId: 1,
      customerName: 'عميل مرفوض',
      items: [{ productId: 99, qty: 999, unitPrice: 10 }],
      paymentMethod: 'cash',
    });
    const goodSale = await vanOfflineDb.recordOfflineSale({
      tripId: 101,
      customerId: 2,
      customerName: 'عميل سليم',
      items: [{ productId: 10, qty: 1, unitPrice: 80 }],
      paymentMethod: 'cash',
    });

    const executeSaleSpy = vi.spyOn(vanSalesApi, 'executeSale').mockImplementation(async (payload: any) => {
      if (payload.clientTxId === badSale.clientTxId) {
        const err = new Error('Insufficient van stock for product 99') as Error & { status: number };
        err.status = 422;
        throw err;
      }
      return { ok: true, saleId: 902, docNo: 'VAN-261209-0002' } as any;
    });

    // Pass 1: badSale is quarantined (422), goodSale still succeeds in the SAME batch
    const pass1 = await vanSyncEngine.syncAll();
    expect(pass1.totalPending).toBe(2);
    expect(pass1.syncedCount).toBe(1);
    expect(pass1.failedCount).toBe(1);
    expect(pass1.quarantinedCount).toBe(1);
    expect(executeSaleSpy).toHaveBeenCalledTimes(2);

    // Pending queue is now empty; badSale sits in failed/quarantine with persisted attempts + lastError
    expect(await vanOfflineDb.getPendingOutbox()).toHaveLength(0);
    const failed = await vanOfflineDb.getFailedOutbox();
    expect(failed).toHaveLength(1);
    expect(failed[0].clientTxId).toBe(badSale.clientTxId);
    expect(failed[0].status).toBe('failed');
    expect(failed[0].attempts).toBe(1);
    expect(failed[0].httpStatus).toBe(422);
    expect(failed[0].lastError).toBe('Insufficient van stock for product 99');
    expect(failed[0].quarantineReason).toBe('non_retryable_http');

    // Pass 2: ZERO calls to executeSale (proves no infinite retry loop on 422)
    const pass2 = await vanSyncEngine.syncAll();
    expect(pass2.totalPending).toBe(0);
    expect(executeSaleSpy).toHaveBeenCalledTimes(2);

    // Explicit manual retry puts badSale back into pending with attempts reset
    expect(await vanOfflineDb.retryFailedOutboxItem(badSale.clientTxId)).toBe(true);
    const requeued = await vanOfflineDb.getPendingOutbox();
    expect(requeued).toHaveLength(1);
    expect(requeued[0].clientTxId).toBe(badSale.clientTxId);
    expect(requeued[0].attempts).toBe(0);
    expect(goodSale.clientTxId).not.toBe(badSale.clientTxId);
  });

  it('persists attempts on transient network failures and quarantines after MAX_ATTEMPTS', async () => {
    setDriverSession('tenant-alpha', 10);
    await vanOfflineDb.recordOfflineSale({
      tripId: 102,
      customerId: 3,
      customerName: 'عميل شبكة',
      items: [{ productId: 1, qty: 1, unitPrice: 25 }],
      paymentMethod: 'cash',
    });

    const executeSaleSpy = vi
      .spyOn(vanSalesApi, 'executeSale')
      .mockRejectedValue(new Error('Network timeout'));

    for (let attempt = 1; attempt < VAN_OFFLINE_MAX_ATTEMPTS; attempt++) {
      const res = await vanSyncEngine.syncAll();
      expect(res.failedCount).toBe(1);
      expect(res.quarantinedCount).toBe(0);
      const pending = await vanOfflineDb.getPendingOutbox();
      expect(pending).toHaveLength(1);
      expect(pending[0].attempts).toBe(attempt);
      expect(pending[0].lastError).toBe('Network timeout');
    }

    // Final attempt crosses MAX_ATTEMPTS -> quarantined permanently
    const finalRes = await vanSyncEngine.syncAll();
    expect(finalRes.quarantinedCount).toBe(1);
    expect(await vanOfflineDb.getPendingOutbox()).toHaveLength(0);
    const failed = await vanOfflineDb.getFailedOutbox();
    expect(failed).toHaveLength(1);
    expect(failed[0].attempts).toBe(VAN_OFFLINE_MAX_ATTEMPTS);
    expect(failed[0].quarantineReason).toBe('max_attempts_exceeded');

    // Subsequent sync makes zero API calls
    await vanSyncEngine.syncAll();
    expect(executeSaleSpy).toHaveBeenCalledTimes(VAN_OFFLINE_MAX_ATTEMPTS);
  });

  it('pauses on 401 without burning attempts or quarantining, and fails closed when logged out', async () => {
    // Fail-closed with no session
    await expect(
      vanOfflineDb.recordOfflineSale({
        tripId: 1,
        customerId: 1,
        items: [{ productId: 1, qty: 1, unitPrice: 10 }],
        paymentMethod: 'cash',
      }),
    ).rejects.toThrow(/active tenant session/i);
    expect(await vanOfflineDb.getPendingOutbox()).toHaveLength(0);

    // 401 pauses sync without quarantining
    setDriverSession('tenant-alpha', 10);
    await vanOfflineDb.recordOfflineSale({
      tripId: 103,
      customerId: 4,
      items: [{ productId: 1, qty: 1, unitPrice: 30 }],
      paymentMethod: 'cash',
    });

    const authErr = new Error('Unauthorized') as Error & { status: number };
    authErr.status = 401;
    vi.spyOn(vanSalesApi, 'executeSale').mockRejectedValueOnce(authErr);

    const res = await vanSyncEngine.syncAll();
    expect(res.failedCount).toBe(1);
    expect(res.quarantinedCount).toBe(0);
    const stillPending = await vanOfflineDb.getPendingOutbox();
    expect(stillPending).toHaveLength(1);
    expect(stillPending[0].attempts).toBe(0);
  });

  it('pauses the batch on deploy maintenance 503 without burning attempts or quarantining', async () => {
    setDriverSession('tenant-alpha', 10);
    await vanOfflineDb.recordOfflineSale({
      tripId: 104,
      customerId: 5,
      customerName: 'عميل نشر',
      items: [{ productId: 1, qty: 1, unitPrice: 40 }],
      paymentMethod: 'cash',
    });
    await vanOfflineDb.recordOfflineSale({
      tripId: 104,
      customerId: 6,
      customerName: 'عميل نشر ثان',
      items: [{ productId: 1, qty: 1, unitPrice: 60 }],
      paymentMethod: 'cash',
    });

    const maintenanceErr = Object.assign(new Error('Deploy in progress'), {
      status: 503,
      code: 'maintenance',
    });
    const executeSaleSpy = vi
      .spyOn(vanSalesApi, 'executeSale')
      .mockRejectedValue(maintenanceErr);

    // More passes than MAX_ATTEMPTS: a deploy window must never
    // quarantine queued work, and the batch pauses at the first item.
    for (let pass = 0; pass < VAN_OFFLINE_MAX_ATTEMPTS + 2; pass++) {
      const res = await vanSyncEngine.syncAll();
      expect(res.quarantinedCount).toBe(0);
      expect(res.syncedCount).toBe(0);
    }
    expect(executeSaleSpy).toHaveBeenCalledTimes(VAN_OFFLINE_MAX_ATTEMPTS + 2);
    const pending = await vanOfflineDb.getPendingOutbox();
    expect(pending).toHaveLength(2);
    expect(pending.map((item) => item.attempts ?? 0)).toEqual([0, 0]);
    expect(await vanOfflineDb.getFailedOutbox()).toHaveLength(0);
  });

  it('dispatches sync event even when syncedCount=0 and fires non-blocking quarantine alert on failure', async () => {
    setDriverSession('tenant-alpha', 10, 'مندوب اختبار');
    const created = await vanOfflineDb.recordOfflineSale({
      tripId: 109,
      customerId: 7,
      customerName: 'عميل حجر',
      items: [{ productId: 2, qty: 1, unitPrice: 80 }],
      paymentMethod: 'cash',
    });

    const err409 = new Error('Stock mismatch conflict') as Error & { status: number };
    err409.status = 409;
    vi.spyOn(vanSalesApi, 'executeSale').mockRejectedValueOnce(err409);

    // Even if the quarantine alert endpoint rejects, syncAll must complete cleanly
    const alertSpy = vi
      .spyOn(vanSalesApi, 'reportOfflineQuarantine')
      .mockRejectedValueOnce(new Error('Alert endpoint temporarily unavailable'));

    const events: Array<{ syncedCount: number; failedCount: number; quarantinedCount: number }> = [];
    const listener = (e: Event) => {
      events.push((e as CustomEvent).detail);
    };
    window.addEventListener('van-offline-sync-completed', listener);

    try {
      const res = await vanSyncEngine.syncAll();
      expect(res.syncedCount).toBe(0);
      expect(res.failedCount).toBe(1);
      expect(res.quarantinedCount).toBe(1);
      expect(events).toEqual([{ syncedCount: 0, failedCount: 1, quarantinedCount: 1 }]);
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(alertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          clientTxId: created.clientTxId,
          operationType: 'sale',
          httpStatus: 409,
          quarantineReason: 'non_retryable_http',
        }),
      );
    } finally {
      window.removeEventListener('van-offline-sync-completed', listener);
    }
  });

  it('auto-sync listener syncs on start and on return to visible, not only on online', async () => {
    // Owner amendment 2026-12-23: reopening the page already back
    // online fires no 'online' event, and a locked/backgrounded phone
    // can miss it too — the listener must trigger a pass on start and
    // when the page becomes visible again.
    vi.spyOn(vanOfflineDb, 'getPendingCount').mockResolvedValue(1);
    const syncSpy = vi.spyOn(vanSyncEngine, 'syncAll').mockResolvedValue({
      syncedCount: 1,
      failedCount: 0,
      quarantinedCount: 0,
      totalPending: 1,
      errors: [],
      remainingQuarantinedCount: 0,
      fullySynced: true,
    });

    const cleanup = vanSyncEngine.startAutoSyncListener();
    try {
      await vi.waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(2));
    } finally {
      cleanup();
    }
  });
});
