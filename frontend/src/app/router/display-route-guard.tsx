import { useTranslation } from 'react-i18next';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import type { ReactNode } from 'react';
import { canAccessPath, findWorkspaceFallbackRoute } from '@/app/router/access';
import { useSettingsSnapshotGate } from '@/app/router/settings-snapshot-gate';
import { navigationItems } from '@/app/router/registry';
import { useBootstrapAuth } from '@/features/auth/useBootstrapAuth';
import { useAuthStore } from '@/stores/auth-store';
import { Button } from '@/shared/ui/button';
import { SeasonalBootSplash } from '@/shared/components/seasonal-theme/SeasonalBootSplash';
import { clearLocalSessionFallback } from '@/lib/http';
import { clearDashboardOverviewCache } from '@/lib/dashboard-overview-cache';

/*
 * Guard for the standalone restaurant display screens (kitchen,
 * order-status board, waiter station, bare self-ordering kiosk).
 * These routes live outside ProtectedLayout because they render
 * full-screen without the app shell, but they are NOT public:
 * no session goes to /login with a return-to, and a signed-in user
 * whose activity/plan/permission does not cover the screen lands on
 * the same workspace fallback ProtectedLayout would choose instead
 * of a dead display. The slug kiosk routes stay public on purpose:
 * a customer self-orders by store slug and the page fails closed
 * without a resolved slug.
 */
export function DisplayRouteGuard({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { initialized, user, appGate } = useAuthStore();
  const clearSession = useAuthStore((state) => state.clearSession);
  const location = useLocation();
  const navigate = useNavigate();
  const waitingForSettings = useSettingsSnapshotGate(location.pathname);
  useBootstrapAuth();

  if (!initialized || appGate === 'loading') {
    return <SeasonalBootSplash />;
  }

  if (appGate === 'activation') return <Navigate to='/activate' replace />;
  if (appGate === 'setup') return <Navigate to='/setup' replace />;

  if (!user) {
    const returnTo = encodeURIComponent(
      `${location.pathname}${location.search}`,
    );
    return <Navigate to={`/login?returnTo=${returnTo}`} replace />;
  }

  if (!canAccessPath(user, location.pathname)) {
    if (waitingForSettings) return <SeasonalBootSplash />;
    const fallbackRoute = findWorkspaceFallbackRoute(user, navigationItems);
    if (fallbackRoute && fallbackRoute !== location.pathname) {
      return <Navigate to={fallbackRoute} replace />;
    }
    return (
      <div className='screen-center'>
        <div
          className='loading-card stack gap-12'
          style={{ maxWidth: 420, textAlign: 'center' }}
        >
          <h2 style={{ margin: 0 }}>
            {t(
              'app.router.root_router.s0',
              'لا توجد صلاحيات مفعّلة لهذا الحساب',
            )}
          </h2>
          <p className='muted' style={{ margin: 0 }}>
            {t(
              'app.router.root_router.s1',
              'لا يمكن فتح أي مساحة عمل حاليًا. راجع مسؤول النظام لتفعيل صلاحيات مناسبة لهذا المستخدم.',
            )}
          </p>
          <Button
            type='button'
            variant='secondary'
            onClick={() => {
              clearLocalSessionFallback();
              clearDashboardOverviewCache();
              clearSession();
              navigate('/login?reason=signed-out', { replace: true });
            }}
          >
            {t('app.router.root_router.s2', 'تسجيل الخروج')}
          </Button>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
