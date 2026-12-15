import { useTranslation } from 'react-i18next';
import { type CSSProperties, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useManagerActions } from '@/features/dashboard/hooks/useManagerActions';
import { importantManagerActions } from '@/features/dashboard/lib/manager-actions-ui';
import { useOfflineUpdateCheck } from '@/shared/hooks/use-offline-update-check';
import { useHasAnyPermission } from '@/shared/hooks/use-permission';
import { BellIcon } from '@/shared/components/icons/AppIcons';
import { isAudioChimeEnabled, playNotificationChime, setAudioChimeEnabled } from '@/lib/audio-chime';

const ManagerNotificationsPopover = lazy(() =>
  import('./ManagerNotificationsPopover').then((m) => ({ default: m.ManagerNotificationsPopover })),
);

export function ManagerNotificationsBell() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  const [soundEnabled, setSoundEnabled] = useState(isAudioChimeEnabled);
  const previousCountRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // F12 (trial problem 15): these are manager alerts — fraud,
  // margin, shortage and collection insights for the whole tenant.
  // The endpoint requires 'reports'; without it the query stays
  // disabled, so a rep sees no alert at all (only a desktop-update
  // notice, if one exists, still reaches him).
  const canSeeManagerReports = useHasAnyPermission('reports');
  const managerActions = useManagerActions(30, canSeeManagerReports);
  const { data: updateInfo } = useOfflineUpdateCheck('desktop');
  const importantActions = importantManagerActions(managerActions.data?.insights || []);
  const hasUpdate = Boolean(updateInfo?.updateAvailable && updateInfo.latestVersion);
  const badgeCount = importantActions.length + (hasUpdate ? 1 : 0);

  useEffect(() => {
    if (previousCountRef.current !== null && badgeCount > previousCountRef.current) {
      playNotificationChime();
    }
    previousCountRef.current = badgeCount;
  }, [badgeCount]);

  const updateMenuPosition = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;

    const viewportPadding = 16;
    const menuWidth = Math.min(440, window.innerWidth - (viewportPadding * 2));
    const left = Math.min(
      Math.max(viewportPadding, rect.right - menuWidth),
      window.innerWidth - menuWidth - viewportPadding,
    );

    setMenuStyle({
      position: 'fixed',
      top: rect.bottom + 8,
      left,
      width: menuWidth,
      zIndex: 1000,
      visibility: 'visible',
    });
  }, []);

  useEffect(() => {
    setIsOpen(false);
  }, [location.pathname]);

  useLayoutEffect(() => {
    if (!isOpen) return undefined;
    updateMenuPosition();

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setIsOpen(false);
      }
    };

    const handleKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };

    const handleReposition = () => updateMenuPosition();

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeydown);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [isOpen, updateMenuPosition]);

  const handleCenterAction = () => {
    setIsOpen(false);

    const scrollToDecisionCenter = () => {
      const target = document.getElementById('manager-decision-center');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };

    if (location.pathname !== '/') {
      navigate('/#manager-decision-center');
      window.setTimeout(scrollToDecisionCenter, 150);
      return;
    }

    if (location.hash !== '#manager-decision-center') {
      navigate('/#manager-decision-center', { replace: true });
    }
    window.setTimeout(scrollToDecisionCenter, 50);
  };

  return (
    <div className="manager-notifications" ref={rootRef}>
      <button
        type="button"
        className="manager-notifications-button"
        aria-label={t('dashboard.manager_notifications_bell.s23', "تنبيهات المدير")}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((current) => !current)}
      >
        <BellIcon />
        {badgeCount ? <span className="manager-notifications-badge">{badgeCount}</span> : null}
      </button>

      {isOpen ? (
        <Suspense fallback={null}>
          <ManagerNotificationsPopover
            menuRef={menuRef}
            menuStyle={menuStyle}
            importantActions={importantActions}
            badgeCount={badgeCount}
            hasUpdate={hasUpdate}
            latestVersion={updateInfo?.latestVersion ?? undefined}
            soundEnabled={soundEnabled}
            onToggleSound={() => {
              const next = !soundEnabled;
              setSoundEnabled(next);
              setAudioChimeEnabled(next);
            }}
            onNavigateToUpdates={() => {
              setIsOpen(false);
              navigate('/updates');
            }}
            onClose={() => setIsOpen(false)}
            onCenterAction={handleCenterAction}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
