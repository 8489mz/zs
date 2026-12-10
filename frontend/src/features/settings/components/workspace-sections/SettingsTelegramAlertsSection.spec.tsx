import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsTelegramAlertsSection } from '@/features/settings/components/workspace-sections/SettingsTelegramAlertsSection';

const { httpMock } = vi.hoisted(() => ({
  httpMock: vi.fn(),
}));

vi.mock('@/lib/http', () => ({
  http: httpMock,
}));

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(<SettingsTelegramAlertsSection />, { wrapper: Wrapper });
}

describe('SettingsTelegramAlertsSection', () => {
  beforeEach(() => {
    httpMock.mockReset();
    httpMock.mockImplementation((path: string) => {
      if (path === '/api/health/metrics') {
        return Promise.resolve({
          status: 'ok',
          timestamp: '2026-12-10T12:00:00.000Z',
          uptimeSeconds: 7260,
          database: 'up',
          memory: { rssMb: 128, heapTotalMb: 96, heapUsedMb: 64, externalMb: 8 },
          cpu: { userMicroseconds: 1000, systemMicroseconds: 500 },
          nodeVersion: 'v22.14.0',
          environment: 'production',
        });
      }
      if (path === '/api/health/telegram-test') {
        return Promise.resolve({ ok: true, message: 'تم إرسال رسالة الاختبار بنجاح إلى تيليجرام!' });
      }
      return Promise.reject(new Error(`Unexpected request to ${path}`));
    });
  });

  it('never calls /api/settings/whatsapp, shows server env notice, and preserves /api/health/metrics', async () => {
    renderSection();

    expect(await screen.findByText('قاعدة البيانات متصلة')).toBeInTheDocument();
    expect(screen.getByText('128 MB')).toBeInTheDocument();
    expect(screen.getByText('/etc/zsystems/telegram.env')).toBeInTheDocument();
    expect(screen.getByText('TELEGRAM_BOT_TOKEN')).toBeInTheDocument();
    expect(screen.getByText('TELEGRAM_CHAT_ID')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /حفظ إعدادات الرصد/ })).not.toBeInTheDocument();

    const calledPaths = httpMock.mock.calls.map(([path]) => String(path));
    expect(calledPaths).toContain('/api/health/metrics');
    expect(calledPaths.some((path) => path.includes('/api/settings/whatsapp'))).toBe(false);
  });

  it('sends test alerts only via /api/health/telegram-test without touching /api/settings/whatsapp', async () => {
    const user = userEvent.setup();
    renderSection();

    await screen.findByText('قاعدة البيانات متصلة');
    await user.click(screen.getByRole('button', { name: 'إرسال تنبيه اختباري' }));

    await waitFor(() => {
      expect(httpMock).toHaveBeenCalledWith('/api/health/telegram-test', { method: 'POST' });
    });
    expect(await screen.findByText('تم إرسال رسالة الاختبار بنجاح إلى تيليجرام!')).toBeInTheDocument();

    const calledPaths = httpMock.mock.calls.map(([path]) => String(path));
    expect(calledPaths.some((path) => path.includes('/api/settings/whatsapp'))).toBe(false);
  });
});
