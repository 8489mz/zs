import { requestStoragePersistence } from '@/lib/storage-persistence';
import {
  VAN_OFFLINE_MAX_ATTEMPTS,
  type VanOfflineScope,
  belongsToVanOfflineScope,
  canClaimLegacyUnscopedItem,
  isTerminalSyncStatus,
  isUnscopedLegacyItem,
  resolveActiveVanOfflineScope,
} from './van-offline-scope';
import { sortVanOutboxByCreatedAt, stripSupervisorPinFields } from './van-offline-serializers';
import { correctedNowIso } from '../utils/van-clock';
import { LEGACY_DRIVER_LOCAL_SESSION_KEYS } from '@/shared/api/driver-session-storage';

export type VanQuarantineReason =
  | 'non_retryable_http'
  | 'max_attempts_exceeded'
  | 'legacy_unscoped'
  | 'unknown_operation_type';

export const VAN_OFFLINE_DB_NAME = 'zsystems_van_sales_offline_db';
export const VAN_OFFLINE_DB_VERSION = 1;

export const STORE_META = 'van_meta';
export const STORE_INVENTORY = 'van_inventory';
export const STORE_CUSTOMERS = 'van_customers';
export const STORE_OUTBOX = 'van_outbox';

export interface OfflineOutboxItem {
  clientTxId: string;
  type: 'sale' | 'collection' | 'return' | 'load_requisition';
  docNo: string;
  payload: any;
  createdAt: string;
  status: 'pending' | 'syncing' | 'synced' | 'failed';
  errorMessage?: string;
  lastError?: string;
  attempts?: number;
  lastAttemptAt?: string;
  httpStatus?: number;
  quarantineReason?: 'non_retryable_http' | 'max_attempts_exceeded' | 'legacy_unscoped';
  tenantId?: string;
  accountId?: string;
  repId?: number | null;
  scopeKey?: string;
}

export interface RecordSyncFailureOptions {
  errorMessage: string;
  httpStatus?: number;
  nonRetryable?: boolean;
  maxAttempts?: number;
  quarantineReason?: VanQuarantineReason;
}

export interface RecordSyncFailureResult {
  quarantined: boolean;
  attempts: number;
  status: 'pending' | 'failed';
}

let dbInstance: IDBDatabase | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

function isIndexedDbSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

export function resetVanOfflineDbHandle(): void {
  try {
    dbInstance?.close();
  } catch {
    // Ignore close errors in test teardown
  }
  dbInstance = null;
  dbPromise = null;
}

export function openVanOfflineDb(): Promise<IDBDatabase> {
  void requestStoragePersistence();
  if (dbInstance) return Promise.resolve(dbInstance);
  if (dbPromise) return dbPromise;

  if (!isIndexedDbSupported()) {
    return Promise.reject(new Error('IndexedDB is not supported in this environment'));
  }

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(VAN_OFFLINE_DB_NAME, VAN_OFFLINE_DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;

      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_INVENTORY)) {
        const invStore = db.createObjectStore(STORE_INVENTORY, { keyPath: 'productId' });
        invStore.createIndex('barcode', 'barcode', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CUSTOMERS)) {
        db.createObjectStore(STORE_CUSTOMERS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        const outboxStore = db.createObjectStore(STORE_OUTBOX, { keyPath: 'clientTxId' });
        outboxStore.createIndex('status', 'status', { unique: false });
        outboxStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = (event) => {
      dbInstance = (event.target as IDBOpenDBRequest).result;
      dbInstance.onversionchange = () => {
        dbInstance?.close();
        dbInstance = null;
        dbPromise = null;
      };
      resolve(dbInstance);
    };

    request.onerror = (event) => {
      dbPromise = null;
      reject((event.target as IDBOpenDBRequest).error);
    };
  });

  return dbPromise;
}

/**
 * Get pending outbox items strictly for the active tenant scope.
 * Quarantined ('failed') items are excluded so poison pills never loop infinitely.
 * Legacy pre-upgrade unscoped items are claimed ONLY when ownership is proven via
 * payload.tenantId or matching legacy offline_session; otherwise kept untouched in quarantine.
 */
export async function getScopedPendingOutbox(
  explicitScope?: Partial<VanOfflineScope> | null,
): Promise<OfflineOutboxItem[]> {
  try {
    const scope = resolveActiveVanOfflineScope(explicitScope);
    if (!scope) return [];

    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX, STORE_META], 'readonly');
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const metaStore = tx.objectStore(STORE_META);
    const req = outboxStore.getAll();
    const legacySessReq = metaStore.get('offline_session');
    const legacySnapReq = metaStore.get('active_trip_snapshot');
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const items = (req.result || []) as OfflineOutboxItem[];
    const legacySession = legacySessReq.result?.value ?? null;
    const legacySnapshot = legacySnapReq.result?.value ?? null;

    const toClaim: OfflineOutboxItem[] = [];
    for (const item of items) {
      if (item.status === 'pending' && isUnscopedLegacyItem(item)) {
        if (canClaimLegacyUnscopedItem(item, scope, legacySession, legacySnapshot)) {
          toClaim.push({
            ...item,
            tenantId: scope.tenantId,
            accountId: scope.accountId,
            repId: scope.repId,
            scopeKey: scope.scopeKey,
            attempts: item.attempts ?? 0,
          });
        }
      }
    }

    if (toClaim.length > 0) {
      const claimTx = db.transaction([STORE_OUTBOX], 'readwrite');
      const claimStore = claimTx.objectStore(STORE_OUTBOX);
      const claimedMap = new Map<string, OfflineOutboxItem>();
      for (const claimed of toClaim) {
        claimStore.put(claimed);
        claimedMap.set(claimed.clientTxId, claimed);
      }
      await new Promise<void>((resolve, reject) => {
        claimTx.oncomplete = () => resolve();
        claimTx.onerror = () => reject(claimTx.error);
      });
      for (let i = 0; i < items.length; i++) {
        const updated = claimedMap.get(items[i].clientTxId);
        if (updated) items[i] = updated;
      }
    }

    // P1-49: replay in creation order — a collection never precedes its sale.
    return sortVanOutboxByCreatedAt(
      items.filter((item) => item.status === 'pending' && belongsToVanOfflineScope(item, scope)),
    );
  } catch {
    return [];
  }
}

export async function getScopedFailedOutbox(
  explicitScope?: Partial<VanOfflineScope> | null,
): Promise<OfflineOutboxItem[]> {
  try {
    const scope = resolveActiveVanOfflineScope(explicitScope);
    if (!scope) return [];
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readonly');
    const req = tx.objectStore(STORE_OUTBOX).getAll();
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const items = (req.result || []) as OfflineOutboxItem[];
    return sortVanOutboxByCreatedAt(
      items.filter((item) => item.status === 'failed' && belongsToVanOfflineScope(item, scope)),
    );
  } catch {
    return [];
  }
}

export async function getLegacyUnscopedOutboxItems(): Promise<OfflineOutboxItem[]> {
  try {
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readonly');
    const req = tx.objectStore(STORE_OUTBOX).getAll();
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return ((req.result || []) as OfflineOutboxItem[]).filter(
      (item) => item.status !== 'synced' && isUnscopedLegacyItem(item),
    );
  } catch {
    return [];
  }
}

export async function markOutboxItemSynced(clientTxId: string, serverDocNo?: string): Promise<void> {
  try {
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const getReq = outboxStore.get(clientTxId);
    getReq.onsuccess = () => {
      const item = getReq.result as OfflineOutboxItem | undefined;
      if (item) {
        outboxStore.put({
          ...item,
          // Never retain a supervisor PIN in a synced record.
          payload: stripSupervisorPinFields(item.payload).value,
          status: 'synced',
          docNo: serverDocNo || item.docNo,
        });
      }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[VanOfflineDB] Failed to mark synced:', err);
  }
}

export async function recordOutboxSyncFailure(
  clientTxId: string,
  options: RecordSyncFailureOptions,
): Promise<RecordSyncFailureResult> {
  const maxAttempts = options.maxAttempts ?? VAN_OFFLINE_MAX_ATTEMPTS;
  let result: RecordSyncFailureResult = { quarantined: false, attempts: 0, status: 'pending' };
  try {
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const getReq = outboxStore.get(clientTxId);
    getReq.onsuccess = () => {
      const item = getReq.result as OfflineOutboxItem | undefined;
      if (!item) return;
      const attempts = Number(item.attempts || 0) + 1;
      const nonRetryable = Boolean(options.nonRetryable) || isTerminalSyncStatus(options.httpStatus);
      const quarantined = nonRetryable || attempts >= maxAttempts;
      const nextStatus: 'pending' | 'failed' = quarantined ? 'failed' : 'pending';
      result = { quarantined, attempts, status: nextStatus };
      outboxStore.put({
        ...item,
        payload: stripSupervisorPinFields(item.payload).value,
        attempts,
        lastError: options.errorMessage,
        errorMessage: options.errorMessage,
        lastAttemptAt: correctedNowIso(),
        httpStatus: options.httpStatus ?? item.httpStatus,
        status: nextStatus,
        quarantineReason: quarantined
          ? options.quarantineReason ??
            (nonRetryable ? 'non_retryable_http' : 'max_attempts_exceeded')
          : undefined,
      });
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Preserve caller flow
  }
  return result;
}

export async function retryScopedFailedOutboxItem(
  clientTxId: string,
  explicitScope?: Partial<VanOfflineScope> | null,
): Promise<boolean> {
  const scope = resolveActiveVanOfflineScope(explicitScope);
  if (!scope) return false;
  let updated = false;
  try {
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const getReq = outboxStore.get(clientTxId);
    getReq.onsuccess = () => {
      const item = getReq.result as OfflineOutboxItem | undefined;
      if (!item || !belongsToVanOfflineScope(item, scope)) return;
      updated = true;
      outboxStore.put({
        ...item,
        payload: stripSupervisorPinFields(item.payload).value,
        status: 'pending',
        attempts: 0,
        quarantineReason: undefined,
        lastError: undefined,
        errorMessage: undefined,
      });
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return false;
  }
  return updated;
}

export interface VanSupervisorPinPurgeResult {
  outboxRecords: number;
  metaRecords: number;
  localStorageKeys: number;
}

/**
 * Legacy purge: remove every supervisor PIN an older build stored on
 * this device — IndexedDB outbox payloads (pending, failed and
 * synced alike), IndexedDB meta rows (including the dead
 * offline_session `pin` field), and any localStorage JSON value
 * carrying a supervisor PIN field. Runs on driver login, on the van
 * page mount after an app update, and before every sync pass, so a
 * PIN stored by an old build cannot survive the upgrade. The legacy
 * driver login cache is removed outright: it carried the rep's own
 * plaintext PIN, which must never be stored on the device in any
 * form. The live session itself is persisted in localStorage by
 * driver-session-storage (owner decision 2026-12-23) and is NOT
 * touched here. Queued operations keep everything
 * else; if a stripped PIN was load-bearing the server refuses the replay and the item is
 * quarantined with that message — it never posts unapproved.
 */
export async function purgeLegacySupervisorPins(): Promise<VanSupervisorPinPurgeResult> {
  const result: VanSupervisorPinPurgeResult = { outboxRecords: 0, metaRecords: 0, localStorageKeys: 0 };

  if (typeof localStorage !== 'undefined') {
    try {
      for (const legacyKey of LEGACY_DRIVER_LOCAL_SESSION_KEYS) {
        if (localStorage.getItem(legacyKey) !== null) {
          localStorage.removeItem(legacyKey);
          result.localStorageKeys += 1;
        }
      }
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key) keys.push(key);
      }
      for (const key of keys) {
        const raw = localStorage.getItem(key);
        if (!raw || (!raw.includes('supervisor') && !raw.includes('managerPin') && !raw.includes('manager_pin'))) {
          continue;
        }
        try {
          const parsed = JSON.parse(raw);
          const { value, removed } = stripSupervisorPinFields(parsed);
          if (removed > 0) {
            localStorage.setItem(key, JSON.stringify(value));
            result.localStorageKeys += 1;
          }
        } catch {
          // Not JSON — a supervisor PIN field cannot hide in it.
        }
      }
    } catch {
      // Storage unavailable — the IndexedDB purge below still runs.
    }
  }

  try {
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX, STORE_META], 'readwrite');
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const metaStore = tx.objectStore(STORE_META);
    const outboxReq = outboxStore.getAll();
    const metaReq = metaStore.getAll();
    outboxReq.onsuccess = () => {
      for (const item of (outboxReq.result || []) as OfflineOutboxItem[]) {
        const { value, removed } = stripSupervisorPinFields(item.payload);
        if (removed > 0) {
          outboxStore.put({ ...item, payload: value });
          result.outboxRecords += 1;
        }
      }
    };
    metaReq.onsuccess = () => {
      for (const row of (metaReq.result || []) as Array<Record<string, unknown>>) {
        const { value, removed } = stripSupervisorPinFields(row);
        const isOfflineSessionRow =
          typeof row.key === 'string' && row.key.includes('offline_session');
        const hasLegacySessionPin =
          isOfflineSessionRow && typeof row.pin === 'string' && row.pin !== '';
        // Older builds persisted the whole session (token included) in
        // offline_session meta rows; the token lives only in the
        // persisted driver session, so strip it and keep only the rep identity that the
        // offline scope/ownership checks read.
        const sessionValue =
          isOfflineSessionRow && row.value && typeof row.value === 'object'
            ? (row.value as Record<string, unknown>)
            : null;
        const hasLegacySessionToken = Boolean(
          sessionValue && typeof sessionValue.token === 'string' && sessionValue.token !== '',
        );
        if (removed > 0 || hasLegacySessionPin || hasLegacySessionToken) {
          const clean = { ...(value as Record<string, unknown>) };
          if (hasLegacySessionPin) delete clean.pin;
          if (hasLegacySessionToken && clean.value && typeof clean.value === 'object') {
            const { token: _legacyToken, ...repOnly } = clean.value as Record<string, unknown>;
            void _legacyToken;
            clean.value = repOnly;
          }
          metaStore.put(clean);
          result.metaRecords += 1;
        }
      }
    };
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // IndexedDB unavailable — localStorage purge already applied.
  }

  return result;
}
