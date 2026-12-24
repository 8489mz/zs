import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GlobalSearchModal } from '@/shared/components/GlobalSearchModal';
import { useAuthStore } from '@/stores/auth-store';
import { useToolbarStore } from '@/stores/toolbar-store';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import type { AuthTenant, AuthUser } from '@/types/auth';
import type { AppSettings } from '@/types/domain';

vi.mock('@/shared/hooks/use-catalog-queries', () => ({
  useSettingsQuery: vi.fn(),
}));
vi.mock('@/features/products/api/products.api', () => ({
  productsApi: { listPage: vi.fn(async () => ({ products: [] })) },
}));
vi.mock('@/features/sales/api/sales.api', () => ({
  salesApi: { listPage: vi.fn(async () => ({ rows: [] })) },
}));
vi.mock('@/features/customers/api/customers.api', () => ({
  customersApi: { listPage: vi.fn(async () => ({ customers: [] })) },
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

function renderSearch(query: string) {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  useToolbarStore.setState({
    isGlobalSearchOpen: true,
    globalSearchQuery: query,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <GlobalSearchModal />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  act(() => {
    vi.advanceTimersByTime(350);
  });
  // The modal must actually be mounted, or negative assertions pass vacuously.
  expect(document.querySelector('.global-search-modal')).toBeTruthy();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getElementById('root')?.remove();
  vi.useRealTimers();
  useToolbarStore.setState({
    isGlobalSearchOpen: false,
    globalSearchQuery: '',
  });
  useAuthStore.setState({ user: null, tenant: null, isEtaActive: false });
  vi.clearAllMocks();
});

describe('GlobalSearchModal visibility parity', () => {
  it('retail admin with the van module off finds no van admin screen', () => {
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
    renderSearch('سيارات التوزيع');
    expect(screen.queryByText('سيارات التوزيع (الفان)')).toBeNull();
  });

  it('wholesale admin finds the van admin screen', () => {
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
    renderSearch('سيارات التوزيع');
    expect(screen.getByText('سيارات التوزيع (الفان)')).toBeTruthy();
  });

  it('cashier finds neither approvals nor the driver screen', () => {
    useAuthStore.setState({
      user: makeUser('cashier', ['sales', 'cashDrawer', 'dashboard']),
      tenant: makeTenant('retail_general', [
        'sales',
        'catalog',
        'pos',
        'cashDrawer',
        'reports',
        'approvals',
        'deliveryReps',
      ]),
    });
    mockSettings({ activityType: 'retail_general' });
    const first = renderSearch('الموافقات');
    expect(screen.queryByText('مركز الموافقات والاعتماد')).toBeNull();
    first.unmount();
    renderSearch('شاشة المندوب');
    expect(screen.queryByText('شاشة المندوب')).toBeNull();
  });

  it('retail admin finds signage without the restaurant feature', () => {
    useAuthStore.setState({
      user: makeUser('admin', ['*']),
      tenant: makeTenant('retail_general', [
        'sales',
        'catalog',
        'pos',
        'cashDrawer',
        'reports',
      ]),
    });
    mockSettings({ activityType: 'retail_general' });
    renderSearch('شاشات العروض');
    expect(screen.getByText('شاشات العروض والأسعار')).toBeTruthy();
  });
});
