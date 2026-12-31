import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';
import type { DashboardTodayWindowMeta } from '@/features/dashboard/api/dashboard.types';

export function formatOpenShiftSinceLabel(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const now = new Date();
    const ageHours = Math.max(0, (now.getTime() - date.getTime()) / (60 * 60 * 1000));
    if (ageHours < 24) {
      const timeStr = new Intl.DateTimeFormat(isEn ? 'en-US' : 'ar-EG', {
        hour: 'numeric',
        minute: '2-digit',
      }).format(date);
      return isEn ? `Since yesterday ${timeStr}` : `منذ أمس ${timeStr}`;
    }
    const includeYear = date.getFullYear() !== now.getFullYear();
    const dateStr = new Intl.DateTimeFormat(isEn ? 'en-US' : 'ar-EG', {
      day: 'numeric',
      month: 'long',
      ...(includeYear ? { year: 'numeric' } : {}),
    }).format(date);
    return isEn ? `Since ${dateStr}` : `منذ ${dateStr}`;
  } catch {
    return '';
  }
}

export function formatOpenShiftDurationLabel(ageHours: number | null | undefined, isEn: boolean): string {
  if (ageHours == null || !Number.isFinite(ageHours) || ageHours < 1) return '';
  const hours = Math.floor(ageHours);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    if (isEn) return days === 1 ? '1 day' : `${days} days`;
    if (days === 1) return 'يوم واحد';
    if (days === 2) return 'يومين';
    return days <= 10 ? `${days} أيام` : `${days} يوماً`;
  }
  if (isEn) return hours === 1 ? '1 hour' : `${hours} hours`;
  if (hours === 1) return 'ساعة واحدة';
  if (hours === 2) return 'ساعتين';
  return hours <= 10 ? `${hours} ساعات` : `${hours} ساعة`;
}

interface DashboardOpenShiftBannerProps {
  todayWindow?: DashboardTodayWindowMeta;
}

/**
 * Shown on the executive dashboard ONLY when a cashier shift has been left open
 * for 24+ hours (stale shift), explaining why prior-day sales appear in today's
 * KPI cards and offering a direct link to close the shift. Normal overnight shifts
 * (< 24h) stay clutter-free and rely on the compact KPI card subtitle.
 */
export function DashboardOpenShiftBanner({ todayWindow }: DashboardOpenShiftBannerProps) {
  const { i18n } = useTranslation();
  const isEn = i18n.language !== 'ar';

  if (!todayWindow?.extendedByOpenShift || !todayWindow.isStaleOpenShift) {
    return null;
  }

  const sinceLabel = formatOpenShiftSinceLabel(todayWindow.openShiftOpenedAt, isEn);
  const durationLabel = formatOpenShiftDurationLabel(todayWindow.openShiftAgeHours, isEn);

  return (
    <div
      role="status"
      data-testid="dashboard-stale-open-shift-banner"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '12px',
        background: '#fffbeb',
        border: '1px solid #fde68a',
        borderRadius: '12px',
        padding: '10px 14px',
        marginBottom: '14px',
        color: '#92400e',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '1 1 320px', minWidth: 0 }}>
        <span
          aria-hidden="true"
          style={{
            width: '32px',
            height: '32px',
            borderRadius: '10px',
            background: '#fef3c7',
            border: '1px solid #fcd34d',
            color: '#b45309',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <AlertTriangleIcon size={16} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: '0.8125rem', fontWeight: 700, color: '#78350f', lineHeight: 1.4 }}>
            {isEn
              ? `Open cashier shift ${sinceLabel}${durationLabel ? ` (${durationLabel})` : ''}`
              : `توجد وردية كاشير مفتوحة ${sinceLabel}${durationLabel ? ` (${durationLabel})` : ''}`}
          </div>
          <div style={{ fontSize: '0.75rem', fontWeight: 500, color: '#92400e', lineHeight: 1.45 }}>
            {isEn
              ? 'Its sales are still included in the open-shift totals below until the shift is closed.'
              : 'مبيعاتها وفواتيرها لا تزال محتسبة ضمن أرقام اليوم حتى يتم إغلاق الوردية القديمة.'}
          </div>
        </div>
      </div>

      <Link
        to="/cash-drawer"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '7px 14px',
          borderRadius: '8px',
          background: '#170e5e',
          color: '#ffffff',
          fontSize: '0.78rem',
          fontWeight: 600,
          textDecoration: 'none',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
      >
        {isEn ? 'Open Shifts & Cash Drawer' : 'فتح شاشة الورديات لإغلاقها'}
      </Link>
    </div>
  );
}
