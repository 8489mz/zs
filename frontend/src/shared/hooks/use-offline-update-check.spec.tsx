import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { useOfflineUpdateCheck } from './use-offline-update-check';
import { SmartDemoOnboardingBanner } from '@/shared/system/SmartDemoOnboardingBanner';
import { DemoDataSandboxCard } from '@/features/settings/components/workspace-sections/settings-backup-import/demo-data-sandbox-card';

const httpMock = vi.fn();

vi.mock('@/lib/http', () => ({
  http: (...args: unknown[]) => httpMock(...args),
}));

type MockAuthUser = {
  id: number;
  username: string;
  role: string;
  tenantId: string;
  permissions: string[];
};

const authState: { user: MockAuthUser | null } = { user: null };

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: <T,>(selector: (s: { user: MockAuthUser | null }) => T) => selector(authState),
}));

vi.mock('@/shared/hooks/use-catalog-queries', () => ({
  useSettingsQuery: () => ({ data: { businessIndustry: 'retail' } }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (_k: string, fallback?: string) => fallback || _k }),
}));

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
}

function UpdateCheckProbe({ mode }: { mode: string }) {
  const q = useOfflineUpdateCheck(mode);
  return <div data-testid="probe">{q.data ? String(q.data.updateAvailable) : 'loading'}</div>;
}

describe('Desktop log hardening fixes', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    httpMock.mockReset();
    authState.user = null;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('does not spam console.error when GitHub update check receives HTML captive portal or network timeout', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    httpMock.mockRejectedValue(new Error('backend timeout'));
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '<!doctype html><html><body>Captive Portal</body></html>',
    }) as unknown as typeof fetch;

    const qc = makeQueryClient();
    const { getByTestId } = render(
      <QueryClientProvider client={qc}>
        <UpdateCheckProbe mode="desktop" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getByTestId('probe').textContent).toBe('false');
    });
    expect(errorSpy).not.toHaveBeenCalled();

    // Also verify AbortError / Failed to fetch produces zero console.error noise.
    global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;
    const qc2 = makeQueryClient();
    const second = render(
      <QueryClientProvider client={qc2}>
        <UpdateCheckProbe mode="desktop" />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(second.getAllByTestId('probe')[1].textContent).toBe('false');
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not call /api/admin/demo-data/status for non-platform cashiers in SmartDemoOnboardingBanner or DemoDataSandboxCard', async () => {
    authState.user = {
      id: 7,
      username: 'ahmed',
      role: 'cashier',
      tenantId: 'default',
      permissions: ['pos'],
    };

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SmartDemoOnboardingBanner />
          <DemoDataSandboxCard />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(httpMock).not.toHaveBeenCalled();
  });
});
