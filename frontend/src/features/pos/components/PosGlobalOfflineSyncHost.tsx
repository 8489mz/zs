import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { usePosOfflineSync } from '@/features/pos/hooks/usePosOfflineSync';
import { getActiveOfflineProvisionalShifts } from '@/features/pos/lib/pos-offline-vault';
import { APP_UNAUTHORIZED_EVENT } from '@/lib/http';
import { DialogShell } from '@/shared/components/dialog-shell';
import {
  OFFLINE_DEVICE_APPROVAL_EVENT,
  type OfflineDeviceApprovalRequest,
} from '@/features/pos/lib/pos-offline-device';

/**
 * Global background host for POS offline outbox & provisional shift synchronization.
 * Mounted lazily inside AppShellMain so offline sales keep syncing even when the cashier
 * navigates from `/pos` to `/cash-drawer` (to close their shift) or `/dashboard`, and
 * protects unsynced sales against accidental browser tab closure or silent 401 expiry.
 */
export function PosGlobalOfflineSyncHost() {
  const { offlineQueue, hasAuthRequiredSales } = usePosOfflineSync();
  const location = useLocation();
  const navigate = useNavigate();
  const [sessionExpiredOnPos, setSessionExpiredOnPos] = useState(false);
  const [deviceApproval, setDeviceApproval] = useState<OfflineDeviceApprovalRequest | null>(null);
  const [approvalPin, setApprovalPin] = useState('');

  const hasUnsyncedWork =
    offlineQueue.some((item) => item.status !== 'committed') ||
    getActiveOfflineProvisionalShifts().some((s) => s.status !== 'synced');

  useEffect(() => {
    if (!hasUnsyncedWork || typeof window === 'undefined') return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = 'توجد فواتير أوفلاين معلقة قيد المزامنة على هذا الجهاز.';
      return e.returnValue;
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsyncedWork]);

  useEffect(() => {
    const handleUnauthorized = () => {
      if (location.pathname.startsWith('/pos')) {
        setSessionExpiredOnPos(true);
      }
    };
    window.addEventListener(APP_UNAUTHORIZED_EVENT, handleUnauthorized);
    return () => window.removeEventListener(APP_UNAUTHORIZED_EVENT, handleUnauthorized);
  }, [location.pathname]);

  useEffect(() => {
    const onApproval = (event: Event) => {
      const detail = (event as CustomEvent<OfflineDeviceApprovalRequest | undefined>).detail;
      if (detail?.resolve) {
        setApprovalPin('');
        setDeviceApproval(detail);
      }
    };
    window.addEventListener(OFFLINE_DEVICE_APPROVAL_EVENT, onApproval);
    return () => window.removeEventListener(OFFLINE_DEVICE_APPROVAL_EVENT, onApproval);
  }, []);

  const settleDeviceApproval = (pin: string) => {
    deviceApproval?.resolve(pin);
    setDeviceApproval(null);
    setApprovalPin('');
  };

  if (deviceApproval) {
    return (
      <DialogShell
        open
        onClose={() => settleDeviceApproval('')}
        width="min(420px, 96vw)"
        ariaLabel="اعتماد جهاز نقطة البيع للأوفلاين"
      >
        <div dir="rtl" style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ fontWeight: 800, fontSize: '1rem', color: '#0f172a' }}>اعتماد جهاز نقطة البيع</div>
          <div style={{ fontSize: '0.85rem', color: '#475569', lineHeight: 1.6 }}>
            تسجيل هذا الجهاز ({deviceApproval.terminalCode}) للبيع دون اتصال يحتاج اعتماد مشرف مرة واحدة.
            أدخل رمز المدير أو كلمة مروره، وبعدها يعمل الجهاز المعتمد من غير ما يطلبها تاني.
          </div>
          <input
            type="password"
            value={approvalPin}
            onChange={(e) => setApprovalPin(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && approvalPin.trim()) settleDeviceApproval(approvalPin.trim());
            }}
            placeholder="رمز المدير أو كلمة المرور"
            autoComplete="new-password"
            data-autofocus
            style={{
              height: '38px',
              padding: '0 12px',
              borderRadius: '8px',
              border: '1.5px solid #cbd5e1',
              fontSize: '0.95rem',
              width: '100%',
              boxSizing: 'border-box',
            }} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
          <div style={{ display: 'flex', gap: '10px' }}>
            <button
              type="button"
              disabled={!approvalPin.trim()}
              onClick={() => settleDeviceApproval(approvalPin.trim())}
              style={{
                flex: 1,
                background: '#170e5e',
                color: '#ffffff',
                border: 'none',
                borderRadius: '8px',
                padding: '10px 12px',
                fontSize: '0.9rem',
                fontWeight: 700,
                cursor: approvalPin.trim() ? 'pointer' : 'not-allowed',
                opacity: approvalPin.trim() ? 1 : 0.5,
              }}
            >
              اعتماد الجهاز
            </button>
            <button
              type="button"
              onClick={() => settleDeviceApproval('')}
              style={{
                background: '#f1f5f9',
                color: '#334155',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '10px 14px',
                fontSize: '0.9rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              إلغاء
            </button>
          </div>
        </div>
      </DialogShell>
    );
  }

  if (!sessionExpiredOnPos && !hasAuthRequiredSales) {
    return null;
  }

  if (!location.pathname.startsWith('/pos')) {
    return null;
  }

  return (
    <div
      dir="rtl"
      role="alert"
      style={{
        position: 'fixed',
        bottom: '14px',
        left: '14px',
        zIndex: 9990,
        background: '#ffffff',
        border: '1.5px solid #f59e0b',
        borderRadius: '12px',
        padding: '10px 14px',
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        maxWidth: '460px',
      }}
    >
      <div style={{ fontSize: '12.5px', color: '#0f172a', fontWeight: 600, lineHeight: 1.45 }}>
        انتهت صلاحية الجلسة السحابية. جميع فواتيرك الأوفلاين محفوظة بأمان على الجهاز — سجّل الدخول لاستئناف ترحيلها تلقائياً.
      </div>
      <button
        type="button"
        onClick={() => navigate('/login?reason=expired')}
        style={{
          background: '#170e5e',
          color: '#ffffff',
          border: 'none',
          borderRadius: '8px',
          padding: '7px 12px',
          fontSize: '12px',
          fontWeight: 700,
          whiteSpace: 'nowrap',
          cursor: 'pointer',
        }}
      >
        تسجيل الدخول
      </button>
    </div>
  );
}
