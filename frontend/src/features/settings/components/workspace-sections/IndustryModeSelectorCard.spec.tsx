import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { IndustryModeSelectorCard } from './IndustryModeSelectorCard';
import { settingsApi } from '@/features/settings/api/settings.api';
import type { AppSettings } from '@/types/domain';

vi.mock('@/features/settings/api/settings.api', () => ({
  settingsApi: {
    setActivityProfile: vi.fn().mockResolvedValue({ ok: true }),
  },
}));

function renderCard(settings: AppSettings) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <IndustryModeSelectorCard settings={settings} canManageSettings />
    </QueryClientProvider>,
  );
}

describe('IndustryModeSelectorCard activity lock', () => {
  it('renders disabled with the server reason and never calls the switch', () => {
    const reason =
      'تغيير نشاط المنشأة مقفول بعد وجود بيانات حقيقية — تواصل مع إدارة المنصة وهي تغيّره من عندها.';
    renderCard({
      storeName: 'Shop',
      activityType: 'retail_general',
      activitySwitchAllowed: false,
      activitySwitchReason: reason,
    });

    expect(screen.getByTestId('activity-switch-locked')).toHaveTextContent(reason);

    fireEvent.click(screen.getByText('قطاع المقاولات وإدارة المشاريع'));
    expect(settingsApi.setActivityProfile).not.toHaveBeenCalled();
  });

  it('shows no lock notice while the switch is allowed', () => {
    renderCard({ storeName: 'Shop', activityType: 'retail_general', activitySwitchAllowed: true, activitySwitchReason: null });
    expect(screen.queryByTestId('activity-switch-locked')).not.toBeInTheDocument();
  });
});
