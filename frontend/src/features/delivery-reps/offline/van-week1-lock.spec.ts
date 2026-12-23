import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import { buildVanExecuteSaleSyncPayload } from '../utils/van-money.utils';
import {
  VAN_LOAD_ONLINE_REQUIRED_MESSAGE,
  VAN_OFFLINE_SUPERVISOR_PIN_MESSAGE,
  VAN_RETURN_ONLINE_REQUIRED_MESSAGE,
  assertNoSupervisorPinForOffline,
  buildVanCollectionSyncPayload,
  hasSupervisorPin,
  resolveStableVanClientTxId,
  stripSupervisorPinFields,
} from './van-offline-serializers';
import { STORE_META, STORE_OUTBOX, openVanOfflineDb } from './van-offline-outbox';
import { vanOfflineDb } from './van-sales-offline.db';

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

async function seedOutbox(rows: Array<Record<string, unknown>>) {
  const db = await openVanOfflineDb();
  const tx = db.transaction([STORE_OUTBOX, STORE_META], 'readwrite');
  for (const row of rows) tx.objectStore(STORE_OUTBOX).put(row);
  tx.objectStore(STORE_META).put({
    key: 'offline_session',
    value: { token: 'tok', rep: { id: 10, tenantId: 'tenant-alpha' } },
    phone: '0100',
    pin: '9999',
  });
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function readAll(storeName: string): Promise<Array<Record<string, any>>> {
  const db = await openVanOfflineDb();
  const tx = db.transaction([storeName], 'readonly');
  const req = tx.objectStore(storeName).getAll();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return req.result || [];
}

describe('Van week-1 lock: supervisor PIN never stored, return/load online-only', () => {
  const originalIndexedDb = window.indexedDB;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    useAuthStore.setState({ tenant: null, user: null } as any);
    vanOfflineDb.__resetDbForTests();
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

  it('serializers never emit a supervisor PIN or override reason (sale + collection)', () => {
    const sale = buildVanExecuteSaleSyncPayload({
      tripId: 7,
      paymentMethod: 'instapay',
      supervisorOverridePin: '4321',
      supervisorOverrideReason: 'اعتماد',
      items: [{ productId: 5, qty: 1, unitPrice: 100 }],
    });
    expect('supervisorOverridePin' in sale).toBe(false);
    expect('supervisorOverrideReason' in sale).toBe(false);

    const collection = buildVanCollectionSyncPayload(
      {
        tripId: 7,
        customerId: 3,
        amount: 100,
        paymentMethod: 'instapay',
        supervisorOverridePin: '4321',
      },
      'tx-col-pin',
    );
    expect('supervisorOverridePin' in collection).toBe(false);
    expect(collection.clientTxId).toBe('tx-col-pin');
  });

  it('offline sale/collection carrying a supervisor PIN is refused, nothing queued', async () => {
    setDriverSession('tenant-alpha', 10);
    await expect(
      vanOfflineDb.recordOfflineSale({
        tripId: 7,
        customerId: 3,
        paymentMethod: 'instapay',
        supervisorOverridePin: '4321',
        items: [{ productId: 5, qty: 1, unitPrice: 100 }],
      } as any),
    ).rejects.toThrow(VAN_OFFLINE_SUPERVISOR_PIN_MESSAGE);
    await expect(
      vanOfflineDb.recordOfflineCollection({
        tripId: 7,
        customerId: 3,
        customerName: 'عميل',
        amount: 100,
        paymentMethod: 'instapay',
        supervisorOverridePin: '4321',
      } as any),
    ).rejects.toThrow(VAN_OFFLINE_SUPERVISOR_PIN_MESSAGE);
    expect(await vanOfflineDb.getPendingCount()).toBe(0);
    expect(() => assertNoSupervisorPinForOffline({ nested: { supervisorPin: '1' } })).toThrow(
      VAN_OFFLINE_SUPERVISOR_PIN_MESSAGE,
    );
    expect(hasSupervisorPin({ supervisorOverridePin: '' })).toBe(false);
  });

  it('return and load request refuse offline queueing with the explicit online message', async () => {
    setDriverSession('tenant-alpha', 10);
    await expect(
      vanOfflineDb.recordOfflineReturn({
        tripId: 7,
        customerId: 3,
        saleId: 42,
        returnReason: 'damaged',
        refundMethod: 'credit',
        items: [{ productId: 5, qty: 1, unitPrice: 100 }],
      }),
    ).rejects.toThrow(VAN_RETURN_ONLINE_REQUIRED_MESSAGE);
    await expect(
      vanOfflineDb.recordOfflineRequisition({
        sourceWarehouseId: 4,
        items: [{ productId: 5, qty: 1, sourceWarehouseId: 4 }],
      }),
    ).rejects.toThrow(VAN_LOAD_ONLINE_REQUIRED_MESSAGE);
    expect(await vanOfflineDb.getPendingCount()).toBe(0);
  });

  it('purge removes legacy supervisor PINs from IndexedDB and localStorage, keeping the rest', async () => {
    setDriverSession('tenant-alpha', 10);
    const base = { tenantId: 'tenant-alpha', repId: 10, scopeKey: 'tenant-alpha::rep-10', attempts: 0 };
    await seedOutbox([
      {
        ...base,
        clientTxId: 'legacy-sale-pin',
        type: 'sale',
        docNo: 'VAN-OFF-1',
        status: 'pending',
        createdAt: '2026-12-19T10:00:00.000Z',
        payload: { tripId: 7, supervisorOverridePin: '4321', items: [] },
      },
      {
        ...base,
        clientTxId: 'legacy-col-pin',
        type: 'collection',
        docNo: 'COL-OFF-1',
        status: 'synced',
        createdAt: '2026-12-19T11:00:00.000Z',
        payload: { tripId: 7, amount: 50, supervisorPin: '4321' },
      },
      {
        ...base,
        clientTxId: 'legacy-clean',
        type: 'collection',
        docNo: 'COL-OFF-2',
        status: 'pending',
        createdAt: '2026-12-19T12:00:00.000Z',
        payload: { tripId: 7, amount: 60 },
      },
    ]);
    localStorage.setItem(
      'zs_driver_offline_queue',
      JSON.stringify([{ saleId: 1, payload: { supervisorOverridePin: '4321', amount: 10 } }]),
    );
    const authCache = JSON.stringify({ phone: '0100', pinCode: '1234', token: 'tok', rep: { id: 10 } });
    localStorage.setItem('zs_driver_portal_auth_cache', authCache);

    const result = await vanOfflineDb.purgeLegacySupervisorPins();
    expect(result.outboxRecords).toBe(2);
    expect(result.metaRecords).toBe(1);
    // The offline queue key (supervisor PIN stripped) plus the legacy
    // driver auth cache, which carried the rep's plaintext PIN and is
    // now removed outright.
    expect(result.localStorageKeys).toBe(2);

    const outbox = await readAll(STORE_OUTBOX);
    expect(JSON.stringify(outbox)).not.toContain('4321');
    expect(outbox.find((r) => r.clientTxId === 'legacy-clean')?.payload.amount).toBe(60);
    const meta = await readAll(STORE_META);
    expect(JSON.stringify(meta)).not.toContain('9999');
    // The legacy offline_session token copy is stripped too; only the
    // rep identity the scope/ownership checks read remains.
    expect(meta.find((r) => r.key === 'offline_session')?.value?.token).toBeUndefined();
    expect(meta.find((r) => r.key === 'offline_session')?.value?.rep?.id).toBe(10);
    expect(localStorage.getItem('zs_driver_offline_queue')).not.toContain('4321');
    // The rep's own login cache held the plaintext PIN: removed, never kept.
    expect(localStorage.getItem('zs_driver_portal_auth_cache')).toBeNull();
    expect(authCache).toContain('1234');

    // Idempotent: a second purge finds nothing.
    expect(await vanOfflineDb.purgeLegacySupervisorPins()).toEqual({
      outboxRecords: 0,
      metaRecords: 0,
      localStorageKeys: 0,
    });
  });

  it('offline collection keeps the online attempt clientTxId (no double collect on lost response)', async () => {
    setDriverSession('tenant-alpha', 10);
    const recorded = await vanOfflineDb.recordOfflineCollection({
      clientTxId: 'van_col_7_stable',
      tripId: 7,
      customerId: 3,
      customerName: 'عميل',
      amount: 100,
      paymentMethod: 'cash',
    });
    expect(recorded.clientTxId).toBe('van_col_7_stable');
    const pending = await vanOfflineDb.getPendingOutbox();
    expect(pending[0].payload.clientTxId).toBe('van_col_7_stable');
  });

  it('stable clientTxId reuses on same payload, remints on edit', () => {
    const first = resolveStableVanClientTxId(null, 'return-a');
    const retry = resolveStableVanClientTxId(first.next, 'return-a');
    const edited = resolveStableVanClientTxId(first.next, 'return-b');
    expect(retry.clientTxId).toBe(first.clientTxId);
    expect(edited.clientTxId).not.toBe(first.clientTxId);
  });

  it('stripSupervisorPinFields is deep and counts removals', () => {
    const { value, removed } = stripSupervisorPinFields({
      a: 1,
      supervisorOverridePin: '1',
      nested: [{ managerPin: '2', keep: true }],
    });
    expect(removed).toBe(2);
    expect(value).toEqual({ a: 1, nested: [{ keep: true }] });
  });
});
