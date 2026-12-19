import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth-store';
import { saasAdminApi } from '@/features/saas-admin/api/saas-admin.api';
import { resetAuthenticatedClient } from '@/lib/query-client-session';
import { clearLocalSessionFallback } from '@/lib/http';
import { EyeIcon } from '@/shared/components/icons/AppIcons';

export function ImpersonationBanner() {
  const { t } = useTranslation();
  const user = useAuthStore((state) => state.user);
  const tenant = useAuthStore((state) => state.tenant);
  const clearSession = useAuthStore((state) => state.clearSession);
  const queryClient = useQueryClient();
  const [isExiting, setIsExiting] = useState(false);

  // Banner state comes from the server session profile
  // (sessions.impersonated_by via /me + login payload), never storage.
  if (user?.isPlatformImpersonation !== true) return null;

  const targetName = tenant?.businessName || tenant?.slug || 'النسخة الحالية';
  const ownerName = user?.displayName || user?.username || 'المالك';

  const handleExit = async () => {
    setIsExiting(true);
    try {
      // No id is sent: the HttpOnly return cookie (path-scoped to the
      // saas-admin API) identifies the platform session server-side, and
      // the server rotates it on exit.
      await saasAdminApi.exitImpersonation();
      clearLocalSessionFallback();
      await resetAuthenticatedClient(queryClient, clearSession);
      window.location.href = '/saas-admin/tenants';
    } catch (err) {
      // Return cookie missing/expired (e.g. visit started before this
      // build): there is no stored id to fall back to by design. End the
      // borrowed session locally and send the admin to log in again.
      console.error('Failed to exit impersonation, returning to login', err);
      clearLocalSessionFallback();
      await resetAuthenticatedClient(queryClient, clearSession);
      window.location.href = '/login';
    } finally {
      setIsExiting(false);
    }
  };

  return (
    <div
      dir="rtl"
      className="impersonation-banner"
      style={{
        background: '#f8fafc',
        border: '1px solid #cbd5e1',
        borderRight: '4px solid #4f46e5',
        color: '#1e293b',
        padding: '7px 14px',
        borderRadius: '8px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
        margin: '0 0 10px 0',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <span
          style={{
            background: '#e0e7ff',
            color: '#4338ca',
            padding: '3px 9px',
            borderRadius: '6px',
            fontSize: '11px',
            fontWeight: 800,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
          }}
        >
          <EyeIcon size={14} color="#4338ca" />
          <span>{t('shared.system.impersonation_banner.s0', "وضع تصفح المستأجر")}</span>
        </span>
        <span style={{ fontSize: '12.5px', color: '#475569', fontWeight: 500 }}>
          {t('shared.system.impersonation_banner.s1', "أنت تتصفح حالياً منشأة")} <strong style={{ color: '#0f172a', fontWeight: 700 }}>{targetName}</strong> {t('shared.system.impersonation_banner.s2', "بصلاحية المالك")} <strong style={{ color: '#0f172a', fontWeight: 700 }}>({ownerName})</strong>
        </span>
      </div>

      <button
        type="button"
        onClick={handleExit}
        disabled={isExiting}
        style={{
          background: '#0f172a',
          color: '#ffffff',
          border: 'none',
          padding: '6px 14px',
          borderRadius: '6px',
          fontSize: '12px',
          fontWeight: 700,
          cursor: isExiting ? 'not-allowed' : 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          whiteSpace: 'nowrap',
          transition: 'background 0.15s ease, transform 0.1s ease',
          boxShadow: '0 1px 3px rgba(15, 23, 42, 0.15)',
        }}
        onMouseEnter={(e) => { if (!isExiting) e.currentTarget.style.background = '#1e293b'; }}
        onMouseLeave={(e) => { if (!isExiting) e.currentTarget.style.background = '#0f172a'; }}
      >
        <span>{isExiting ? t('shared.system.impersonation_banner.s3', "جاري العودة...") : t('shared.system.impersonation_banner.s4', "العودة إلى لوحة المنصة (Super Admin)")}</span>
      </button>
    </div>
  );
}
