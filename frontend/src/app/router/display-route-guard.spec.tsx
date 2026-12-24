import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisplayRouteGuard } from '@/app/router/display-route-guard';
import { useAuthStore } from '@/stores/auth-store';
import type { AuthTenant, AuthUser } from '@/types/auth';

vi.mock('@/features/auth/useBootstrapAuth', () => ({
  useBootstrapAuth: () => undefined,
}));

const salesUser: AuthUser = {
  id: 'u-sales',
  username: 'sales',
  role: 'admin',
  permissions: ['sales', 'dashboard'],
  displayName: 'Sales',
  branchIds: [],
  defaultBranchId: '',
};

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

function LocationProbe() {
  const location = useLocation();
  return (
    <div data-testid='location'>{`${location.pathname}${location.search}`}</div>
  );
}

function renderGuard(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route
          path='/kds'
          element={
            <DisplayRouteGuard>
              <div>kitchen-screen</div>
            </DisplayRouteGuard>
          }
        />
        <Route
          path='/pos/kiosk'
          element={
            <DisplayRouteGuard>
              <div>kiosk-screen</div>
            </DisplayRouteGuard>
          }
        />
        <Route path='/login' element={<div>login-screen</div>} />
        <Route path='/pos' element={<div>pos-screen</div>} />
        <Route path='/' element={<div>home-screen</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  useAuthStore.setState({
    user: null,
    tenant: null,
    initialized: false,
    appGate: 'loading',
  });
});

describe('DisplayRouteGuard', () => {
  it('sends a visitor with no session to login with a return-to', () => {
    useAuthStore.setState({
      user: null,
      tenant: null,
      initialized: true,
      appGate: 'ready',
    });
    renderGuard('/kds');
    expect(screen.getByText('login-screen')).toBeTruthy();
    expect(screen.getByTestId('location').textContent).toBe(
      '/login?returnTo=%2Fkds',
    );
    expect(screen.queryByText('kitchen-screen')).toBeNull();
  });

  it('sends a signed-in retail user to the workspace fallback, not a dead screen', () => {
    useAuthStore.setState({
      user: salesUser,
      tenant: makeTenant('retail_general', [
        'sales',
        'catalog',
        'pos',
        'cashDrawer',
        'reports',
      ]),
      initialized: true,
      appGate: 'ready',
    });
    renderGuard('/pos/kiosk');
    expect(screen.queryByText('kiosk-screen')).toBeNull();
    expect(screen.getByTestId('location').textContent).not.toBe('/pos/kiosk');
  });

  it('renders the screen for a restaurant user with sales', () => {
    useAuthStore.setState({
      user: salesUser,
      tenant: makeTenant('restaurant', [
        'sales',
        'catalog',
        'pos',
        'cashDrawer',
        'restaurant',
      ]),
      initialized: true,
      appGate: 'ready',
    });
    renderGuard('/kds');
    expect(screen.getByText('kitchen-screen')).toBeTruthy();
  });
});
