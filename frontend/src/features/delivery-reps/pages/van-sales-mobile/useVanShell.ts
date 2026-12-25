import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { driverPortalApi } from '@/shared/api/delivery-reps.api';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { isCloudBrowserWanOffline } from '@/lib/runtime-environment';
import type { OfflineOutboxItem } from '@/features/delivery-reps/offline/van-offline-outbox';
import { vanOfflineDb } from '@/features/delivery-reps/offline/van-sales-offline.db';
import { vanSyncEngine } from '@/features/delivery-reps/offline/van-sync.engine';

export function useVanShell() {
  const queryClient = useQueryClient();

  const [session, setSession] = useState(() => driverPortalApi.getStoredSession());
  const [viewMode, setViewMode] = useState<'dashboard' | 'new-requisition'>('dashboard');
  const [isOnline, setIsOnline] = useState(() => !isCloudBrowserWanOffline());
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [failedOutboxItems, setFailedOutboxItems] = useState<OfflineOutboxItem[]>([]);
  const [retryingTxId, setRetryingTxId] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  const refreshOutboxState = useCallback(async () => {
    try {
      const [pendingCount, failedItems] = await Promise.all([
        typeof vanOfflineDb.getPendingCount === 'function' ? vanOfflineDb.getPendingCount() : Promise.resolve(0),
        typeof vanOfflineDb.getFailedOutbox === 'function' ? vanOfflineDb.getFailedOutbox() : Promise.resolve([]),
      ]);
      setPendingSyncCount(pendingCount);
      setFailedOutboxItems(Array.isArray(failedItems) ? failedItems : []);
    } catch {
      // Keep current outbox UI state if IndexedDB read transiently fails
    }
  }, []);

  // INV-VAN-REP-PERMISSIONS-RELOAD: the stored rep snapshot is
  // written once at login, so a permission granted afterwards stays
  // stale — the checkout hides the discount field until the next
  // login. Reload the session from the server once when the portal
  // opens (online only); a failed reload keeps the stored session —
  // the portal must stay usable offline and the next open retries.
  const didRefreshSessionRef = useRef(false);
  useEffect(() => {
    if (didRefreshSessionRef.current) return;
    didRefreshSessionRef.current = true;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (!driverPortalApi.getStoredSession()) return;
    void driverPortalApi.refreshStoredSession().then((fresh) => {
      if (fresh) setSession(fresh);
    });
  }, []);

  // Monitor connectivity, load pending + failed outbox items, and listen to sync completion
  useEffect(() => {
    void refreshOutboxState();

    const cleanup = vanSyncEngine.startAutoSyncListener((online) => {
      setIsOnline(online);
      void refreshOutboxState();
    });

    const handleSyncComplete = (e: Event) => {
      void refreshOutboxState();
      const detail = (e as CustomEvent<{ syncedCount?: number; failedCount?: number; quarantinedCount?: number }>)?.detail;
      const synced = detail?.syncedCount || 0;
      const quarantined = detail?.quarantinedCount || 0;
      if (synced > 0) {
        queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
        queryClient.invalidateQueries({ queryKey: ['driver-itinerary'] });
        queryClient.invalidateQueries({ queryKey: ['driver-sales-history'] });
        toast.success(`تمت مزامنة ${synced} عملية ميدانية مع الخادم بنجاح!`);
      }
      if (quarantined > 0) {
        toast.error(`تعثرت مزامنة ${quarantined} عملية وتم حجزها للمراجعة قبل التصفية`);
      }
    };

    window.addEventListener('van-offline-sync-completed', handleSyncComplete);

    return () => {
      cleanup();
      window.removeEventListener('van-offline-sync-completed', handleSyncComplete);
    };
  }, [queryClient, refreshOutboxState, session]);

  const handleRetryFailedOutboxItem = useCallback(async (clientTxId: string) => {
    if (!clientTxId || typeof vanOfflineDb.retryFailedOutboxItem !== 'function') return;
    setRetryingTxId(clientTxId);
    try {
      const requeued = await vanOfflineDb.retryFailedOutboxItem(clientTxId);
      if (!requeued) {
        toast.error('تعذر إعادة العملية لطابور المزامنة');
        return;
      }
      if (isCloudBrowserWanOffline()) {
        await refreshOutboxState();
        toast.info('تمت إعادة العملية لطابور المزامنة وستُرحّل عند عودة الإنترنت');
        return;
      }
      const res = await vanSyncEngine.syncAll();
      await refreshOutboxState();
      if (res.syncedCount > 0) {
        queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
        queryClient.invalidateQueries({ queryKey: ['driver-itinerary'] });
        queryClient.invalidateQueries({ queryKey: ['driver-sales-history'] });
        toast.success('تمت إعادة مزامنة العملية المتعثّرة بنجاح');
      } else if (res.failedCount > 0) {
        toast.error(`ما زالت العملية متعثّرة: ${res.errors[0] || 'يرجى التواصل مع الإدارة'}`);
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'تعذرت إعادة محاولة العملية');
    } finally {
      setRetryingTxId(null);
    }
  }, [queryClient, refreshOutboxState]);

  const handleLogout = async () => {
    const confirmed = await systemConfirm({
      title: 'تسجيل الخروج',
      message: 'هل تود بالتأكيد تسجيل الخروج من بوابة مبيعات الفان الميدانية؟',
      confirmText: 'تسجيل الخروج',
      cancelText: 'إلغاء',
      variant: 'danger',
    });
    if (confirmed) {
      driverPortalApi.logout();
      setSession(null);
      queryClient.clear();
      toast.info('تم تسجيل الخروج بنجاح');
    }
  };

  const [alert, setAlert] = useState<{ type: 'success' | 'error' | 'warning' | 'info'; message: string } | null>(null);

  const showAlert = (type: 'success' | 'error' | 'warning' | 'info', message: string) => {
    setAlert({ type, message });
    // INV-VAN-CHECKOUT-ERROR-VISIBLE: errors stay readable (30s), not 5s behind a modal.
    setTimeout(() => setAlert(null), type === 'error' ? 30000 : 5000);
  };

  return {
    queryClient,
    session,
    setSession,
    viewMode,
    setViewMode,
    isOnline,
    pendingSyncCount,
    setPendingSyncCount,
    failedOutboxItems,
    retryingTxId,
    handleRetryFailedOutboxItem,
    isSyncing,
    setIsSyncing,
    handleLogout,
    alert,
    showAlert,
  };
}
