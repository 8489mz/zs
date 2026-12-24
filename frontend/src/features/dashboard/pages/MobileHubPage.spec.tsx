import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileHubPage } from '@/features/dashboard/pages/MobileHubPage';
import { useAuthStore } from '@/stores/auth-store';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import type { AuthTenant, AuthUser } from '@/types/auth';
import type { AppSettings } from '@/types/domain';

vi.mock('@/shared/hooks/use-catalog-queries', () => ({
  useSettingsQuery: vi.fn(),
}));

const settingsMock = vi.mocked(useSettingsQuery);

function mockSettings(data: Partial<AppSettings>) {
  settingsMock.mockReturnValue({
    data,
  } as unknown as ReturnType<typeof useSettingsQuery>);
}

function makeUser(role: AuthUser['role'], permissions: string[]): AuthUser {
  return {
    id: 'u-1',
    username: 'user',
    role,
    permissions,
    displayName: 'User',
    branchIds: [],
    defaultBranchId: '',
  };
}

function makeTenant(activityType: string, features: string[]): AuthTenant {
  return {
    id: 't-1',
    accountId: 'a-1',
    slug: 'shop',
    businessName: 'Shop',
    activityType,
    status: 'active',
    isTrial: false,
    trialEndsAt: null,
    trialDaysRemaining: null,
    features,
  };
}

function renderHub() {
  return render(
    <MemoryRouter>
      <MobileHubPage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  useAuthStore.setState({ user: null, tenant: null, isEtaActive: false });
  vi.clearAllMocks();
});

describe('MobileHubPage tile visibility', () => {
  it('retail admin with the van module off sees no van tile or bottom-nav entry', () => {
    useAuthStore.setState({
      user: makeUser('admin', ['*']),
      tenant: makeTenant('retail_general', [
        'sales',
        'catalog',
        'pos',
        'cashDrawer',
        'reports',
        'deliveryReps',
      ]),
    });
    mockSettings({ activityType: 'retail_general', vanSalesModuleEnabled: false });
    renderHub();
    expect(screen.queryByText('البيع الميداني (الفان)')).toBeNull();
    expect(screen.queryByText('الفان سيلز')).toBeNull();
    expect(screen.getByText('سائقي التوصيل')).toBeTruthy();
  });

  it('wholesale admin sees the van tile and bottom-nav entry', () => {
    useAuthStore.setState({
      user: makeUser('admin', ['*']),
      tenant: makeTenant('wholesale_van', [
        'sales',
        'catalog',
        'deliveryReps',
        'reports',
      ]),
    });
    mockSettings({ activityType: 'wholesale_van', vanSalesModuleEnabled: true });
    renderHub();
    expect(screen.getByText('البيع الميداني (الفان)')).toBeTruthy();
    expect(screen.getByText('الفان سيلز')).toBeTruthy();
  });

  it('cashier without the deliveryReps permission sees neither van nor driver tiles', () => {
    useAuthStore.setState({
      user: makeUser('cashier', ['sales', 'cashDrawer', 'dashboard']),
      tenant: makeTenant('retail_general', [
        'sales',
        'catalog',
        'pos',
        'cashDrawer',
        'reports',
        'deliveryReps',
      ]),
    });
    mockSettings({ activityType: 'retail_general', vanSalesModuleEnabled: true });
    renderHub();
    expect(screen.queryByText('البيع الميداني (الفان)')).toBeNull();
    expect(screen.queryByText('الفان سيلز')).toBeNull();
    expect(screen.queryByText('سائقي التوصيل')).toBeNull();
  });
});
