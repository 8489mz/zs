import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saasAdminApi } from '../api/saas-admin.api';
import { ImportTenantPackageModal } from '../components/ImportTenantPackageModal';

vi.mock('../api/saas-admin.api', () => ({
  saasAdminApi: {
    previewTenantPackage: vi.fn(),
    importNewTenantPackage: vi.fn(),
    importIntoExistingTenantPackage: vi.fn(),
  },
}));

describe('ImportTenantPackageModal (SuperAdmin)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pre-fills slug/businessName from preview and creates a new tenant atomically from Electron .zsbak', async () => {
    vi.mocked(saasAdminApi.previewTenantPackage).mockResolvedValue({
      ok: true,
      preview: {
        format: 'ZSBAK2',
        createdAt: '2026-12-11T12:00:00.000Z',
        source: 'desktop',
        targetTenantId: 'new-tenant',
        mode: 'cloud',
        canImport: true,
        sourceTenant: { id: 'default', slug: 'default', businessName: 'متجر الريادة', planId: 'plan_ultimate' },
        rows: 740,
        tables: 34,
        recommendedStrategy: 'remap',
        collidingTables: ['sales', 'customers'],
        sensitiveConflicts: [],
        migration: {
          status: 'exact',
          packageLatest: '2040000000456',
          packageCount: 456,
          targetLatest: '2040000000456',
          targetCount: 456,
        },
        warnings: [],
      },
    });
    vi.mocked(saasAdminApi.importNewTenantPackage).mockResolvedValue({
      ok: true,
      tenant: { id: 'riyada-cloud', slug: 'shop-migrated', businessName: 'متجر الريادة' },
      report: {
        ok: true,
        sourceTenant: { id: 'default', slug: 'default', businessName: 'متجر الريادة' },
        tables: 34,
        rows: 740,
        warnings: [],
        strategyUsed: 'remap',
        integrity: { checked: true, passed: true, drifts: 0, checksCount: 25, failedChecks: [] },
      },
    });

    const onSuccessFeedback = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ImportTenantPackageModal
          open
          targetTenant={null}
          plans={[
            {
              id: 1,
              code: 'pro_annual',
              name: 'Pro Annual',
              price: 1200,
              currency: 'EGP',
              billing_period_months: 12,
              max_users: null,
              max_branches: null,
              feature_plan_id: 'plan_pro',
              is_active: true,
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
            },
          ]}
          featurePlans={[
            { id: 'plan_pro', name_ar: 'احترافية' },
            { id: 'plan_ultimate', name_ar: 'متكاملة' },
          ]}
          onClose={vi.fn()}
          onSuccessFeedback={onSuccessFeedback}
        />
      </QueryClientProvider>,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pkgFile = new File(['zsbak'], 'riyada.zsbak', { type: 'application/octet-stream' });
    fireEvent.change(fileInput, { target: { files: [pkgFile] } });

    await screen.findByText('متجر الريادة');

    // Reserved slug 'default' is automatically rewritten to safe 'shop-migrated'
    const slugInput = screen.getByPlaceholderText('my-shop') as HTMLInputElement;
    expect(slugInput.value).toBe('shop-migrated');
    fireEvent.change(slugInput, { target: { value: 'riyada-cloud' } });

    const confirmInput = screen.getByPlaceholderText('IMPORT TENANT');
    fireEvent.change(confirmInput, { target: { value: 'IMPORT TENANT' } });

    const submitBtn = screen.getByRole('button', { name: /إنشاء المنشأة واستيراد البيانات/ });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(saasAdminApi.importNewTenantPackage).toHaveBeenCalledWith(
        pkgFile,
        expect.objectContaining({
          slug: 'riyada-cloud',
          businessName: 'متجر الريادة',
          planId: 'plan_ultimate',
          status: 'trial',
          confirmation: 'IMPORT TENANT',
        }),
      );
      expect(onSuccessFeedback).toHaveBeenCalled();
    });

    expect(await screen.findByText(/فحص السلامة المحاسبية: سليم 100% — 0 انحرافات/)).toBeTruthy();
  });
});
