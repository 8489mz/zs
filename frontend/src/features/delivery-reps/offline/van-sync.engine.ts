import { vanOfflineDb, OfflineOutboxItem } from './van-sales-offline.db';
import {
  type VanOfflineScope,
  extractHttpErrorStatus,
  isTerminalSyncStatus,
} from './van-offline-scope';
import {
  buildVanCollectionSyncPayload,
  buildVanFieldReturnSyncPayload,
  buildVanLoadRequisitionSyncPayload,
  isKnownVanOfflineOpType,
  sortVanOutboxByCreatedAt,
} from './van-offline-serializers';
import { vanSalesApi } from '../api/van-sales.api';
import { buildVanExecuteSaleSyncPayload } from '../utils/van-money.utils';
import { isCloudBrowserWanOffline } from '@/lib/runtime-environment';
import { isDeployMaintenanceError } from '@/lib/http';

export interface SyncResult {
  syncedCount: number;
  failedCount: number;
  quarantinedCount: number;
  totalPending: number;
  errors: string[];
  /** Quarantined items still sitting in the outbox after this pass. */
  remainingQuarantinedCount: number;
  /**
   * P1-49: true ONLY when nothing is pending, failed, or quarantined
   * (including unknown operation types) for the active scope.
   */
  fullySynced: boolean;
}

function makeRejectedError(message: string, res: unknown): Error & { status?: number } {
  const err = new Error(message) as Error & { status?: number };
  const status = extractHttpErrorStatus(res);
  if (status != null) err.status = status;
  return err;
}

function notifyQuarantinedItemNonBlocking(params: {
  item: OfflineOutboxItem;
  errorMessage: string;
  httpStatus?: number;
  attempts?: number;
  quarantineReason: 'non_retryable_http' | 'max_attempts_exceeded' | 'unknown_operation_type';
}): void {
  if (isCloudBrowserWanOffline()) return;
  if (typeof vanSalesApi.reportOfflineQuarantine !== 'function') return;
  const safeStatus =
    typeof params.httpStatus === 'number' && params.httpStatus >= 100 && params.httpStatus <= 599
      ? params.httpStatus
      : undefined;
  try {
    const rawPayload = (params.item.payload || {}) as Record<string, unknown>;
    const customerIdNum = Number(rawPayload.customerId);
    const amountNum = Number(rawPayload.amount ?? rawPayload.total ?? rawPayload.totalAmount ?? rawPayload.paidAmount);
    void Promise.resolve(
      vanSalesApi.reportOfflineQuarantine({
        clientTxId: params.item.clientTxId,
        operationType: params.item.type,
        docNo: params.item.docNo,
        errorMessage: String(params.errorMessage || '').slice(0, 500),
        httpStatus: safeStatus,
        attempts: params.attempts,
        quarantineReason: params.quarantineReason,
        ...(Number.isInteger(customerIdNum) && customerIdNum > 0 ? { customerId: customerIdNum } : {}),
        ...(Number.isFinite(amountNum) && amountNum >= 0 ? { amount: amountNum } : {}),
      } as Parameters<typeof vanSalesApi.reportOfflineQuarantine>[0]),
    ).catch(() => undefined);
  } catch {
    // Fire-and-forget: never block or fail offline synchronization
  }
}

let isSyncInProgress = false;

export const vanSyncEngine = {
  /**
   * Check if synchronization is currently running.
   */
  isSyncing: () => isSyncInProgress,

  /**
   * Run synchronization of all pending (non-quarantined) outbox items for the
   * active tenant scope against the server.
   */
  syncAll: async (
    onProgress?: (synced: number, total: number) => void,
    explicitScope?: Partial<VanOfflineScope> | null,
  ): Promise<SyncResult> => {
    if (isSyncInProgress) {
      return {
        syncedCount: 0,
        failedCount: 0,
        quarantinedCount: 0,
        totalPending: 0,
        errors: ['Sync already in progress'],
        remainingQuarantinedCount: 0,
        fullySynced: false,
      };
    }

    if (isCloudBrowserWanOffline()) {
      return {
        syncedCount: 0,
        failedCount: 0,
        quarantinedCount: 0,
        totalPending: 0,
        errors: ['Device is offline'],
        remainingQuarantinedCount: 0,
        fullySynced: false,
      };
    }

    isSyncInProgress = true;
    // Purge any supervisor PIN an older build stored before replaying:
    // a stripped PIN that was load-bearing fails closed on the server
    // and quarantines, it never posts unapproved.
    await vanOfflineDb.purgeLegacySupervisorPins?.().catch(() => undefined);
    const errors: string[] = [];
    let syncedCount = 0;
    let failedCount = 0;
    let quarantinedCount = 0;

    try {
      // P1-49: creation order, so a collection never precedes its sale.
      const pendingItems = sortVanOutboxByCreatedAt(
        await vanOfflineDb.getPendingOutbox(explicitScope),
      );
      const totalPending = pendingItems.length;

      if (totalPending === 0) {
        const remainingQuarantinedCount = (await vanOfflineDb.getFailedOutbox(explicitScope))
          .length;
        return {
          syncedCount: 0,
          failedCount: 0,
          quarantinedCount: 0,
          totalPending: 0,
          errors: [],
          remainingQuarantinedCount,
          fullySynced: remainingQuarantinedCount === 0,
        };
      }

      for (let i = 0; i < pendingItems.length; i++) {
        const item: OfflineOutboxItem = pendingItems[i];

        try {
          if (item.type === 'sale') {
            const syncPayload = buildVanExecuteSaleSyncPayload(
              (item.payload || {}) as Record<string, unknown>,
            ) as Parameters<typeof vanSalesApi.executeSale>[0];
            const res = await vanSalesApi.executeSale(syncPayload);
            if (res?.ok || res?.saleId) {
              await vanOfflineDb.markSynced(item.clientTxId, res.docNo);
              syncedCount++;
            } else {
              throw makeRejectedError('Sale execution rejected by server', res);
            }
          } else if (item.type === 'collection') {
            // P0-01: DTO allowlist only; stable clientTxId from the outbox record.
            const res = await vanSalesApi.recordCollection(
              buildVanCollectionSyncPayload(item.payload, item.clientTxId) as Parameters<
                typeof vanSalesApi.recordCollection
              >[0],
            );
            if (res?.ok || res?.receiptNo) {
              await vanOfflineDb.markSynced(item.clientTxId, res.receiptNo);
              syncedCount++;
            } else {
              throw makeRejectedError('Collection rejected by server', res);
            }
          } else if (item.type === 'return') {
            // P0-02: DTO allowlist only; stable clientTxId from the outbox record.
            const res = await vanSalesApi.submitFieldReturn(
              buildVanFieldReturnSyncPayload(item.payload, item.clientTxId) as Parameters<
                typeof vanSalesApi.submitFieldReturn
              >[0],
            );
            if (res?.ok || res?.returnDocNo) {
              await vanOfflineDb.markSynced(item.clientTxId, res.returnDocNo);
              syncedCount++;
            } else {
              throw makeRejectedError('Return rejected by server', res);
            }
          } else if (item.type === 'load_requisition') {
            // P0-03: DTO allowlist only; stable clientTxId from the outbox record.
            const res = await vanSalesApi.submitLoadRequisition(
              buildVanLoadRequisitionSyncPayload(item.payload, item.clientTxId) as Parameters<
                typeof vanSalesApi.submitLoadRequisition
              >[0],
            );
            if (res?.ok || res?.requisitionId || res?.docNo) {
              await vanOfflineDb.markSynced(item.clientTxId, res.docNo);
              syncedCount++;
            } else {
              throw makeRejectedError('Load requisition rejected by server', res);
            }
          } else if (!isKnownVanOfflineOpType(item.type)) {
            // P1-49: never silently skip an unknown op — quarantine it with a
            // clear reason so the queue can never report fully synced.
            throw Object.assign(
              new Error(
                `Unknown offline operation type "${String(item.type)}" — quarantined, needs manual review`,
              ),
              { unknownOperationType: true },
            );
          }

          if (onProgress) {
            onProgress(syncedCount, totalPending);
          }
        } catch (itemErr: any) {
          failedCount++;
          const httpStatus = extractHttpErrorStatus(itemErr);
          const msg = itemErr?.message || 'Sync failed for ' + item.docNo;
          errors.push(`${item.docNo}: ${msg}`);

          // 401 means session expired — pause batch without burning retry budget or quarantining invoices.
          if (httpStatus === 401) {
            break;
          }

          // Deploy write-block maintenance 503: the write never
          // reached the backend and the http layer already retried
          // it for its full budget. Pause the batch like a 401 —
          // a deploy window must never burn MAX_ATTEMPTS or
          // quarantine queued sales/collections.
          if (isDeployMaintenanceError(itemErr)) {
            break;
          }

          if (typeof vanOfflineDb.recordSyncFailure === 'function') {
            const unknownType = Boolean(itemErr?.unknownOperationType);
            const nonRetryable = unknownType || isTerminalSyncStatus(httpStatus);
            const failure = await vanOfflineDb.recordSyncFailure(item.clientTxId, {
              errorMessage: msg,
              httpStatus,
              nonRetryable,
              quarantineReason: unknownType ? 'unknown_operation_type' : undefined,
            });
            if (failure?.quarantined) {
              quarantinedCount++;
              notifyQuarantinedItemNonBlocking({
                item,
                errorMessage: msg,
                httpStatus,
                attempts: failure.attempts,
                quarantineReason: unknownType
                  ? 'unknown_operation_type'
                  : nonRetryable
                    ? 'non_retryable_http'
                    : 'max_attempts_exceeded',
              });
            }
          } else {
            await vanOfflineDb.markSyncFailed(item.clientTxId, msg);
            quarantinedCount++;
            notifyQuarantinedItemNonBlocking({
              item,
              errorMessage: msg,
              httpStatus,
              attempts: Number(item.attempts || 0) + 1,
              quarantineReason: 'non_retryable_http',
            });
          }
        }
      }

      // Notify window of sync completion or newly quarantined items to refresh UI immediately
      if (typeof window !== 'undefined' && (syncedCount > 0 || quarantinedCount > 0)) {
        window.dispatchEvent(
          new CustomEvent('van-offline-sync-completed', {
            detail: { syncedCount, failedCount, quarantinedCount },
          }),
        );
      }

      const remainingPendingCount = (await vanOfflineDb.getPendingOutbox(explicitScope)).length;
      const remainingQuarantinedCount = (await vanOfflineDb.getFailedOutbox(explicitScope)).length;
      return {
        syncedCount,
        failedCount,
        quarantinedCount,
        totalPending,
        errors,
        remainingQuarantinedCount,
        fullySynced: remainingPendingCount === 0 && remainingQuarantinedCount === 0,
      };
    } finally {
      isSyncInProgress = false;
    }
  },

  /**
   * Listen to browser online/offline events and trigger auto-sync on
   * reconnect. Owner amendment 2026-12-23: also trigger a sync pass
   * when the listener starts (the rep reopened the page already back
   * online, so no 'online' event will ever fire) and when the page
   * returns to visible (the phone was locked/backgrounded while the
   * network came back). syncAll itself refuses while offline and
   * de-duplicates concurrent passes, so extra triggers are harmless.
   */
  startAutoSyncListener: (onNetworkChange?: (isOnline: boolean) => void) => {
    if (typeof window === 'undefined') return () => {};

    const triggerSync = (delayMs: number) => {
      setTimeout(async () => {
        if (isCloudBrowserWanOffline()) return;
        try {
          const pendingCount = await vanOfflineDb.getPendingCount();
          if (pendingCount > 0) {
            await vanSyncEngine.syncAll();
          }
        } catch (err) {
          console.warn('[VanSyncEngine] Auto-sync attempt error:', err);
        }
      }, delayMs);
    };

    const handleOnline = () => {
      if (onNetworkChange) onNetworkChange(true);
      // Wait 1.5s for network to stabilize then sync
      triggerSync(1500);
    };

    const handleOffline = () => {
      if (onNetworkChange) onNetworkChange(false);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        triggerSync(0);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    // Reopened already-online: no 'online' event is coming, so the
    // queued work would otherwise wait for a manual sync.
    triggerSync(0);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  },
};
