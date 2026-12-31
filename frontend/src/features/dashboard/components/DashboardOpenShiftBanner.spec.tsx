import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  DashboardOpenShiftBanner,
  formatOpenShiftDurationLabel,
  formatOpenShiftSinceLabel,
} from './DashboardOpenShiftBanner';
import { DashboardExecutiveHero } from './DashboardExecutiveHero';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback || _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: { user: { displayName: string } }) => unknown) =>
    selector({ user: { displayName: 'محمود جابر' } }),
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: unknown }) => <div>{children as never}</div>,
  AreaChart: () => null,
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  CartesianGrid: () => null,
}));

describe('Dashboard open-shift indicator & stale shift banner', () => {
  it('keeps standard today labels and hides banner when no open shift extends today', () => {
    const todayWindow = {
      extendedByOpenShift: false,
      openShiftOpenedAt: null,
      openShiftAgeHours: null,
      isStaleOpenShift: false,
    };

    render(
      <MemoryRouter>
        <DashboardOpenShiftBanner todayWindow={todayWindow} />
        <DashboardExecutiveHero
          todaySalesAmount={0}
          todaySalesCount={0}
          treasuryNet={0}
          totalStockAlerts={0}
          todayWindow={todayWindow}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('dashboard-stale-open-shift-banner')).not.toBeInTheDocument();
    expect(screen.getByText('مبيعات اليوم')).toBeInTheDocument();
    expect(screen.getByText('فواتير اليوم')).toBeInTheDocument();
  });

  it('clarifies open-shift KPI labels without banner for a normal overnight shift (< 24h)', () => {
    const openedAt = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    const todayWindow = {
      extendedByOpenShift: true,
      openShiftOpenedAt: openedAt,
      openShiftAgeHours: 5,
      isStaleOpenShift: false,
    };

    render(
      <MemoryRouter>
        <DashboardOpenShiftBanner todayWindow={todayWindow} />
        <DashboardExecutiveHero
          todaySalesAmount={450}
          todaySalesCount={3}
          treasuryNet={0}
          totalStockAlerts={0}
          todayWindow={todayWindow}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('dashboard-stale-open-shift-banner')).not.toBeInTheDocument();
    expect(screen.getByText('مبيعات الوردية المفتوحة')).toBeInTheDocument();
    expect(screen.getByText('فواتير الوردية المفتوحة')).toBeInTheDocument();
    expect(screen.getAllByText(/منذ أمس/).length).toBe(2);
  });

  it('shows stale open-shift alert banner with direct link to /cash-drawer when open >= 24h', () => {
    const openedAt = new Date(Date.now() - 33 * 24 * 60 * 60 * 1000).toISOString();
    const todayWindow = {
      extendedByOpenShift: true,
      openShiftOpenedAt: openedAt,
      openShiftAgeHours: 33 * 24,
      isStaleOpenShift: true,
    };

    render(
      <MemoryRouter>
        <DashboardOpenShiftBanner todayWindow={todayWindow} />
        <DashboardExecutiveHero
          todaySalesAmount={2350}
          todaySalesCount={3}
          treasuryNet={0}
          totalStockAlerts={0}
          todayWindow={todayWindow}
        />
      </MemoryRouter>,
    );

    const banner = screen.getByTestId('dashboard-stale-open-shift-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent('توجد وردية كاشير مفتوحة');
    expect(banner).toHaveTextContent('33 يوماً');
    const link = screen.getByRole('link', { name: 'فتح شاشة الورديات لإغلاقها' });
    expect(link).toHaveAttribute('href', '/cash-drawer');
    expect(screen.getByText('مبيعات الوردية المفتوحة')).toBeInTheDocument();
    expect(screen.getByText('فواتير الوردية المفتوحة')).toBeInTheDocument();
  });

  it('formats Arabic and English duration/since labels cleanly', () => {
    expect(formatOpenShiftDurationLabel(24, false)).toBe('يوم واحد');
    expect(formatOpenShiftDurationLabel(48, false)).toBe('يومين');
    expect(formatOpenShiftDurationLabel(5 * 24, false)).toBe('5 أيام');
    expect(formatOpenShiftDurationLabel(33 * 24, false)).toBe('33 يوماً');
    expect(formatOpenShiftDurationLabel(33 * 24, true)).toBe('33 days');
    expect(formatOpenShiftSinceLabel(null, false)).toBe('');
    expect(formatOpenShiftSinceLabel('invalid', false)).toBe('');
  });
});
