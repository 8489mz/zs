import { useTranslation } from 'react-i18next';
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { ZErpIcon } from '@/shared/components/z-erp-brand';
import type { OfflinePosSale } from '@/features/pos/lib/pos-offline-sync';
import { APP_NETWORK_STATE_EVENT, isFastOfflineMode } from '@/lib/network-circuit-breaker';
import {
  isCloudBrowserWanOffline,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';
import { getPosBootSnapshotSync, POS_BOOT_SNAPSHOT_EVENT } from '@/features/pos/lib/pos-offline-vault';

// PageHeader badge value of the POS workspace header: brand mark,
// offline-readiness indicator, offline-queue alert and offline-queue button.

export interface PosWorkspaceHeaderBadgeProps {
  queueError: string | null;
  offlineQueue: OfflinePosSale[];
  hasFailedSales: boolean;
  isSyncing: boolean;
  setIsOfflineQueueModalOpen: Dispatch<SetStateAction<boolean>>;
}

export function PosWorkspaceHeaderBadge({
  queueError,
  offlineQueue,
  hasFailedSales,
  isSyncing,
  setIsOfflineQueueModalOpen,
}: PosWorkspaceHeaderBadgeProps) {
  const { t } = useTranslation();
  const isDesktopRuntime = isElectronOrSelfContainedDesktop();
  const [isOfflineNow, setIsOfflineNow] = useState<boolean>(
    () => !isDesktopRuntime && (isCloudBrowserWanOffline() || isFastOfflineMode()),
  );
  const [swPhase, setSwPhase] = useState<'ready' | 'waiting' | 'installing' | 'none'>('none');
  const [hasSnapshot, setHasSnapshot] = useState<boolean>(() => {
    if (isDesktopRuntime) return false;
    const snap = getPosBootSnapshotSync();
    return Boolean(snap?.settings && (snap.hasBranches || snap.branches?.length));
  });

  useEffect(() => {
    if (typeof window === 'undefined' || isDesktopRuntime) return;
    let pollTimer: number | null = null;
    const syncState = () => {
      setIsOfflineNow(isCloudBrowserWanOffline() || isFastOfflineMode());
      const snap = getPosBootSnapshotSync();
      const snapOk = Boolean(snap?.settings && (snap.hasBranches || snap.branches?.length));
      setHasSnapshot(snapOk);
      if (!('serviceWorker' in navigator) || import.meta.env.DEV) {
        setSwPhase(snapOk ? 'ready' : 'none');
        return;
      }
      navigator.serviceWorker
        .getRegistration()
        .then((reg) => {
          if (reg?.waiting) {
            setSwPhase('waiting');
          } else if (reg?.installing || !reg?.active) {
            setSwPhase('installing');
            if (!pollTimer) {
              pollTimer = window.setTimeout(() => {
                pollTimer = null;
                syncState();
              }, 1500);
            }
          } else if (navigator.serviceWorker.controller) {
            setSwPhase('ready');
          } else {
            setSwPhase('installing');
          }
        })
        .catch(() => setSwPhase('none'));
    };

    syncState();
    const onControllerChange = () => syncState();
    navigator.serviceWorker?.addEventListener?.('controllerchange', onControllerChange);
    window.addEventListener('online', syncState);
    window.addEventListener('offline', syncState);
    window.addEventListener(APP_NETWORK_STATE_EVENT, syncState);
    window.addEventListener(POS_BOOT_SNAPSHOT_EVENT, syncState);
    window.addEventListener('pwa-offline-ready', syncState);
    window.addEventListener('pwa-update-available', syncState);
    window.addEventListener('pwa-updated', syncState);
    return () => {
      if (pollTimer) window.clearTimeout(pollTimer);
      navigator.serviceWorker?.removeEventListener?.('controllerchange', onControllerChange);
      window.removeEventListener('online', syncState);
      window.removeEventListener('offline', syncState);
      window.removeEventListener(APP_NETWORK_STATE_EVENT, syncState);
      window.removeEventListener(POS_BOOT_SNAPSHOT_EVENT, syncState);
      window.removeEventListener('pwa-offline-ready', syncState);
      window.removeEventListener('pwa-update-available', syncState);
      window.removeEventListener('pwa-updated', syncState);
    };
  }, [isDesktopRuntime]);

  const isOfflineArmed = !isDesktopRuntime && hasSnapshot && swPhase === 'ready';

  return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', direction: 'ltr', color: '#0f172a' }} aria-label="Z ERP">
          <span className="pos-header-brand-mark" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <ZErpIcon size={26} />
            <strong style={{ fontSize: '13px', fontWeight: 900, letterSpacing: '0.02em', lineHeight: 1 }}>ERP</strong>
          </span>
          {isOfflineNow ? (
            <span
              title="انقطع الاتصال بالإنترنت — شاشة الكاشير تعمل محلياً وتحفظ الفواتير بأمان"
              style={{
                background: '#fef3c7',
                color: '#92400e',
                border: '1px solid #fde68a',
                padding: '2px 8px',
                borderRadius: '999px',
                fontSize: '11px',
                fontWeight: 700,
                marginRight: '4px',
                direction: 'rtl',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#d97706', display: 'inline-block' }} />
              <span>وضع أوفلاين</span>
            </span>
          ) : swPhase === 'waiting' ? (
            <span
              title="وصَل تحديث جديد — اضغط زر (تحديث الآن) أسفل يسار الشاشة لتفعيل أحدث ملفات الأوفلاين"
              style={{
                background: '#eff6ff',
                color: '#1e40af',
                border: '1px solid #bfdbfe',
                padding: '2px 8px',
                borderRadius: '999px',
                fontSize: '11px',
                fontWeight: 700,
                marginRight: '4px',
                direction: 'rtl',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#2563eb', display: 'inline-block' }} />
              <span>تحديث أوفلاين متاح بالأسفل</span>
            </span>
          ) : isOfflineArmed ? (
            <span
              title="ملفات الكاشير ولقطة البيانات محفوظة وجاهزة للعمل حتى مع فصل الإنترنت وتحديث الصفحة (F5)"
              style={{
                background: '#ecfdf5',
                color: '#065f46',
                border: '1px solid #a7f3d0',
                padding: '2px 8px',
                borderRadius: '999px',
                fontSize: '11px',
                fontWeight: 700,
                marginRight: '4px',
                direction: 'rtl',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#10b981', display: 'inline-block' }} />
              <span>جاهز أوفلاين</span>
            </span>
          ) : swPhase === 'installing' ? (
            <span
              title="جاري حفظ ملفات الكاشير للعمل بدون إنترنت..."
              style={{
                background: '#f8fafc',
                color: '#475569',
                border: '1px solid #e2e8f0',
                padding: '2px 8px',
                borderRadius: '999px',
                fontSize: '11px',
                fontWeight: 600,
                marginRight: '4px',
                direction: 'rtl',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#94a3b8', display: 'inline-block' }} />
              <span>تجهيز الأوفلاين...</span>
            </span>
          ) : null}
          {queueError ? (
            <span role="alert" style={{ color: '#991b1b', border: '1px solid #fca5a5', background: '#fee2e2', padding: '3px 8px', marginRight: 8, fontSize: 12, borderRadius: 6 }}>
              {queueError}
            </span>
          ) : null}
          {offlineQueue.length > 0 && (
            <button
              type="button"
              onClick={() => setIsOfflineQueueModalOpen(true)}
              title={t('pos.pos_workspace.pos_workspace_header.s1', "انقر لعرض وإدارة الفواتير المعلقة بدون إنترنت")}
              style={{
                background: hasFailedSales ? '#fee2e2' : '#ffedd5',
                color: hasFailedSales ? '#991b1b' : '#9a3412',
                border: hasFailedSales ? '1px solid #fca5a5' : '1px solid #fed7aa',
                padding: '3px 10px',
                borderRadius: '8px',
                fontSize: '11px',
                fontWeight: 700,
                marginRight: '8px',
                direction: 'rtl',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                transition: 'transform 0.1s ease',
              }}
            >
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: hasFailedSales ? '#dc2626' : '#d97706', display: 'inline-block' }} />
              <span>{isSyncing ? t('pos.pos_workspace.pos_workspace_header.s2', "جاري المزامنة...") : `${offlineQueue.length} فواتير معلقة`}</span>
            </button>
          )}
        </span>
  );
}
