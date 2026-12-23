import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  SEASONAL_THEME_PREVIEW_KEY,
  SEASONAL_THEME_REMOTE_CACHE_KEY,
  SEASONAL_THEME_USE_ORIGINAL_KEY,
  setAdminPreviewTheme,
  setUseOriginalThemePref,
} from '@/lib/seasonal-theme';
import { SeasonalTopbarGreeting } from './SeasonalTopbarGreeting';
import { DashboardSeasonalOrnaments } from './DashboardSeasonalOrnaments';

describe('SeasonalTopbarGreeting & DashboardSeasonalOrnaments', () => {
  beforeEach(() => {
    window.localStorage.removeItem(SEASONAL_THEME_USE_ORIGINAL_KEY);
    window.localStorage.removeItem(SEASONAL_THEME_PREVIEW_KEY);
    window.localStorage.removeItem(SEASONAL_THEME_REMOTE_CACHE_KEY);
    setUseOriginalThemePref(false);
    setAdminPreviewTheme('ramadan');
  });

  afterEach(() => {
    setAdminPreviewTheme(null);
    setUseOriginalThemePref(false);
    window.localStorage.removeItem(SEASONAL_THEME_USE_ORIGINAL_KEY);
    window.localStorage.removeItem(SEASONAL_THEME_PREVIEW_KEY);
    window.localStorage.removeItem(SEASONAL_THEME_REMOTE_CACHE_KEY);
  });

  it('shows inline close icon (×) without "الأصلي" text, and hides completely on dismiss without rendering a persistent re-enable button', () => {
    const { container } = render(<SeasonalTopbarGreeting />);

    expect(screen.queryByText('الأصلي')).toBeNull();
    expect(screen.queryByText('Original')).toBeNull();

    const dismissBtn = screen.getByRole('button', { name: 'إخفاء المظهر الموسمي' });
    expect(dismissBtn.getAttribute('title')).toBe('إخفاء المظهر الموسمي');

    fireEvent.click(dismissBtn);

    expect(window.localStorage.getItem(SEASONAL_THEME_USE_ORIGINAL_KEY)).toBe('1');
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText('تفعيل الثيم الموسمي')).toBeNull();
    expect(screen.queryByText('Seasonal Theme')).toBeNull();
  });

  it('renders non-interactive Dashboard side ornaments for active seasons and hides them when dismissed', () => {
    const { container } = render(
      <>
        <SeasonalTopbarGreeting />
        <DashboardSeasonalOrnaments />
      </>,
    );

    const stage = container.querySelector('.zs-dashboard-ornaments-stage');
    expect(stage).not.toBeNull();
    expect(stage?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelectorAll('.zs-dashboard-ornament-rail svg').length).toBe(2);

    const dismissBtn = screen.getByRole('button', { name: 'إخفاء المظهر الموسمي' });
    fireEvent.click(dismissBtn);

    expect(container.querySelector('.zs-dashboard-ornaments-stage')).toBeNull();
  });
});
