import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DashboardOverviewPayload } from '@/features/dashboard/api/dashboard.types';
import {
  buildDashboardAlerts,
  exportDashboardSnapshot,
  printDashboardSnapshot,
} from '@/features/dashboard/lib/dashboard-page.utils';
import { DashboardPage } from '@/features/dashboard/pages/DashboardPage';
import { useAuthStore } from '@/stores/auth-store';
import { createTestQueryClient } from '@/test/test-query-client';
import type { AuthUser } from '@/types/auth';

const {
  downloadExcelFileMock,
  printHtmlDocumentMock,
  useDashboardManagerOverviewMock,
  useDashboardOverviewMock,
  useManagerActionsMock,
} = vi.hoisted(() => ({
  downloadExcelFileMock: vi.fn(),
  printHtmlDocumentMock: vi.fn(),
  useDashboardManagerOverviewMock: vi.fn(),
  useDashboardOverviewMock: vi.fn(),
  useManagerActionsMock: vi.fn(),
}));

vi.mock('@/lib/browser', async () => {
  const actual = await vi.importActual<typeof import('@/lib/browser')>('@/lib/browser');
  return {
    ...actual,
    downloadExcelFile: downloadExcelFileMock,
    printHtmlDocument: printHtmlDocumentMock,
  };
});

vi.mock('@/features/dashboard/hooks/useDashboardManagerOverview', () => ({
  useDashboardManagerOverview: useDashboardManagerOverviewMock,
}));

vi.mock('@/features/dashboard/hooks/useDashboardOverview', () => ({
  useDashboardOverview: useDashboardOverviewMock,
  clearDashboardCache: vi.fn(),
}));

vi.mock('@/features/dashboard/hooks/useManagerActions', () => ({
  useManagerActions: useManagerActionsMock,
}));

vi.mock('@/shared/system/first-run-setup-checklist', () => ({
  FirstRunSetupChecklist: () => null,
}));

vi.mock('@/shared/system/TenantQuickStartChecklist', () => ({
  TenantQuickStartChecklist: () => null,
}));

vi.mock('@/shared/system/SmartDemoOnboardingBanner', () => ({
  SmartDemoOnboardingBanner: () => null,
}));

const adminUser: AuthUser = {
  id: 'u-admin',
  username: 'admin',
  role: 'admin',
  permissions: ['dashboard', 'reports', 'sales'],
  displayName: 'Admin',
  branchIds: ['b-1'],
  defaultBranchId: 'b-1',
};

describe('Dashboard partial-payload resilience', () => {
  afterEach(() => {
    vi.clearAllMocks();
    useAuthStore.getState().clearSession();
  });

  it('renders DashboardPage and all decision-grid tabs without crashing on partial/null payloads', () => {
    useAuthStore.setState({ user: adminUser });
    useDashboardOverviewMock.mockReturnValue({
      data: {
        summary: {},
        todaySummary: null,
        stats: null,
        lowStock: null,
        topToday: null,
        topSuppliers: null,
        trends: { sales: null, purchases: null },
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    });
    useManagerActionsMock.mockReturnValue({
      data: { insights: [] },
      isLoading: false,
      isError: false,
      error: null,
    });
    useDashboardManagerOverviewMock.mockReturnValue({
      data: {
        buying: null,
        stagnant: null,
        collection: null,
        profitSources: null,
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <MemoryRouter>
          <DashboardPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText('مركز اتخاذ القرارات')).toBeInTheDocument();

    for (const tabLabel of [
      'نواقص الشراء',
      'الأصناف الراكدة',
      'مصادر الأرباح',
      'تحصيل العملاء',
      'مستحقات الموردين',
    ]) {
      fireEvent.click(screen.getByRole('button', { name: tabLabel }));
    }

    expect(screen.getByText('لا توجد مديونيات مستحقة للموردين حالياً')).toBeInTheDocument();
  });

  it('degrades buildDashboardAlerts, exportDashboardSnapshot and printDashboardSnapshot to zeros on partial payloads', () => {
    const partial = {
      summary: {},
      stats: null,
      lowStock: null,
      topToday: null,
    } as unknown as DashboardOverviewPayload;

    expect(buildDashboardAlerts(partial)).toEqual([]);

    exportDashboardSnapshot(partial);
    expect(downloadExcelFileMock).toHaveBeenCalledTimes(1);
    const exportedRows = downloadExcelFileMock.mock.calls[0][2] as Array<[string, number]>;
    expect(exportedRows[0]).toEqual(['عدد الأصناف', 0]);

    printDashboardSnapshot(partial, null as unknown as ReturnType<typeof buildDashboardAlerts>);
    expect(printHtmlDocumentMock).toHaveBeenCalledTimes(1);
    const printedHtml = printHtmlDocumentMock.mock.calls[0][1] as string;
    expect(printedHtml).not.toContain('undefined');
  });
});
