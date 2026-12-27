import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { authApi } from '@/shared/api/auth';
import { resetAuthenticatedClient } from '@/lib/query-client-session';
import { clearLocalSessionFallback } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useSeasonalTheme } from '@/shared/hooks/use-seasonal-theme';
import { useDisplaySurfaceTheme } from '@/shared/hooks/use-display-surface-theme';
import {
  DISPLAY_SURFACE_THEMES,
  getDisplaySurfaceThemePreset,
  type DisplaySurfaceTheme,
} from '@/lib/theme';
import { toast } from '@/shared/components/system-alert';
import { CheckIcon, MonitorIcon, RotateCcwIcon } from '@/shared/components/icons/AppIcons';

function UserIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 21a8 8 0 0 0-16 0" />
      <circle cx="12" cy="8" r="3.6" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h16" />
      <path d="M4 12h16" />
      <path d="M4 18h16" />
      <circle cx="9" cy="6" r="1.8" />
      <circle cx="15" cy="12" r="1.8" />
      <circle cx="12" cy="18" r="1.8" />
    </svg>
  );
}

function PortalIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 9.5V5.8A1.8 1.8 0 0 1 6.8 4h3.7" />
      <path d="M14 4h3.2A1.8 1.8 0 0 1 19 5.8V9" />
      <path d="M19 14.5v3.7A1.8 1.8 0 0 1 17.2 20h-3.7" />
      <path d="M10 20H6.8A1.8 1.8 0 0 1 5 18.2V15" />
      <path d="M9 15 15 9" />
      <path d="M11.5 9H15V12.5" />
    </svg>
  );
}

function LogoutIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 5.5H6.8A2.3 2.3 0 0 0 4.5 7.8v8.4a2.3 2.3 0 0 0 2.3 2.3H10" />
      <path d="M13.2 8.8 17.5 12l-4.3 3.2" />
      <path d="M17.5 12H9.7" />
    </svg>
  );
}

function getInitial(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return 'م';
  return Array.from(trimmed)[0] || 'م';
}

function resolveRoleLabel(role?: string | null) {
  switch (role) {
    case 'super_admin':
    case 'admin':
      return 'مدير النظام';
    case 'cashier':
      return 'أمين الصندوق';
    default:
      return 'مدير النظام';
  }
}

function resolveThemeClass(theme: string, isPrototypeDark: boolean) {
  return theme === 'dark' || isPrototypeDark ? 'is-dark' : 'is-light';
}

export function AppAccountMenu() {
  const { t, i18n } = useTranslation();
  const isEn = Boolean(i18n.language && i18n.language.startsWith('en'));
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const appTheme = useAuthStore((state) => state.theme);
  const clearSession = useAuthStore((state) => state.clearSession);
  const { state: seasonalState, setUseOriginal: setSeasonalUseOriginal } = useSeasonalTheme();
  const {
    tenantDefaultTheme,
    effectiveTheme,
    isDeviceOverridden,
    setDeviceTheme,
  } = useDisplaySurfaceTheme();
  const [isOpen, setIsOpen] = useState(false);
  const [isPrototypeDark, setIsPrototypeDark] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const displayName = useMemo(() => user?.displayName || user?.username || 'محمود', [user]);
  const email = useMemo(() => user?.username || 'user@example.com', [user]);
  const roleLabel = useMemo(() => resolveRoleLabel(user?.role), [user?.role]);
  const avatarInitial = useMemo(() => getInitial(displayName), [displayName]);
  const themeClass = resolveThemeClass(appTheme, isPrototypeDark);

  useEffect(() => {
    setIsOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const updatePrototypeTheme = () => {
      const prototypeRoot = document.querySelector('.purchase-new-prototype.purchase-prototype-dark');
      const shellDark = document.documentElement.classList.contains('dark') || document.body.classList.contains('dark');
      setIsPrototypeDark(shellDark || Boolean(prototypeRoot) || window.localStorage.getItem('z-erp-prototype-theme') === 'dark');
    };

    updatePrototypeTheme();

    const observer = new MutationObserver(updatePrototypeTheme);
    observer.observe(document.body, { attributes: true, childList: true, subtree: true, attributeFilter: ['class'] });

    window.addEventListener('storage', updatePrototypeTheme);
    window.addEventListener('app-account-menu-open', updatePrototypeTheme as EventListener);
    return () => {
      observer.disconnect();
      window.removeEventListener('storage', updatePrototypeTheme);
      window.removeEventListener('app-account-menu-open', updatePrototypeTheme as EventListener);
    };
  }, [location.pathname]);

  useEffect(() => {
    const handleOpen = () => setIsOpen(true);
    const handleClose = () => setIsOpen(false);
    const handleToggle = () => setIsOpen((current) => !current);

    window.addEventListener('app-account-menu-open', handleOpen as EventListener);
    window.addEventListener('app-account-menu-close', handleClose as EventListener);
    window.addEventListener('app-account-menu-toggle', handleToggle as EventListener);

    return () => {
      window.removeEventListener('app-account-menu-open', handleOpen as EventListener);
      window.removeEventListener('app-account-menu-close', handleClose as EventListener);
      window.removeEventListener('app-account-menu-toggle', handleToggle as EventListener);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return undefined;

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

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeydown);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeydown);
    };
  }, [isOpen]);

  function handleSurfaceThemeSelect(theme: DisplaySurfaceTheme) {
    setDeviceTheme(theme);
    const chosen = getDisplaySurfaceThemePreset(theme);
    toast.success(
      isEn
        ? `Display clarity set to "${chosen.shortLabelEn}" on this device`
        : `تم تطبيق نمط «${chosen.shortLabelAr}» على هذا الجهاز فقط`,
    );
  }

  function handleSurfaceThemeReset() {
    setDeviceTheme(null);
    const fallback = getDisplaySurfaceThemePreset(tenantDefaultTheme);
    toast.info(
      isEn
        ? `Following workspace default (${fallback.shortLabelEn})`
        : `تمت استعادة افتراضي المنشأة (${fallback.shortLabelAr})`,
    );
  }

  async function handleLogout() {
    try {
      await authApi.logout();
    } finally {
      clearLocalSessionFallback();
      await resetAuthenticatedClient(queryClient, clearSession);
      setIsOpen(false);
      navigate('/login?reason=signed-out', { replace: true });
    }
  }

  return (
    <div className={`app-account-menu ${themeClass}`.trim()} ref={rootRef}>
      <button
        type="button"
        className="app-account-menu-trigger"
        aria-label={t('shared.layout.app_account_menu.s0', "قائمة الحساب")}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls="app-account-menu-panel"
        title={t('shared.layout.app_account_menu.s1', "قائمة الحساب")}
        onClick={() => setIsOpen((current) => !current)}
      >
        <span className="app-account-menu-avatar" aria-hidden="true">{avatarInitial}</span>
      </button>

      {isOpen ? (
        <div
          id="app-account-menu-panel"
          className="app-account-menu-panel"
          role="menu"
          aria-label={t('shared.layout.app_account_menu.s2', "قائمة الحساب")}
          ref={menuRef}
        >
          <div className="app-account-menu-identity">
            <div className="app-account-menu-identity-avatar" aria-hidden="true">{avatarInitial}</div>
            <div className="app-account-menu-identity-copy">
              <strong>{displayName}</strong>
              <span>{email}</span>
              <small>{roleLabel}</small>
            </div>
          </div>

          <div className="app-account-menu-divider" aria-hidden="true" />

          <div
            className="app-account-menu-surface-section"
            data-surface-swatch="true"
            role="group"
            aria-label={isEn ? 'Display clarity (this device)' : 'وضوح وتباين الشاشة (لهذا الجهاز)'}
          >
            <div className="app-account-menu-surface-header">
              <span className="app-account-menu-surface-title">
                <MonitorIcon size={14} />
                <span>{isEn ? 'Display Clarity (This Device)' : 'وضوح الشاشة (لهذا الجهاز)'}</span>
              </span>
              {isDeviceOverridden ? (
                <button
                  type="button"
                  className="app-account-menu-surface-reset"
                  data-surface-swatch="true"
                  onClick={handleSurfaceThemeReset}
                  title={isEn ? 'Follow store default' : 'اتّباع افتراضي المنشأة'}
                >
                  <RotateCcwIcon size={11} />
                  <span>{isEn ? 'Default' : 'الافتراضي'}</span>
                </button>
              ) : null}
            </div>
            <div className="app-account-menu-surface-hint">
              {isEn
                ? 'Washed-out monitor? Try High Contrast'
                : 'شاشتك باهتة؟ جرّب «تباين عالٍ»'}
            </div>
            <div className="app-account-menu-surface-grid" role="radiogroup">
              {DISPLAY_SURFACE_THEMES.map((preset) => {
                const isSelected = effectiveTheme === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    data-surface-swatch="true"
                    className={`app-account-menu-surface-btn ${isSelected ? 'is-active' : ''}`.trim()}
                    onClick={() => handleSurfaceThemeSelect(preset.id)}
                  >
                    <span
                      aria-hidden="true"
                      data-surface-swatch="true"
                      className="app-account-menu-surface-dot"
                      style={{
                        background: preset.preview.canvas,
                        borderColor: preset.preview.border,
                      }}
                    />
                    <span className="app-account-menu-surface-label">
                      {isEn ? preset.shortLabelEn : preset.shortLabelAr}
                    </span>
                    {isSelected ? (
                      <CheckIcon size={12} color="currentColor" strokeWidth={3} />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="app-account-menu-divider" aria-hidden="true" />

          <div className="app-account-menu-items">
            <Link className="app-account-menu-item" role="menuitem" to="/profile" onClick={() => setIsOpen(false)}>
              <span className="app-account-menu-item-icon" aria-hidden="true"><UserIcon /></span>
              <span>{t('shared.layout.app_account_menu.s3', "الملف الشخصي")}</span>
            </Link>

            <Link className="app-account-menu-item" role="menuitem" to="/settings/overview" onClick={() => setIsOpen(false)}>
              <span className="app-account-menu-item-icon" aria-hidden="true"><SlidersIcon /></span>
              <span>{t('shared.layout.app_account_menu.s4', "الإعدادات")}</span>
            </Link>

            {(seasonalState.effectiveTheme !== 'default' || seasonalState.hasActiveSeason) ? (
              <button
                type="button"
                className="app-account-menu-item"
                role="menuitem"
                onClick={() => {
                  setSeasonalUseOriginal(!seasonalState.useOriginalTheme);
                  setIsOpen(false);
                }}
              >
                <span className="app-account-menu-item-icon" aria-hidden="true">
                  <RotateCcwIcon size={16} />
                </span>
                <span>
                  {seasonalState.useOriginalTheme
                    ? t('shared.layout.app_account_menu.enable_seasonal', 'تفعيل الثيم الموسمي')
                    : t('shared.layout.app_account_menu.restore_original', 'الرجوع للثيم الأصلي')}
                </span>
              </button>
            ) : null}

            <button
              type="button"
              className="app-account-menu-item"
              role="menuitem"
              aria-disabled="true"
              disabled
              title={t('shared.layout.app_account_menu.s5', "قريبًا")}
            >
              <span className="app-account-menu-item-icon" aria-hidden="true"><PortalIcon /></span>
              <span>{t('shared.layout.app_account_menu.s6', "بوابتي")}</span>
              <span className="app-account-menu-item-badge">{t('shared.layout.app_account_menu.s7', "قريبًا")}</span>
            </button>

            <button
              type="button"
              className="app-account-menu-item app-account-menu-item-danger"
              role="menuitem"
              onClick={() => void handleLogout()}
            >
              <span className="app-account-menu-item-icon" aria-hidden="true"><LogoutIcon /></span>
              <span>{t('shared.layout.app_account_menu.s8', "تسجيل الخروج")}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
